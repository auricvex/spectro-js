/**
 * URL handling shared by redaction and path normalization. Query strings
 * and fragments never survive: they are where reset tokens, session IDs,
 * and search terms live. Paths are kept, with opaque ID segments
 * normalized to `:id` for cardinality and privacy.
 */

/** Marker substituted for a stripped query string during redaction. */
export const REDACTED_QUERY = '?[REDACTED]';

/** Marker substituted for a stripped fragment during redaction. */
export const REDACTED_FRAGMENT = '#[REDACTED]';

const UUID_SEGMENT =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const LONG_HEX_SEGMENT = /^[0-9a-fA-F]{16,}$/;
const PURE_NUMBER_SEGMENT = /^[0-9]+$/;
const LONG_TOKEN_SEGMENT = /^[A-Za-z0-9_-]{20,}$/;

/**
 * True when a path segment looks like an opaque ID: a UUID, a long hex
 * string (>= 16 chars), a long mixed alphanumeric token (>= 20 chars
 * with both letters and digits), or a pure number. Slugs, usernames,
 * and short IDs are deliberately not normalized.
 */
export function isIdLikeSegment(segment: string): boolean {
  if (segment.length === 0) {
    return false;
  }
  if (UUID_SEGMENT.test(segment) || PURE_NUMBER_SEGMENT.test(segment)) {
    return true;
  }
  if (LONG_HEX_SEGMENT.test(segment)) {
    return true;
  }
  return LONG_TOKEN_SEGMENT.test(segment) && /[A-Za-z]/.test(segment) && /[0-9]/.test(segment);
}

/** Normalize ID-like segments of a path to `:id`, preserving slashes. */
export function normalizeUrlPath(path: string): string {
  return path
    .split('/')
    .map((segment) => (isIdLikeSegment(segment) ? ':id' : segment))
    .join('/');
}

/**
 * Remove `user:pass@` userinfo from an absolute or protocol-relative
 * URL, if present.
 */
export function stripUrlUserinfo(url: string): string {
  return url.replace(/^([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/|\/\/)[^/@\s]+@/, '$1');
}

/** Remove `;name=value` matrix parameters from a path. */
function stripMatrixParams(path: string): string {
  return path.replace(/;[^/;]*=[^/;]*/g, '');
}

/**
 * Remove any query string and fragment, with no marker left behind.
 * Userinfo and matrix parameters (`;jsessionid=...`) go too: both are
 * credential carriers hiding in the part of the URL that is kept.
 */
export function stripUrlQueryAndFragment(url: string): string {
  const cut = url.search(/[?#]/);
  const stripped = cut === -1 ? url : url.slice(0, cut);
  return stripMatrixParams(stripUrlUserinfo(stripped));
}

/**
 * Normalize a URL for recording: query/fragment stripped, userinfo and
 * matrix parameters removed, ID-like path segments replaced with
 * `:id`. Absolute and protocol-relative URLs keep their origin;
 * relative paths stay relative. Unparseable input is treated as a
 * path.
 */
export function normalizeUrl(url: string): string {
  const stripped = stripUrlQueryAndFragment(url.trim());
  const absolute = /^([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^/]+)(\/.*)?$/.exec(stripped);
  if (absolute !== null) {
    const origin = absolute[1] ?? '';
    const path = absolute[2] ?? '/';
    return origin + normalizeUrlPath(path);
  }
  const protocolRelative = /^(\/\/[^/]+)(\/.*)?$/.exec(stripped);
  if (protocolRelative !== null) {
    const origin = protocolRelative[1] ?? '';
    const path = protocolRelative[2] ?? '/';
    return origin + normalizeUrlPath(path);
  }
  return normalizeUrlPath(stripped);
}

// URL candidates in free text: absolute (scheme://host/...),
// protocol-relative (//host/...), root/dot-relative (/..., ./...,
// ../...), bare relative paths (reset?code=..., example.com?code=...,
// path;jsessionid=...), and query/fragment-only references
// (?code=..., #code=...). A bare path with no query, fragment, matrix
// parameter, or userinfo leaks nothing and is left alone.
//
// The scheme is length-bounded and every alternative is anchored to a
// left boundary, so a long run of scheme characters cannot trigger
// quadratic backtracking: attempts inside a run fail on the boundary
// immediately, and the attempt at the run start is bounded.
// Bare-path segments are non-empty (one optional trailing slash),
// so segment partitioning is unambiguous; a double slash in a bare
// path is matched as a following relative URL instead, which
// redacts the same query.
const URL_CANDIDATE =
  /(?<![A-Za-z0-9._~%+/-])(?:[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s"'<>\])}]+|\/\/[^\s"'<>\])}]+|(?:\.{1,2})?\/[^\s"'<>\])}]*|[A-Za-z0-9._~%-]+(?:\/[A-Za-z0-9._~%-]+)*\/?(?:[?#;][^\s"'<>\])}]*)?|[?#][A-Za-z0-9_.\-%]+=[^\s"'<>\])}]*)/g;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;
const USERINFO = /^([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/|\/\/)[^/@\s]+@/;
const MATRIX_PARAM = /;([^/;]*=[^/;]*)/g;

/**
 * Redact URLs embedded in free text: the query string and fragment of
 * every absolute, protocol-relative, relative, bare, or
 * query/fragment-only URL are replaced with `?[REDACTED]` (or
 * `#[REDACTED]` when only a fragment is present), matrix parameters
 * become `;[REDACTED]`, userinfo becomes `[REDACTED]@`, and the path
 * is kept, e.g. `see https://example.com/x?y=1#z` ->
 * `see https://example.com/x?[REDACTED]` and `reset?code=abc` ->
 * `reset?[REDACTED]`. `onRedact` fires once per stripped component
 * (userinfo, each matrix parameter, query/fragment).
 */
export function redactUrlsInText(text: string, onRedact?: () => void): string {
  return text.replace(URL_CANDIDATE, (match) => {
    const trailing = TRAILING_PUNCTUATION.exec(match)?.[0] ?? '';
    const candidate = trailing.length > 0 ? match.slice(0, -trailing.length) : match;
    if (candidate.length === 0) {
      return match;
    }
    const cut = candidate.search(/[?#]/);
    const hasQueryOrFragment = cut !== -1 && cut !== candidate.length - 1;
    const base = hasQueryOrFragment ? candidate.slice(0, cut) : candidate;
    const marker = hasQueryOrFragment
      ? candidate[cut] === '#'
        ? REDACTED_FRAGMENT
        : REDACTED_QUERY
      : '';

    let redactions = 0;
    let result = base.replace(USERINFO, (_userinfo, prefix: string) => {
      redactions += 1;
      return `${prefix}[REDACTED]@`;
    });
    result = result.replace(MATRIX_PARAM, () => {
      redactions += 1;
      return ';[REDACTED]';
    });
    if (hasQueryOrFragment) {
      redactions += 1;
    }
    if (redactions === 0) {
      return match;
    }
    for (let index = 0; index < redactions; index += 1) {
      onRedact?.();
    }
    return result + marker + trailing;
  });
}

const ROUTE_PATTERN = /^\/[\p{L}\p{N}\/\-._~%+,;=@!$&'*()[\]]*$/u;
const MAX_ROUTE_PATTERN_LENGTH = 512;

/**
 * Validate a route PATTERN (SvelteKit route ID shape:
 * `/users/[id]`, `/(group)/[[optional]]`, `/[...rest]`) for use
 * as a metric/span attribute. Charset- and length-capped so a
 * concrete path, a query string, or an attacker-influenced
 * route value can never become a high-cardinality attribute;
 * anything invalid returns undefined and callers fall back to
 * `unmatched` or normalized paths.
 */
export function normalizeRoutePattern(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_ROUTE_PATTERN_LENGTH ||
    !ROUTE_PATTERN.test(value)
  ) {
    return undefined;
  }
  return value;
}
