import type { DiagnosticsStore } from '../core/diagnostics.js';
import {
  buildEnvelope,
  envelopeBytes,
  type OtlpSignal,
  type QueuedRecord,
  truncateRecord,
  utf8Bytes,
} from './otlp.js';

/**
 * Spectro browser transport (spec 7.6, D31/D38): own bounded queues
 * per signal, exact serialized-byte accounting, normal flush on
 * timer/count/bytes, and a final unload flush inside one combined
 * 56 KiB budget admitted errors-first. Delivery is at-least-once: a
 * retry after a lost response may duplicate a batch; there are no
 * idempotency keys in v1 and backends must tolerate duplicates.
 */

export const MAX_QUEUE_PER_SIGNAL = 500;
export const FLUSH_RECORD_COUNT = 50;
export const FLUSH_BYTES = 48 * 1024;
export const FLUSH_INTERVAL_MILLIS = 5000;
export const FINAL_FLUSH_BUDGET_BYTES = 56 * 1024;
const RETRY_DELAY_MILLIS = 2000;
const MAX_PAUSE_MILLIS = 5 * 60 * 1000;
const EXPORT_TIMEOUT_MILLIS = 10_000;

export interface TransportOptions {
  tracesUrl: string;
  logsUrl: string;
  resourceAttributes: Record<string, unknown>;
  diagnostics: DiagnosticsStore;
  /** The unwrapped platform fetch; spectro never exports through its own wrapper. */
  fetchFn: typeof fetch;
  /** navigator.sendBeacon when available. */
  sendBeacon?: ((url: string, data: Blob) => boolean) | undefined;
  /** Effective consent state; a disabled transport sends nothing. */
  isEnabled: () => boolean;
  /**
   * Relay mode (default): fetch sends carry `x-spectro-client: 1`
   * and sendBeacon URLs carry `?spectro-beacon=1`, because a
   * headerless beacon is otherwise indistinguishable from a
   * cross-site form post server-side. Direct-endpoint mode sends
   * plain OTLP with neither marker, so collector CORS only needs
   * content-type (spec 8.6).
   */
  relayMode?: boolean;
}

interface SendOutcome {
  ok: boolean;
  status?: number;
  retryAfterMillis?: number | undefined;
  error?: unknown;
}

export class BrowserTransport {
  readonly #options: TransportOptions;
  #queues: Record<OtlpSignal, QueuedRecord[]> = { traces: [], logs: [] };
  #timer: ReturnType<typeof setTimeout> | undefined;
  #flushing: Promise<void> | undefined;
  #pausedUntil = 0;
  #closed = false;
  #inFlight = 0;

  constructor(options: TransportOptions) {
    this.#options = options;
  }

  get depth(): number {
    return this.#queues.traces.length + this.#queues.logs.length;
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Accept a record. Overflow drops the newest record and counts it
   * (spec 7.6); a closed transport refuses so the caller can count
   * the shutdown drop.
   */
  enqueue(record: QueuedRecord): boolean {
    if (this.#closed) {
      return false;
    }
    const queue = this.#queues[record.signal];
    if (queue.length >= MAX_QUEUE_PER_SIGNAL) {
      this.#options.diagnostics.increment(
        record.signal === 'traces' ? 'spansDroppedQueueFull' : 'logRecordsDroppedQueueFull',
      );
      return false;
    }
    queue.push(record);
    if (this.depth >= FLUSH_RECORD_COUNT || this.#queuedBytes() >= FLUSH_BYTES) {
      this.#schedule(0);
    } else {
      this.#schedule(FLUSH_INTERVAL_MILLIS);
    }
    return true;
  }

  #queuedBytes(): number {
    // Exact envelope bytes, but only measured once the individually
    // serialized records approach the trigger, so enqueue stays cheap
    // for small queues.
    let individual = 0;
    for (const record of [...this.#queues.traces, ...this.#queues.logs]) {
      individual += record.bytes;
    }
    if (individual < FLUSH_BYTES - 4096) {
      return individual;
    }
    return (
      envelopeBytes('traces', this.#queues.traces, this.#options) +
      envelopeBytes('logs', this.#queues.logs, this.#options)
    );
  }

  #schedule(delayMillis: number): void {
    if (this.#timer !== undefined || this.#closed) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.flush();
    }, delayMillis);
  }

  /** Discard every queued record (consent revoke). Returns the count. */
  purge(): number {
    const discarded = this.depth;
    this.#queues = { traces: [], logs: [] };
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    return discarded;
  }

  /** Purge and refuse further records. Returns the purge count. */
  close(): number {
    this.#closed = true;
    return this.purge();
  }

  /**
   * Normal flush: batches of at most 50 records / ~48 KiB per signal
   * via fetch (status and Retry-After visible). Concurrent flushes
   * coalesce. Resolves even on export failure.
   */
  flush(): Promise<void> {
    if (this.#flushing !== undefined) {
      return this.#flushing.then(() => (this.depth > 0 ? this.flush() : undefined));
    }
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const flushing = this.#drain();
    this.#flushing = flushing;
    void flushing.finally(() => {
      if (this.#flushing === flushing) {
        this.#flushing = undefined;
      }
    });
    return flushing;
  }

  async #drain(): Promise<void> {
    while (this.depth > 0 && !this.#closed) {
      if (!this.#options.isEnabled()) {
        // Consent was revoked mid-drain; purge already counted the
        // queue, and nothing further may leave the device.
        return;
      }
      const pauseRemaining = this.#pausedUntil - Date.now();
      if (pauseRemaining > 0) {
        this.#schedule(pauseRemaining);
        return;
      }
      for (const signal of ['traces', 'logs'] as const) {
        const batch = this.#takeBatch(signal);
        if (batch.length > 0) {
          await this.#sendBatch(signal, batch);
        }
      }
    }
  }

  #takeBatch(signal: OtlpSignal): QueuedRecord[] {
    const queue = this.#queues[signal];
    const batch: QueuedRecord[] = [];
    while (queue.length > 0 && batch.length < FLUSH_RECORD_COUNT) {
      const next = queue[0];
      if (next === undefined) {
        break;
      }
      if (
        batch.length > 0 &&
        envelopeBytes(signal, [...batch, next], this.#options) > FLUSH_BYTES
      ) {
        break;
      }
      batch.push(next);
      queue.shift();
    }
    return batch;
  }

  async #sendBatch(signal: OtlpSignal, batch: QueuedRecord[]): Promise<void> {
    const body = buildEnvelope(signal, batch, this.#options);
    this.#inFlight += batch.length;
    try {
      let outcome = await this.#post(signal, body, false);
      if (!outcome.ok && outcome.status === 429) {
        this.#pause(outcome.retryAfterMillis);
        this.#dropBatch(batch, outcome);
        return;
      }
      if (!outcome.ok) {
        // One retry after 2 s with the same batch, then drop and
        // count (spec 7.6). At-least-once: the first attempt may
        // have landed despite the lost response.
        await delay(RETRY_DELAY_MILLIS);
        if (!this.#options.isEnabled() || this.#closed) {
          this.#options.diagnostics.increment('exportDropped', batch.length);
          return;
        }
        outcome = await this.#post(signal, body, false);
        if (!outcome.ok && outcome.status === 429) {
          this.#pause(outcome.retryAfterMillis);
        }
      }
      if (!outcome.ok) {
        this.#dropBatch(batch, outcome);
      }
    } finally {
      this.#inFlight -= batch.length;
    }
  }

  #dropBatch(batch: QueuedRecord[], outcome: SendOutcome): void {
    const { diagnostics } = this.#options;
    diagnostics.increment('exportDropped', batch.length);
    diagnostics.setLastExportError(outcome.error ?? new Error('export failed'), outcome.status);
  }

  #pause(retryAfterMillis: number | undefined): void {
    const pause = Math.min(retryAfterMillis ?? RETRY_DELAY_MILLIS, MAX_PAUSE_MILLIS);
    this.#pausedUntil = Date.now() + Math.max(0, pause);
    this.#schedule(Math.max(0, pause));
  }

  async #post(signal: OtlpSignal, body: string, keepalive: boolean): Promise<SendOutcome> {
    const { diagnostics } = this.#options;
    diagnostics.increment('exportAttempts');
    const url = signal === 'traces' ? this.#options.tracesUrl : this.#options.logsUrl;
    try {
      const response = await this.#fetchWithTimeout(url, body, keepalive);
      // The body is never read for content, only drained so the
      // connection can be reused; upstream bodies never reach logs.
      try {
        await response.body?.cancel();
      } catch {
        // Draining is best-effort.
      }
      if (response.ok) {
        return { ok: true, status: response.status };
      }
      diagnostics.increment('exportFailures');
      const outcome: SendOutcome = { ok: false, status: response.status };
      if (response.status === 429) {
        outcome.retryAfterMillis = parseRetryAfter(response.headers.get('retry-after'));
      }
      return outcome;
    } catch (error) {
      diagnostics.increment('exportFailures');
      return { ok: false, error };
    }
  }

  async #fetchWithTimeout(url: string, body: string, keepalive: boolean): Promise<Response> {
    const init: RequestInit = {
      method: 'POST',
      headers: this.#headers(),
      body,
      // Same-origin relay cookies ride along; cross-origin direct
      // mode sends no credentials (spec 8.6, no credential fields).
      credentials: 'same-origin',
      keepalive,
    };
    if (keepalive || typeof AbortController === 'undefined') {
      return this.#options.fetchFn(url, init);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, EXPORT_TIMEOUT_MILLIS);
    try {
      return await this.#options.fetchFn(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Final unload flush (spec 7.6): one combined 56 KiB budget across
   * both signals, candidates admitted errors-first by exact envelope
   * bytes, sendBeacon per signal with a keepalive-fetch fallback.
   * sendBeacon cannot set custom headers, so the payload is an
   * application/json Blob and nothing else. Records left behind are
   * dropped and counted; the tab is dying and honesty beats hope.
   * A 429 pause does not block this one attempt.
   */
  finalFlush(): Promise<void> {
    const { diagnostics } = this.#options;
    if (this.#closed || !this.#options.isEnabled()) {
      return Promise.resolve();
    }
    const candidates = [...this.#queues.traces, ...this.#queues.logs].sort(
      (a, b) => a.priority - b.priority || a.sequence - b.sequence,
    );
    this.#queues = { traces: [], logs: [] };
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const admitted: Record<OtlpSignal, QueuedRecord[]> = { traces: [], logs: [] };
    // Incremental exact accounting: an envelope is a fixed base plus,
    // per scope, a fixed wrapper, plus each record's exact bytes and
    // separating commas. This equals buildEnvelope(...).length in
    // UTF-8 bytes without rebuilding the envelope per candidate on
    // the pagehide path.
    const baseBytes: Record<OtlpSignal, number> = {
      traces: utf8Bytes(buildEnvelope('traces', [], this.#options)),
      logs: utf8Bytes(buildEnvelope('logs', [], this.#options)),
    };
    const scopeCounts = new Map<string, number>();
    const scopeTotals: Record<OtlpSignal, number> = { traces: 0, logs: 0 };
    let admittedBytes = 0;
    const incrementalCost = (record: QueuedRecord): number => {
      const key = `${record.signal}\u0000${record.scopeName}\u0000${record.scopeVersion ?? ''}`;
      const existing = scopeCounts.get(key) ?? 0;
      if (existing > 0) {
        return record.bytes + 1;
      }
      const scope: Record<string, unknown> = { name: record.scopeName };
      if (record.scopeVersion !== undefined) {
        scope['version'] = record.scopeVersion;
      }
      const itemKey = record.signal === 'traces' ? 'spans' : 'logRecords';
      const wrapper = JSON.stringify({ scope, [itemKey]: [] });
      const scopeComma = scopeTotals[record.signal] > 0 ? 1 : 0;
      const signalBase = admitted[record.signal].length === 0 ? baseBytes[record.signal] : 0;
      return signalBase + scopeComma + utf8Bytes(wrapper) + record.bytes;
    };
    const admit = (record: QueuedRecord, cost: number): void => {
      const key = `${record.signal}\u0000${record.scopeName}\u0000${record.scopeVersion ?? ''}`;
      if ((scopeCounts.get(key) ?? 0) === 0) {
        scopeTotals[record.signal] += 1;
      }
      scopeCounts.set(key, (scopeCounts.get(key) ?? 0) + 1);
      admitted[record.signal].push(record);
      admittedBytes += cost;
    };
    let dropped = 0;
    for (const candidate of candidates) {
      let record = candidate;
      let cost = incrementalCost(record);
      if (admittedBytes + cost > FINAL_FLUSH_BUDGET_BYTES) {
        const aloneBytes = envelopeBytes(record.signal, [record], this.#options);
        if (aloneBytes > FINAL_FLUSH_BUDGET_BYTES) {
          record = truncateRecord(record, FINAL_FLUSH_BUDGET_BYTES);
          cost = incrementalCost(record);
        }
        if (admittedBytes + cost > FINAL_FLUSH_BUDGET_BYTES) {
          dropped += 1;
          continue;
        }
      }
      admit(record, cost);
    }
    diagnostics.increment('exportDropped', dropped);

    const sends: Array<Promise<void>> = [];
    for (const signal of ['traces', 'logs'] as const) {
      const records = admitted[signal];
      if (records.length === 0) {
        continue;
      }
      const body = buildEnvelope(signal, records, this.#options);
      // Admission was decided on exact bytes; assert the invariant
      // in diagnostics terms rather than trusting the arithmetic.
      if (utf8Bytes(body) > FINAL_FLUSH_BUDGET_BYTES) {
        diagnostics.increment('exportDropped', records.length);
        continue;
      }
      sends.push(this.#sendFinal(signal, body, records.length));
    }
    return Promise.all(sends).then(() => undefined);
  }

  #headers(): Record<string, string> {
    return this.#options.relayMode === false
      ? { 'content-type': 'application/json' }
      : { 'content-type': 'application/json', 'x-spectro-client': '1' };
  }

  #beaconUrl(url: string): string {
    return this.#options.relayMode === false ? url : `${url}?spectro-beacon=1`;
  }

  async #sendFinal(signal: OtlpSignal, body: string, recordCount: number): Promise<void> {
    const { diagnostics } = this.#options;
    const url = signal === 'traces' ? this.#options.tracesUrl : this.#options.logsUrl;
    diagnostics.increment('exportAttempts');
    let beaconQueued = false;
    const sendBeacon = this.#options.sendBeacon;
    if (sendBeacon !== undefined && typeof Blob !== 'undefined') {
      try {
        beaconQueued = sendBeacon(
          this.#beaconUrl(url),
          new Blob([body], { type: 'application/json' }),
        );
      } catch {
        beaconQueued = false;
      }
    }
    if (beaconQueued) {
      diagnostics.increment('beaconFlushes');
      return;
    }
    diagnostics.increment('beaconFailures');
    // Fallback: keepalive fetch can set headers and shares a similar
    // byte budget, which the 56 KiB combined cap already respects.
    // The beacon attempt above is not double-counted as an export
    // attempt; this fetch is the counted attempt's delivery path.
    try {
      const response = await this.#options.fetchFn(url, {
        method: 'POST',
        headers: this.#headers(),
        body,
        credentials: 'same-origin',
        keepalive: true,
      });
      try {
        await response.body?.cancel();
      } catch {
        // Best-effort drain.
      }
      if (!response.ok) {
        diagnostics.increment('exportFailures');
        diagnostics.increment('exportDropped', recordCount);
        diagnostics.setLastExportError(new Error('export failed'), response.status);
      }
    } catch (error) {
      diagnostics.increment('exportFailures');
      diagnostics.increment('exportDropped', recordCount);
      diagnostics.setLastExportError(error);
    }
  }
}

function delay(millis: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, millis);
  });
}

/** Retry-After as delta-seconds or HTTP-date, bounded by the caller. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const date = Date.parse(value);
  if (!Number.isNaN(date)) {
    return Math.max(0, date - Date.now());
  }
  return undefined;
}
