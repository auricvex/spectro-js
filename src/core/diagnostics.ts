import type { Diagnostics } from '../types.js';

/** Every diagnostics counter except the sanitized `lastExportError`. */
export type CounterName = Exclude<keyof Diagnostics, 'lastExportError'>;

/** A fresh, zeroed diagnostics snapshot. Internal; not a public export. */
export function emptyDiagnostics(): Diagnostics {
  return {
    initIgnored: 0,
    spansStarted: 0,
    spansSampledOut: 0,
    spansForceKept: 0,
    spansDroppedQueueFull: 0,
    logRecordsEmitted: 0,
    logRecordsSampledOut: 0,
    logRecordsDroppedQueueFull: 0,
    eventsEmitted: 0,
    errorsCaptured: 0,
    errorsDeduped: 0,
    errorsRateCapped: 0,
    exportAttempts: 0,
    exportFailures: 0,
    exportDropped: 0,
    redactionErrors: 0,
    redactionsApplied: 0,
    attributesTruncated: 0,
    valuesTruncated: 0,
    shutdownDropped: 0,
    consentDropped: 0,
    beaconFlushes: 0,
    beaconFailures: 0,
    relayRequests: 0,
    relayRejected: 0,
    relayRateLimited: 0,
    relayUpstreamRejectedRecords: 0,
  };
}

const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;

/**
 * Sanitize an export failure to `ErrorName` or `ErrorName HTTP <status>`.
 * Messages, URLs, headers, and upstream bodies never survive this: only a
 * name matching a strict identifier shape and an integer HTTP status are
 * kept, everything else collapses to `Error`.
 */
export function sanitizeExportError(error: unknown, status?: number): string {
  let name = 'Error';
  let resolvedStatus = status;
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    // Each access is guarded: a throwing name/status getter must not
    // turn error reporting into a new error.
    try {
      const rawName: unknown = record['name'];
      if (typeof rawName === 'string' && SAFE_ERROR_NAME.test(rawName)) {
        name = rawName;
      }
    } catch {
      name = 'Error';
    }
    if (resolvedStatus === undefined) {
      for (const key of ['status', 'statusCode', 'code']) {
        try {
          const value: unknown = record[key];
          if (typeof value === 'number' && Number.isInteger(value)) {
            resolvedStatus = value;
            break;
          }
        } catch {
          // Keep looking; the status is optional decoration.
        }
      }
    }
  }
  if (
    resolvedStatus !== undefined &&
    Number.isInteger(resolvedStatus) &&
    resolvedStatus >= 100 &&
    resolvedStatus <= 599
  ) {
    return `${name} HTTP ${resolvedStatus}`;
  }
  return name;
}

/**
 * Mutable counter store behind `diagnostics()`. Counters are monotonic
 * for the life of an instance; snapshots are copies, so callers can never
 * mutate the store. Runtime-irrelevant counters stay 0, never absent.
 */
export class DiagnosticsStore {
  readonly #counters: Record<CounterName, number>;
  #lastExportError: string | undefined;

  constructor() {
    const { lastExportError: _absent, ...counters } = emptyDiagnostics();
    this.#counters = counters;
  }

  /** Increment one counter. Non-positive or non-finite amounts are ignored. */
  increment(counter: CounterName, by = 1): void {
    if (!Number.isFinite(by) || by <= 0) {
      return;
    }
    this.#counters[counter] += Math.floor(by);
  }

  /** Read one counter without taking a full snapshot. */
  get(counter: CounterName): number {
    return this.#counters[counter];
  }

  /** Record a sanitized export failure (name + HTTP status only). */
  setLastExportError(error: unknown, status?: number): void {
    this.#lastExportError = sanitizeExportError(error, status);
  }

  clearLastExportError(): void {
    this.#lastExportError = undefined;
  }

  /** A copy of the current counters, safe to hand to application code. */
  snapshot(): Diagnostics {
    const snapshot: Diagnostics = { ...this.#counters };
    if (this.#lastExportError !== undefined) {
      snapshot.lastExportError = this.#lastExportError;
    }
    return snapshot;
  }
}

export function createDiagnosticsStore(): DiagnosticsStore {
  return new DiagnosticsStore();
}
