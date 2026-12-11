/**
 * spectro testing entry: an in-memory capture harness for tests, plus
 * the instance reset that permits a fresh `init()`.
 *
 * Test-only: production code must not import this entry. Treat that
 * as a lint-level error in your own codebase.
 *
 * The harness is black-box. `startFakeUpstream()` runs a local HTTP
 * server speaking OTLP/JSON; point `init({ endpoint: upstream.url })`
 * at it, flush, and assert on the decoded spans/logs/metrics/events
 * that actually left the process:
 *
 * ```ts
 * import { init, logger, traced } from '@auricvex/spectro/node';
 * import {
 *   expectLog,
 *   expectNoSecretInCapturedTelemetry,
 *   expectSpan,
 *   resetSpectroForTests,
 *   startFakeUpstream,
 * } from '@auricvex/spectro/testing';
 *
 * const upstream = await startFakeUpstream();
 * const guard = init({ serviceName: 'example-service', endpoint: upstream.url });
 * await traced('example.operation', async () => {
 *   logger.info('operation complete', { apiKey: 'example-secret' });
 * });
 * await guard.flush();
 * expectSpan(upstream, 'example.operation');
 * expectLog(upstream, 'operation complete', {
 *   attributes: { apiKey: '[REDACTED]' },
 * });
 * expectNoSecretInCapturedTelemetry(upstream, 'example-secret');
 * await resetSpectroForTests(); // shutdown + clear registry + clear captures
 * await upstream.close();
 * ```
 */
import { resetUnknownKeyWarnings } from '../core/config.js';
import { diagnostics } from '../core/dispatch.js';
import { getInstanceRecord, REGISTRY_KEY } from '../core/lifecycle.js';
import type { Diagnostics } from '../types.js';
import {
  aggregateCapturedTelemetry,
  type CapturedTelemetry,
  clearAllCapturedTelemetry,
} from './captured.js';

export type {
  AttributeMatchOptions,
  CapturedLogRecord,
  CapturedMetric,
  CapturedMetricKind,
  CapturedSource,
  CapturedSpan,
  CapturedSpanEvent,
  CapturedSpanLink,
  CapturedTelemetry,
} from './captured.js';
export {
  expectEvent,
  expectLog,
  expectMetric,
  expectNoSecretInCapturedTelemetry,
  expectSpan,
  findSpans,
} from './captured.js';
export type {
  CapturedRequest,
  FakeUpstream,
  FakeUpstreamOptions,
  FakeUpstreamResponse,
  FakeUpstreamSignal,
  WaitForOptions,
} from './fake-upstream.js';
export { startFakeUpstream } from './fake-upstream.js';

/**
 * Runtime-internal state slots the reset clears when they are
 * reachable on `globalThis`, without importing a runtime entry
 * (importing `/node` here would drag Node providers into every test
 * that only wants the reset, and `/testing` must stay importable
 * where the node entry is not). Runtime entries that keep
 * process-level state — node internals, warn-once sets, capture
 * sinks — publish it under one of these `Symbol.for` keys (the same
 * convention as the instance registry, so duplicate module copies
 * share the slot): either a reset function, a `Set`/`Map`/array to
 * empty in place, or an object whose `reset()`/`clear()` method (or
 * whose `warnOnce` / `captureSink` / `internals` members, same
 * shapes) clears it. Clearing is in place where possible so another
 * module copy holding the same object sees the cleared state.
 */
const INTERNAL_STATE_KEYS: readonly symbol[] = [
  Symbol.for('@auricvex/spectro/node-internals'),
  Symbol.for('@auricvex/spectro/node/internals'),
  Symbol.for('@auricvex/spectro/internals'),
  Symbol.for('@auricvex/spectro/warn-once'),
  Symbol.for('@auricvex/spectro/unknown-key-warnings'),
  Symbol.for('@auricvex/spectro/capture-sink'),
  Symbol.for('@auricvex/spectro/captured-sink'),
];

function clearInternalState(value: unknown, depth: number): void {
  if (depth > 2 || value === null || value === undefined) {
    return;
  }
  try {
    if (typeof value === 'function') {
      (value as () => void)();
      return;
    }
    if (value instanceof Set || value instanceof Map) {
      value.clear();
      return;
    }
    if (Array.isArray(value)) {
      value.length = 0;
      return;
    }
    if (typeof value === 'object') {
      const record = value as Record<string, unknown>;
      for (const method of ['reset', 'clear'] as const) {
        if (typeof record[method] === 'function') {
          (record[method] as () => void).call(value);
          break;
        }
      }
      for (const member of ['warnOnce', 'captureSink', 'capturedSink', 'internals'] as const) {
        if (member in record) {
          clearInternalState(record[member], depth + 1);
        }
      }
    }
  } catch {
    // A wedged internal slot must not block the reset; the registry
    // and captures are cleared regardless.
  }
}

function clearRuntimeInternals(): void {
  // Same-copy warn-once state (unknown config keys) lives in core;
  // other copies / runtime entries are reached via the slots above.
  resetUnknownKeyWarnings();
  const registry = globalThis as Record<symbol, unknown>;
  for (const key of INTERNAL_STATE_KEYS) {
    if (key in registry) {
      clearInternalState(registry[key], 0);
    }
  }
}

/**
 * Shut the active instance down, clear the global registry, clear
 * captured telemetry, and permit a fresh `init()`.
 *
 * Shutdown runs first and everything is cleared even if shutdown
 * throws (the error is rethrown after clearing), so a wedged instance
 * can never block the next test. Safe to call when nothing is
 * initialized, and safe to call twice. Fake upstream servers are not
 * closed — the caller owns them — but their captures are cleared.
 * Warn-once state and any runtime-internal state published under the
 * `Symbol.for` slots above (node internals, capture sinks) are
 * cleared too, so the next `init()` starts from a clean slate rather
 * than inheriting suppressed warnings or a stale sink.
 */
export async function resetSpectroForTests(): Promise<void> {
  const record = getInstanceRecord();
  let shutdownError: unknown;
  if (record !== undefined) {
    try {
      await record.guard.shutdown();
    } catch (error) {
      shutdownError = error;
    }
  }
  // Clear captures after shutdown so telemetry flushed by shutdown
  // itself does not leak into the next test.
  clearAllCapturedTelemetry();
  if (record !== undefined) {
    // Clear only if this record is still registered: a fresh instance
    // registered during shutdown (a test racing itself) is not ours to
    // remove. Clearing goes through the registry slot directly because
    // the core clear helper does not check identity.
    const registry = globalThis as Record<symbol, unknown>;
    if (registry[REGISTRY_KEY] === record) {
      delete registry[REGISTRY_KEY];
    }
  }
  clearRuntimeInternals();
  if (shutdownError !== undefined) {
    throw shutdownError;
  }
}

/**
 * Telemetry captured by every fake upstream started in this process
 * since the last `resetSpectroForTests()` / `clearCapturedTelemetry()`.
 * Prefer asserting on a specific upstream (`expectSpan(upstream, …)`)
 * when a test starts more than one; this aggregate exists for suites
 * that share one upstream across tests.
 */
export function getCapturedTelemetry(): CapturedTelemetry {
  return aggregateCapturedTelemetry();
}

/**
 * Clear captured telemetry from every fake upstream in this process
 * without shutting spectro down. Closed upstreams are forgotten.
 */
export function clearCapturedTelemetry(): void {
  clearAllCapturedTelemetry();
}

/**
 * A snapshot of the current instance's diagnostics counters — every
 * counter present, zero before `init()`, and still readable after
 * shutdown until `resetSpectroForTests()` clears the registry.
 * Assert on the counters that explain drops, e.g.
 * `expect(diagnosticsSnapshot().spansSampledOut).toBe(1)`.
 */
export function diagnosticsSnapshot(): Diagnostics {
  return diagnostics();
}
