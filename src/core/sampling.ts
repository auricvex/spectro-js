import type { SamplingRule } from '../types.js';

/**
 * Pure sampling logic. The OpenTelemetry Sampler adapter lives in the
 * runtime entries (it needs span-context types); every decision rule
 * lives here so Node and browser agree and the logic is unit-testable
 * without a provider.
 *
 * Precedence, highest first: consent/enabled off and
 * `OTEL_SDK_DISABLED` drop everything (enforced by the runtime, above
 * this module), then `always_off`, then a sampled-out parent, then
 * force-keep rules, then the ratio. Error-log force-keep overrides
 * ratio sampling only.
 */

/** Error-log precedence, highest first. */
export const ERROR_LOG_PRECEDENCE = ['consent', 'sdk-disabled', 'always-off', 'ratio'] as const;

export type SamplerMode =
  | 'parentbased-always-on'
  | 'parentbased-always-off'
  | 'always-on'
  | 'always-off'
  | 'parentbased-traceidratio'
  | 'traceidratio';

export const SAMPLER_MODES: readonly SamplerMode[] = [
  'parentbased-always-on',
  'parentbased-always-off',
  'always-on',
  'always-off',
  'parentbased-traceidratio',
  'traceidratio',
];

export interface SamplingContext {
  spanName: string;
  /** Creation attributes only; late `setAttribute` values are invisible. */
  attributes?: Record<string, unknown>;
}

function matchesPattern(pattern: string, value: string): boolean {
  if (pattern.endsWith('*')) {
    return value.startsWith(pattern.slice(0, -1));
  }
  return pattern === value;
}

/**
 * True when a force-keep rule matches: every criterion present must
 * match, a missing attribute never matches, attribute values compare
 * with strict type equality (`"200"` does not equal `200`), and
 * `spanName`/`route` are exact or trailing-`*` prefix matches. The
 * route is read from `http.route`, falling back to a `route`
 * attribute for manual spans. A rule with no criteria never matches.
 */
export function matchesSamplingRule(rule: SamplingRule, context: SamplingContext): boolean {
  try {
    const attributes = context.attributes ?? {};
    let criteria = 0;
    if (rule.spanName !== undefined) {
      criteria += 1;
      if (!matchesPattern(rule.spanName, context.spanName)) {
        return false;
      }
    }
    if (rule.route !== undefined) {
      criteria += 1;
      const route = attributes['http.route'] ?? attributes['route'];
      if (typeof route !== 'string' || !matchesPattern(rule.route, route)) {
        return false;
      }
    }
    if (rule.attributes !== undefined) {
      for (const [key, expected] of Object.entries(rule.attributes)) {
        criteria += 1;
        if (!(key in attributes) || attributes[key] !== expected) {
          return false;
        }
      }
    }
    return criteria > 0;
  } catch {
    // A sampler must never throw into application code; an unreadable
    // rule or attribute set simply does not match.
    return false;
  }
}

/** True when any force-keep rule matches. */
export function matchesForceKeep(
  rules: readonly SamplingRule[] | undefined,
  context: SamplingContext,
): boolean {
  return (rules ?? []).some((rule) => matchesSamplingRule(rule, context));
}

/**
 * Deterministic ratio value in `[0, 1)` for a trace ID, derived from
 * its low 52 bits so the same trace always decides the same way and
 * raising the ratio only ever keeps more traces. Invalid trace IDs
 * return 1 (never sampled by ratio alone); the runtime adapter always
 * supplies a real trace ID.
 */
export function traceIdRatioValue(traceId: string): number {
  if (!/^[0-9a-fA-F]{32}$/.test(traceId) || /^0+$/.test(traceId)) {
    return 1;
  }
  const low = traceId.slice(-13);
  return Number.parseInt(low, 16) / 2 ** 52;
}

/** True when a trace ID falls inside the ratio. */
export function isTraceIdSampled(traceId: string, ratio: number): boolean {
  if (ratio >= 1) {
    return true;
  }
  if (ratio <= 0) {
    return false;
  }
  return traceIdRatioValue(traceId) < ratio;
}

/**
 * Deterministic ratio value in `[0, 1)` for an arbitrary string (for
 * example a browser session ID), via FNV-1a. A session is wholly in
 * or wholly out, never torn.
 */
export function hashRatioValue(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 2 ** 32;
}

/** Session-based sampling decision for the browser. */
export function isSessionSampled(sessionId: string, ratio: number): boolean {
  if (ratio >= 1) {
    return true;
  }
  if (ratio <= 0) {
    return false;
  }
  return hashRatioValue(sessionId) < ratio;
}

export interface SamplingInput extends SamplingContext {
  /** Head sampling ratio 0..1. Default 1. */
  ratio?: number;
  forceKeep?: readonly SamplingRule[];
  /** Parent span context, when one exists. */
  parent?: { sampled: boolean; isRemote?: boolean } | null;
  traceId?: string;
  /** Sampler mode; default derives from the ratio. */
  mode?: SamplerMode;
}

export type SamplingReason =
  | 'always-on'
  | 'always-off'
  | 'parent-sampled'
  | 'parent-unsampled'
  | 'force-keep'
  | 'ratio-in'
  | 'ratio-out';

export interface SamplingDecision {
  sampled: boolean;
  /**
   * True only when a force-keep rule was the deciding factor: the
   * span would otherwise have been sampled out. A rule that merely
   * agrees with always-on, a sampled parent, or a ratio keep does
   * not count, so `spansForceKept` measures what the rules rescued.
   */
  forceKept: boolean;
  reason: SamplingReason;
}

/**
 * Decide one span.
 *
 * - `always_off` drops everything; `parentbased_always_off` follows a
 *   sampled parent (OpenTelemetry semantics) and drops roots and
 *   children of unsampled parents. Force-keep overrides neither.
 * - An unsampled **remote** parent vetoes every keep, in every mode
 *   including `always_on` and `traceidratio`: force-keep never
 *   overrides the upstream decision, which would export an orphan.
 *   Non-parent-based modes ignore a *local* parent, matching
 *   OpenTelemetry sampler semantics.
 * - In parent-based modes a sampled parent keeps the child; the rule
 *   is not the deciding factor and `forceKept` stays false.
 * - Otherwise the ratio decides, and a matching rule rescues a
 *   ratio-out span (`forceKept: true`). A missing or invalid trace ID
 *   fails closed: ratio sampling without a trace ID samples out
 *   unless a rule rescues the span.
 */
export function evaluateSampling(input: SamplingInput): SamplingDecision {
  const ratio = input.ratio ?? 1;
  const mode: SamplerMode =
    input.mode ?? (ratio >= 1 ? 'parentbased-always-on' : 'parentbased-traceidratio');
  const ruleMatches = matchesForceKeep(input.forceKeep, input);
  const parent = input.parent ?? undefined;

  if (mode === 'always-off' || mode === 'parentbased-always-off') {
    if (mode === 'parentbased-always-off' && parent?.sampled === true) {
      return { sampled: true, forceKept: false, reason: 'parent-sampled' };
    }
    return { sampled: false, forceKept: false, reason: 'always-off' };
  }
  if (parent !== undefined && !parent.sampled && parent.isRemote === true) {
    return { sampled: false, forceKept: false, reason: 'parent-unsampled' };
  }
  if (mode === 'always-on') {
    return { sampled: true, forceKept: false, reason: 'always-on' };
  }

  const parentBased = mode.startsWith('parentbased');
  if (parentBased && parent !== undefined) {
    if (!parent.sampled) {
      return { sampled: false, forceKept: false, reason: 'parent-unsampled' };
    }
    return { sampled: true, forceKept: false, reason: 'parent-sampled' };
  }

  if (mode === 'parentbased-always-on' || ratio >= 1) {
    return { sampled: true, forceKept: false, reason: 'always-on' };
  }
  const ratioSampled = input.traceId !== undefined ? isTraceIdSampled(input.traceId, ratio) : false;
  if (ratioSampled) {
    return { sampled: true, forceKept: false, reason: 'ratio-in' };
  }
  if (ruleMatches) {
    return { sampled: true, forceKept: true, reason: 'force-keep' };
  }
  return { sampled: false, forceKept: false, reason: 'ratio-out' };
}
