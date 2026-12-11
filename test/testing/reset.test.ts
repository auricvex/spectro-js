import { afterEach, describe, expect, it } from 'vitest';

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
