import type { Diagnostics } from './types.js';

/** A fresh, zeroed diagnostics snapshot. Internal; not a public export. */
export function emptyDiagnostics(): Diagnostics {
  return {
    initIgnored: 0,
    spansStarted: 0,
    spansSampledOut: 0,
    spansForceKept: 0,
    spansDroppedQueueFull: 0,
    logRecordsEmitted: 0,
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
