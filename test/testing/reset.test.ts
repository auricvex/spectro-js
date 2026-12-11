import { afterEach, describe, expect, it } from 'vitest';

import { warnUnknownConfigKeys } from '../../src/core/config.js';
import { DiagnosticsStore } from '../../src/core/diagnostics.js';
import { logger, traced } from '../../src/core/dispatch.js';
import {
  buildConfigIdentity,
  clearInstanceRecord,
  decideInit,
  getActiveInstance,
  getInstanceState,
  setActiveInstance,
  transitionInstanceState,
} from '../../src/core/lifecycle.js';
import {
  clearCapturedTelemetry,
  diagnosticsSnapshot,
  type FakeUpstream,
  getCapturedTelemetry,
  resetSpectroForTests,
  startFakeUpstream,
} from '../../src/testing/index.js';
import type { Logger, SpectroGuard } from '../../src/types.js';

/**
 * Reset semantics are tested against the registry with a fake guard
 * because the Node `init()` implementation lands in a parallel
 * Phase 1 batch; in this branch it still throws not-yet-implemented.
 * The coordinator must re-verify reset → fresh real `init()` after
 * the Node batch merges (see the example smoke todo).
 */
function fakeGuard(overrides: Partial<SpectroGuard> = {}): {
  guard: SpectroGuard;
  calls: string[];
} {
  const calls: string[] = [];
  const fakeLogger: Logger = {
    trace: () => {},
    debug: () => {},
    info: (message) => calls.push(`info:${message}`),
    warn: () => {},
    error: () => {},
    fatal: () => {},
    child: () => fakeLogger,
  };
  const guard: SpectroGuard = {
    logger: fakeLogger,
    enabled: true,
    flush: async () => {
      calls.push('flush');
    },
    shutdown: async () => {
      calls.push('shutdown');
    },
    diagnostics: () => {
      throw new Error('diagnostics come from the store in these tests');
    },
    setEnabled: () => {},
    captureException: () => {},
    traced: async (name, fn) => {
      calls.push(`span:${name}`);
      return fn();
    },
    otel: {
      tracer: () => {
        throw new Error('not used in this test');
      },
      meter: () => {
        throw new Error('not used in this test');
      },
      logger: () => {
        throw new Error('not used in this test');
      },
    },
    ...overrides,
  };
  return { guard, calls };
}

let upstream: FakeUpstream | undefined;

afterEach(async () => {
  clearInstanceRecord();
  await upstream?.close();
  upstream = undefined;
});

describe('testing/resetSpectroForTests', () => {
  it('is safe when nothing is initialized, and twice in a row', async () => {
    await expect(resetSpectroForTests()).resolves.toBeUndefined();
    await expect(resetSpectroForTests()).resolves.toBeUndefined();
    expect(getInstanceState()).toBe('uninitialized');
  });

  it('shuts the instance down, clears the registry, permits fresh init', async () => {
    const first = fakeGuard();
    setActiveInstance(first.guard, buildConfigIdentity({ serviceName: 'example-service' }));
    logger.info('before reset');
    await traced('example.operation', async () => {});
    expect(first.calls).toEqual(['info:before reset', 'span:example.operation']);

    await resetSpectroForTests();
    expect(first.calls).toContain('shutdown');
    expect(getInstanceState()).toBe('uninitialized');
    expect(getActiveInstance()).toBeUndefined();

    // Fresh init is permitted: the duplicate-init decision is "create"
    // again, and a new guard can register and receive dispatch.
    expect(decideInit(buildConfigIdentity({ serviceName: 'example-service' })).action).toBe(
      'create',
    );
    const second = fakeGuard();
    setActiveInstance(second.guard, buildConfigIdentity({ serviceName: 'example-service' }));
    logger.info('after reset');
    expect(second.calls).toEqual(['info:after reset']);
  });

  it('resets an instance that already shut down (init-after-shutdown path)', async () => {
    const { guard, calls } = fakeGuard();
    const record = setActiveInstance(
      guard,
      buildConfigIdentity({ serviceName: 'example-service' }),
    );
    transitionInstanceState(record, 'shutdown');
    expect(() => decideInit(buildConfigIdentity({ serviceName: 'example-service' }))).toThrow(
      /shut down/,
    );

    await resetSpectroForTests();
    expect(calls).toContain('shutdown');
    expect(getInstanceState()).toBe('uninitialized');
    expect(decideInit(buildConfigIdentity({ serviceName: 'example-service' })).action).toBe(
      'create',
    );
  });

  it('clears the registry even when shutdown throws, then rethrows', async () => {
    const failure = new Error('example shutdown failure');
    const { guard } = fakeGuard({
      shutdown: async () => {
        throw failure;
      },
    });
    setActiveInstance(guard, buildConfigIdentity({ serviceName: 'example-service' }));

    await expect(resetSpectroForTests()).rejects.toBe(failure);
    expect(getInstanceState()).toBe('uninitialized');
    expect(decideInit(buildConfigIdentity({ serviceName: 'example-service' })).action).toBe(
      'create',
    );
  });

  it('clears warn-once state so warnings fire again after reset', async () => {
    const warnings: string[] = [];
    const warn = (message: string) => warnings.push(message);
    warnUnknownConfigKeys({ resetProbeKey: 1 }, [], { warn });
    warnUnknownConfigKeys({ resetProbeKey: 1 }, [], { warn });
    expect(warnings).toHaveLength(1);

    await resetSpectroForTests();

    warnUnknownConfigKeys({ resetProbeKey: 1 }, [], { warn });
    expect(warnings).toHaveLength(2);
  });

  it('clears runtime internals published under Symbol.for slots', async () => {
    // Simulates a runtime entry (another module copy) that keeps
    // node internals / warn-once / capture-sink state on globalThis.
    // Reset must clear it without importing the node entry.
    const registry = globalThis as Record<symbol, unknown>;
    const internalsKey = Symbol.for('@auricvex/spectro/node-internals');
    const sinkKey = Symbol.for('@auricvex/spectro/capture-sink');
    const warnKey = Symbol.for('@auricvex/spectro/warn-once');
    const warnOnce = new Set(['some warning']);
    const captureSink = new Map([['span', 1]]);
    let resetCalls = 0;
    registry[internalsKey] = { warnOnce, captureSink };
    registry[sinkKey] = ['captured'];
    registry[warnKey] = () => {
      resetCalls += 1;
    };
    try {
      await resetSpectroForTests();
      expect(warnOnce.size).toBe(0);
      expect(captureSink.size).toBe(0);
      expect(registry[sinkKey]).toEqual([]);
      expect(resetCalls).toBe(1);
    } finally {
      delete registry[internalsKey];
      delete registry[sinkKey];
      delete registry[warnKey];
    }
  });

  it('captured-provider registry is shared via Symbol.for across copies', async () => {
    const registry = globalThis as Record<symbol, unknown>;
    const key = Symbol.for('@auricvex/spectro/testing/captured-providers');
    const shared = new Set<unknown>();
    registry[key] = shared;
    let providerCleared = false;
    const foreignProvider = {
      captured: () => ({
        spans: [],
        logs: [
          {
            level: 'info',
            message: 'from another copy',
            attributes: {},
            resourceAttributes: {},
            scopeAttributes: {},
          },
        ],
        metrics: [],
        events: [],
      }),
      clear: () => {
        providerCleared = true;
      },
      closed: false,
    };
    shared.add(foreignProvider);
    try {
      // A provider registered by "another copy" is aggregated here…
      expect(getCapturedTelemetry().logs.map((log) => log.message)).toContain('from another copy');
      // …an upstream started here registers into the same set…
      upstream = await startFakeUpstream();
      expect(shared.size).toBe(2);
      // …and clearing reaches both.
      clearCapturedTelemetry();
      expect(providerCleared).toBe(true);
    } finally {
      await upstream?.close();
      upstream = undefined;
      delete registry[key];
    }
  });

  it('clears captured telemetry, including anything flushed by shutdown', async () => {
    upstream = await startFakeUpstream();
    const { guard } = fakeGuard({
      shutdown: async () => {
        // Simulate a final flush during shutdown.
        await fetch(`${upstream?.url}/v1/logs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            resourceLogs: [
              {
                scopeLogs: [
                  {
                    logRecords: [{ severityNumber: 9, body: { stringValue: 'final flush' } }],
                  },
                ],
              },
            ],
          }),
        });
      },
    });
    setActiveInstance(guard, buildConfigIdentity({ serviceName: 'example-service' }));

    await resetSpectroForTests();
    expect(getCapturedTelemetry().logs).toHaveLength(0);
    expect(upstream.logs).toHaveLength(0);
    // The upstream itself is caller-owned and keeps running.
    expect(upstream.closed).toBe(false);
  });
});

describe('testing/diagnosticsSnapshot', () => {
  it('is all zeros before init and reflects the instance store after', async () => {
    const before = diagnosticsSnapshot();
    expect(before.spansStarted).toBe(0);
    expect(before.exportFailures).toBe(0);
    expect(before.lastExportError).toBeUndefined();

    const store = new DiagnosticsStore();
    store.increment('spansStarted', 3);
    store.increment('spansSampledOut', 1);
    const { guard } = fakeGuard();
    setActiveInstance(guard, buildConfigIdentity({ serviceName: 'example-service' }), {
      diagnostics: store,
    });

    const snapshot = diagnosticsSnapshot();
    expect(snapshot.spansStarted).toBe(3);
    expect(snapshot.spansSampledOut).toBe(1);
    // Snapshots are copies: mutating one cannot corrupt the store.
    snapshot.spansStarted = 999;
    expect(diagnosticsSnapshot().spansStarted).toBe(3);

    await resetSpectroForTests();
    expect(diagnosticsSnapshot().spansStarted).toBe(0);
  });
});
