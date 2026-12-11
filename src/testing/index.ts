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
 * Shut the active instance down, clear the global registry, clear
 * captured telemetry, and permit a fresh `init()`.
 *
 * Shutdown runs first and the registry is cleared even if shutdown
 * throws (the error is rethrown after clearing), so a wedged instance
 * can never block the next test. Safe to call when nothing is
 * initialized, and safe to call twice. Fake upstream servers are not
 * closed — the caller owns them — but their captures are cleared.
 */
export async function resetSpectroForTests(): Promise<void> {
  const record = getInstanceRecord();
  if (record === undefined) {
    clearAllCapturedTelemetry();
    return;
  }
  let shutdownError: unknown;
  try {
    await record.guard.shutdown();
  } catch (error) {
    shutdownError = error;
  }
  // Clear captures after shutdown so telemetry flushed by shutdown
  // itself does not leak into the next test.
  clearAllCapturedTelemetry();
  // Clear only if this record is still registered: a fresh instance
  // registered during shutdown (a test racing itself) is not ours to
  // remove. Clearing goes through the registry slot directly because
  // the core clear helper does not check identity.
  const registry = globalThis as Record<symbol, unknown>;
  if (registry[REGISTRY_KEY] === record) {
    delete registry[REGISTRY_KEY];
  }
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
