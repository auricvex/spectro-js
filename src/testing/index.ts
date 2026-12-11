/**
 * spectro testing entry: an in-memory harness for tests, plus the
 * instance reset that permits a fresh `init()`.
 *
 * Test-only: production code must not import this entry.
 *
 * Phase 1 status: `resetSpectroForTests()` is real (it shuts the
 * active instance down and clears the registry). The captured
 * spans/logs/metrics harness lands with the Node core in the next
 * Phase 1 batch; `getCapturedTelemetry()` throws a clear
 * not-yet-implemented error until then.
 */
import { clearActiveInstance, notYetImplemented } from '../core/lifecycle.js';
import type { Attributes } from '../types.js';

export interface CapturedSpan {
  name: string;
  traceId: string;
  spanId: string;
  attributes: Attributes;
}

export interface CapturedLogRecord {
  level: string;
  message: string;
  attributes: Attributes;
  traceId?: string;
  spanId?: string;
}

export interface CapturedMetric {
  name: string;
  value: number;
  attributes: Attributes;
}

export interface CapturedTelemetry {
  spans: CapturedSpan[];
  logs: CapturedLogRecord[];
  metrics: CapturedMetric[];
  /** Browser events (log records with an event name). */
  events: CapturedLogRecord[];
}

/**
 * Shut the active instance down, clear the global registry, and
 * permit a fresh `init()`. Safe to call when nothing is initialized.
 */
export async function resetSpectroForTests(): Promise<void> {
  const instance = clearActiveInstance();
  if (instance !== undefined) {
    await instance.shutdown();
  }
}

/** Telemetry captured by the in-memory harness for the current instance. */
export function getCapturedTelemetry(): CapturedTelemetry {
  throw notYetImplemented('getCapturedTelemetry()', 'Phase 1');
}
