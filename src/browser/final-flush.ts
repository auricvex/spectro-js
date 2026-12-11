import {
  buildEnvelope,
  type EnvelopeOptions,
  envelopeBytes,
  type OtlpSignal,
  type QueuedRecord,
  truncateRecord,
  utf8Bytes,
} from './otlp.js';

/**
 * Final-flush admission (spec 7.6, D31): one combined 56 KiB budget
 * across traces and logs, candidates admitted in priority order —
 * errors first, then navigation/web-vitals, other logs, spans, user
 * actions — by exact serialized envelope bytes. A single record
 * larger than the whole budget is truncated once and retried;
 * records left behind are dropped and counted by the caller.
 */

export const FINAL_FLUSH_BUDGET_BYTES = 56 * 1024;

export interface FinalFlushSelection {
  admitted: Record<OtlpSignal, QueuedRecord[]>;
  dropped: number;
}

export function selectFinalFlush(
  candidates: readonly QueuedRecord[],
  options: EnvelopeOptions,
): FinalFlushSelection {
  const sorted = [...candidates].sort((a, b) => a.priority - b.priority || a.sequence - b.sequence);
  const admitted: Record<OtlpSignal, QueuedRecord[]> = { traces: [], logs: [] };
  // Incremental exact accounting: an envelope is a fixed base plus,
  // per scope, a fixed wrapper, plus each record's exact bytes and
  // separating commas. This equals the built envelope's UTF-8 length
  // without rebuilding it per candidate on the pagehide path.
  const baseBytes: Record<OtlpSignal, number> = {
    traces: utf8Bytes(buildEnvelope('traces', [], options)),
    logs: utf8Bytes(buildEnvelope('logs', [], options)),
  };
  const scopeCounts = new Map<string, number>();
  const scopeTotals: Record<OtlpSignal, number> = { traces: 0, logs: 0 };
  let admittedBytes = 0;
  const scopeKey = (record: QueuedRecord): string =>
    `${record.signal}\u0000${record.scopeName}\u0000${record.scopeVersion ?? ''}`;
  const incrementalCost = (record: QueuedRecord): number => {
    if ((scopeCounts.get(scopeKey(record)) ?? 0) > 0) {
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
  let dropped = 0;
  for (const candidate of sorted) {
    let record = candidate;
    let cost = incrementalCost(record);
    if (admittedBytes + cost > FINAL_FLUSH_BUDGET_BYTES) {
      const aloneBytes = envelopeBytes(record.signal, [record], options);
      if (aloneBytes > FINAL_FLUSH_BUDGET_BYTES) {
        record = truncateRecord(record, FINAL_FLUSH_BUDGET_BYTES);
        cost = incrementalCost(record);
      }
      if (admittedBytes + cost > FINAL_FLUSH_BUDGET_BYTES) {
        dropped += 1;
        continue;
      }
    }
    const key = scopeKey(record);
    if ((scopeCounts.get(key) ?? 0) === 0) {
      scopeTotals[record.signal] += 1;
    }
    scopeCounts.set(key, (scopeCounts.get(key) ?? 0) + 1);
    admitted[record.signal].push(record);
    admittedBytes += cost;
  }
  return { admitted, dropped };
}
