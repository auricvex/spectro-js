import { describe, expect, it, vi } from 'vitest';
import {
  PRIORITY_ERROR,
  PRIORITY_LOG,
  PRIORITY_NAVIGATION_VITALS,
  PRIORITY_SPAN,
  PRIORITY_USER_ACTION,
  type QueuedRecord,
  queuedRecord,
  utf8Bytes,
} from '../../src/browser/otlp.js';
import { BrowserTransport, FINAL_FLUSH_BUDGET_BYTES } from '../../src/browser/transport.js';
import { DiagnosticsStore } from '../../src/core/diagnostics.js';

interface Harness {
  transport: BrowserTransport;
  diagnostics: DiagnosticsStore;
  fetches: Array<{ url: string; init: RequestInit }>;
  beacons: Array<{ url: string; type: string; body: string }>;
}

function harness(
  options: {
    beaconResult?: boolean;
    fetchResponder?: (url: string, init: RequestInit) => Promise<Response>;
    relayMode?: boolean;
  } = {},
): Harness {
  const diagnostics = new DiagnosticsStore();
  const fetches: Harness['fetches'] = [];
  const beacons: Harness['beacons'] = [];
  const transport = new BrowserTransport({
    tracesUrl: 'https://example.com/__spectro/v1/traces',
    logsUrl: 'https://example.com/__spectro/v1/logs',
    resourceAttributes: { 'service.name': 'example-service' },
    diagnostics,
    fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetches.push({ url, init: init ?? {} });
      return options.fetchResponder?.(url, init ?? {}) ?? new Response('{}', { status: 200 });
    }) as typeof fetch,
    sendBeacon: (url, data) => {
      void data.text().then((body) => {
        beacons.push({ url, type: data.type, body });
      });
      return options.beaconResult ?? true;
    },
    isEnabled: () => true,
    ...(options.relayMode === undefined ? {} : { relayMode: options.relayMode }),
  });
  return { transport, diagnostics, fetches, beacons };
}

function logRecord(priority: QueuedRecord['priority'], marker: string, size = 200): QueuedRecord {
  return queuedRecord('logs', priority, '@auricvex/spectro', '0.0.0', {
    body: { stringValue: marker.repeat(Math.max(1, Math.floor(size / marker.length))) },
    attributes: [{ key: 'marker', value: { stringValue: marker } }],
  });
}

function spanRecord(marker: string, size = 200): QueuedRecord {
  return queuedRecord('traces', PRIORITY_SPAN, '@auricvex/spectro', '0.0.0', {
    name: marker.repeat(Math.max(1, Math.floor(size / marker.length))),
    traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    spanId: 'bbbbbbbbbbbbbbbb',
  });
}

async function settle(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('browser/final-flush-budget (case 12)', () => {
  it('combined traces+logs beacon stays within 56 KiB, errors admitted first', async () => {
    const { transport, diagnostics, beacons } = harness();
    // Fill far beyond the budget with low-priority records first.
    for (let index = 0; index < 60; index += 1) {
      transport.enqueue(logRecord(PRIORITY_USER_ACTION, 'action-', 2000));
    }
    for (let index = 0; index < 20; index += 1) {
      transport.enqueue(spanRecord('span-', 2000));
    }
    transport.enqueue(logRecord(PRIORITY_LOG, 'plain-log-', 1000));
    transport.enqueue(logRecord(PRIORITY_NAVIGATION_VITALS, 'vital-', 1000));
    transport.enqueue(logRecord(PRIORITY_ERROR, 'the-error-', 1000));

    await transport.finalFlush();
    await settle();

    expect(beacons.length).toBeGreaterThan(0);
    const totalBytes = beacons.reduce((sum, beacon) => sum + utf8Bytes(beacon.body), 0);
    expect(totalBytes).toBeLessThanOrEqual(FINAL_FLUSH_BUDGET_BYTES);
    const allBodies = beacons.map((beacon) => beacon.body).join('');
    expect(allBodies).toContain('the-error-');
    expect(allBodies).toContain('vital-');
    expect(allBodies).toContain('plain-log-');
    // Left-behind records are dropped and counted, never silent.
    expect(diagnostics.snapshot().exportDropped).toBeGreaterThan(0);
    expect(diagnostics.snapshot().beaconFlushes).toBe(beacons.length);
    expect(transport.depth).toBe(0);
  });

  it('beacon URL carries ?spectro-beacon=1 and no custom headers are possible', async () => {
    const { transport, beacons } = harness();
    transport.enqueue(logRecord(PRIORITY_ERROR, 'err-'));
    transport.enqueue(spanRecord('span-'));
    await transport.finalFlush();
    await settle();
    expect(beacons).toHaveLength(2);
    for (const beacon of beacons) {
      expect(beacon.url).toMatch(/\?spectro-beacon=1$/);
      expect(beacon.type).toBe('application/json');
    }
  });

  it('fetch and keepalive sends carry x-spectro-client: 1 in relay mode', async () => {
    const normal = harness();
    normal.transport.enqueue(logRecord(PRIORITY_LOG, 'log-'));
    await normal.transport.flush();
    expect(normal.fetches).toHaveLength(1);
    expect(new Headers(normal.fetches[0]?.init.headers).get('x-spectro-client')).toBe('1');
    expect(normal.fetches[0]?.url).not.toContain('spectro-beacon');

    // Beacon refused -> keepalive fetch fallback with the header.
    const fallback = harness({ beaconResult: false });
    fallback.transport.enqueue(logRecord(PRIORITY_ERROR, 'err-'));
    await fallback.transport.finalFlush();
    expect(fallback.fetches).toHaveLength(1);
    expect(fallback.fetches[0]?.init.keepalive).toBe(true);
    expect(new Headers(fallback.fetches[0]?.init.headers).get('x-spectro-client')).toBe('1');
    expect(fallback.diagnostics.snapshot().beaconFailures).toBe(1);
  });

  it('direct-endpoint mode sends plain OTLP: no marker, no client header', async () => {
    const { transport, fetches, beacons } = harness({ relayMode: false });
    transport.enqueue(logRecord(PRIORITY_LOG, 'log-'));
    await transport.flush();
    expect(new Headers(fetches[0]?.init.headers).get('x-spectro-client')).toBeNull();
    transport.enqueue(logRecord(PRIORITY_ERROR, 'err-'));
    await transport.finalFlush();
    await settle();
    expect(beacons[0]?.url).not.toContain('spectro-beacon');
  });

  it('a single oversized record is truncated once and admitted', async () => {
    const { transport, beacons } = harness();
    transport.enqueue(logRecord(PRIORITY_ERROR, 'big-error-', 200_000));
    await transport.finalFlush();
    await settle();
    expect(beacons).toHaveLength(1);
    expect(utf8Bytes(beacons[0]?.body ?? '')).toBeLessThanOrEqual(FINAL_FLUSH_BUDGET_BYTES);
    expect(beacons[0]?.body).toContain('[TRUNCATED]');
  });
});

describe('browser transport normal flush', () => {
  it('queue caps drop newest and count per signal', () => {
    const { transport, diagnostics } = harness();
    for (let index = 0; index < 505; index += 1) {
      transport.enqueue(logRecord(PRIORITY_LOG, 'x'));
    }
    for (let index = 0; index < 502; index += 1) {
      transport.enqueue(spanRecord('y'));
    }
    expect(transport.depth).toBe(1000);
    expect(diagnostics.snapshot().logRecordsDroppedQueueFull).toBe(5);
    expect(diagnostics.snapshot().spansDroppedQueueFull).toBe(2);
    transport.close();
  });

  it('failed batch retries once after 2 s, then drops and counts', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const { transport, diagnostics } = harness({
        fetchResponder: async () => {
          attempts += 1;
          return new Response('no', { status: 500 });
        },
      });
      transport.enqueue(logRecord(PRIORITY_LOG, 'log-'));
      const flushing = transport.flush();
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      await flushing;
      expect(attempts).toBe(2);
      const snapshot = diagnostics.snapshot();
      expect(snapshot.exportAttempts).toBe(2);
      expect(snapshot.exportFailures).toBe(2);
      expect(snapshot.exportDropped).toBe(1);
      expect(snapshot.lastExportError).toBe('Error HTTP 500');
    } finally {
      vi.useRealTimers();
    }
  });

  it('429 pauses normal export for Retry-After; final flush still attempts once', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const { transport, diagnostics, beacons } = harness({
        fetchResponder: async () => {
          attempts += 1;
          return new Response('slow down', {
            status: 429,
            headers: { 'retry-after': '30' },
          });
        },
      });
      transport.enqueue(logRecord(PRIORITY_LOG, 'first-'));
      await transport.flush();
      expect(attempts).toBe(1);
      expect(diagnostics.snapshot().exportDropped).toBe(1);

      transport.enqueue(logRecord(PRIORITY_LOG, 'second-'));
      await transport.flush();
      // Paused: no second attempt yet.
      expect(attempts).toBe(1);
      expect(transport.depth).toBe(1);

      // Final flush during the pause is attempted once anyway.
      await transport.finalFlush();
      await vi.advanceTimersByTimeAsync(0);
      expect(beacons).toHaveLength(1);
      expect(transport.depth).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('purge discards and counts through the caller', async () => {
    const { transport, fetches } = harness();
    transport.enqueue(logRecord(PRIORITY_LOG, 'a'));
    transport.enqueue(spanRecord('b'));
    expect(transport.purge()).toBe(2);
    await transport.flush();
    expect(fetches).toHaveLength(0);
  });
});
