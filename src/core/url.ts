/**
 * URL handling shared by redaction and path normalization. Query strings
 * and fragments never survive: they are where reset tokens, session IDs,
 * and search terms live. Paths are kept, with opaque ID segments
 * normalized to `:id` for cardinality and privacy.
 */

/** Marker substituted for a stripped query/fragment during redaction. */
export const REDACTED_QUERY = '?[REDACTED]';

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

/** Remove any query string and fragment, with no marker left behind. */
export function stripUrlQueryAndFragment(url: string): string {
  const cut = url.search(/[?#]/);
  const stripped = cut === -1 ? url : url.slice(0, cut);
  return stripUrlUserinfo(stripped);
}

/** Remove `user:pass@` userinfo from an absolute URL, if present. */
export function stripUrlUserinfo(url: string): string {
  return url.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@\s]+@/, '$1');
}

/**
 * Normalize a URL for recording: query/fragment stripped, ID-like path
 * segments replaced with `:id`. Absolute URLs keep their origin;
 * relative paths stay relative. Unparseable input is treated as a path.
 */
export function normalizeUrl(url: string): string {
  const stripped = stripUrlQueryAndFragment(url.trim());
  const absolute = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]+)(\/.*)?$/.exec(stripped);
  if (absolute !== null) {
    const origin = absolute[1] ?? '';
    const path = absolute[2] ?? '/';
    return origin + normalizeUrlPath(path);
  }
  return normalizeUrlPath(stripped);
}

// Absolute (scheme://host/...), protocol-relative (//host/...), or
// root/dot-relative (/..., ./..., ../...) URLs carrying a query or
// fragment. A bare path with no query/fragment leaks nothing and is
// left alone.
const URL_WITH_QUERY_OR_FRAGMENT =
  /(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>\])}]+|\/\/[^\s"'<>\])}]+|(?:\.{1,2})?\/[^\s"'<>\])}]*)/g;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

/**
 * Redact URLs embedded in free text: the query string and fragment of
 * every absolute, protocol-relative, or relative URL are replaced with
 * `?[REDACTED]` and the path is kept, e.g.
 * `see https://example.com/x?y=1#z` -> `see https://example.com/x?[REDACTED]`
 * and `/reset?token=abc` -> `/reset?[REDACTED]`.
 * `onRedact` fires once per stripped URL.
 */
export function redactUrlsInText(text: string, onRedact?: () => void): string {
  return text.replace(URL_WITH_QUERY_OR_FRAGMENT, (match) => {
    const trailing = TRAILING_PUNCTUATION.exec(match)?.[0] ?? '';
    const candidate = trailing.length > 0 ? match.slice(0, -trailing.length) : match;
    const cut = candidate.search(/[?#]/);
    const hasQuery = cut !== -1 && cut !== candidate.length - 1;
    const base = hasQuery ? candidate.slice(0, cut) : candidate;
    const withoutUserinfo = base.replace(
      /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@\s]+@/,
      '$1[REDACTED]@',
    );
    if (!hasQuery && withoutUserinfo === base) {
      return match;
    }
    onRedact?.();
    return withoutUserinfo + (hasQuery ? REDACTED_QUERY : '') + trailing;
  });
}
