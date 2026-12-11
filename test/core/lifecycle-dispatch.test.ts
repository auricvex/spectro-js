import { afterEach, describe, expect, it } from 'vitest';

import { captureException, diagnostics, logger, traced } from '../../src/core/dispatch.js';
import {
  buildConfigIdentity,
  canTransition,
  clearInstanceRecord,
  compareConfigIdentity,
  decideInit,
  getActiveInstance,
  getInstanceState,
  REGISTRY_KEY,
  setActiveInstance,
  transitionInstanceState,
} from '../../src/core/lifecycle.js';
import { DiagnosticsStore } from '../../src/core/diagnostics.js';
import type { Attributes, Logger, SpectroGuard } from '../../src/types.js';
import { SpectroConfigError } from '../../src/types.js';

function fakeGuard(log: string[]): SpectroGuard {
  const fakeLogger: Logger = {
    trace: (message) => log.push(`trace:${message}`),
    debug: (message) => log.push(`debug:${message}`),
    info: (message, attributes) => log.push(`info:${message}:${JSON.stringify(attributes ?? {})}`),
    warn: (message) => log.push(`warn:${message}`),
    error: (message) => log.push(`error:${message}`),
    fatal: (message) => log.push(`fatal:${message}`),
    child: () => fakeLogger,
  };
  return {
    logger: fakeLogger,
    enabled: true,
    flush: async () => {},
    shutdown: async () => {},
    diagnostics: () => {
      throw new Error('not used in this test');
    },
    setEnabled: () => {},
    captureException: (error: unknown, attributes?: Attributes) =>
      log.push(`capture:${String(error)}:${JSON.stringify(attributes ?? {})}`),
    traced: async (name, fn) => {
      log.push(`span:${name}`);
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
  };
}

afterEach(() => {
  clearInstanceRecord();
});

describe('core/lifecycle-registry', () => {
  it('helpers are safe no-ops before init and dispatch when active', async () => {
    expect(getInstanceState()).toBe('uninitialized');
    expect(() => logger.info('hello')).not.toThrow();
    expect(() => captureException(new Error('example'))).not.toThrow();
    expect(diagnostics().spansStarted).toBe(0);
    await expect(traced('example.op', async () => 42)).resolves.toBe(42);
    const failure = new Error('example failure');
    await expect(
      traced('example.failing', () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    const log: string[] = [];
    setActiveInstance(fakeGuard(log), buildConfigIdentity({ serviceName: 'example-service' }));
    expect(getActiveInstance()).toBeDefined();
    logger.child({ request: 'example' }).info('hello', { extra: 1 });
    await traced('example.op', async () => 'done');
    captureException('boom', { route: '/example' });
    expect(log).toEqual([
      'info:hello:{"request":"example","extra":1}',
      'span:example.op',
      'capture:boom:{"route":"/example"}',
    ]);
  });

  it('state machine allows only the documented transitions', () => {
    expect(canTransition('uninitialized', 'active')).toBe(true);
    expect(canTransition('active', 'shutting-down')).toBe(true);
    expect(canTransition('shutting-down', 'shutdown')).toBe(true);
    expect(canTransition('shutdown', 'active')).toBe(false);
    expect(canTransition('active', 'uninitialized')).toBe(false);

    const record = setActiveInstance(fakeGuard([]));
    transitionInstanceState(record, 'shutting-down');
    expect(getActiveInstance()).toBeUndefined();
    transitionInstanceState(record, 'shutdown');
    expect(() => transitionInstanceState(record, 'active')).toThrow(SpectroConfigError);
    expect(() => decideInit(buildConfigIdentity({ serviceName: 'example-service' }))).toThrow(
      /shut down/,
    );
  });

  it('duplicate init: identical returns existing, critical differs throws', () => {
    const identity = buildConfigIdentity({
      serviceName: 'example-service',
      endpoint: 'https://example.com/otel',
      sampling: { ratio: 0.5 },
      redactor: { redact: (_key: string, value: unknown) => value },
    });
    const record = setActiveInstance(fakeGuard([]), identity);

    const same = decideInit(
      buildConfigIdentity({
        serviceName: 'example-service',
        endpoint: 'https://example.com/otel',
        sampling: { ratio: 0.5 },
        // A different redactor object: function presence, not identity.
        redactor: { redact: (_key: string, value: unknown) => value },
      }),
    );
    expect(same.action).toBe('return-existing');
    if (same.action === 'return-existing') {
      expect(same.record).toBe(record);
      expect(same.differingOther).toEqual([]);
    }

    expect(() =>
      decideInit(
        buildConfigIdentity({
          serviceName: 'other-service',
          endpoint: 'https://example.com/otel',
        }),
      ),
    ).toThrow(/serviceName/);

    const otherDifference = decideInit(
      buildConfigIdentity({
        serviceName: 'example-service',
        endpoint: 'https://example.com/otel',
        sampling: { ratio: 0.25 },
      }),
    );
    expect(otherDifference.action).toBe('return-existing');
    if (otherDifference.action === 'return-existing') {
      expect(otherDifference.differingOther).toContain('sampling.ratio');
    }
  });

  it('config identity separates functions by presence, nested included', () => {
    const withAuth = buildConfigIdentity({
      serviceName: 'example-service',
      sveltekit: { relayPath: '/__spectro', relayAuth: async () => true },
    });
    const withoutAuth = buildConfigIdentity({
      serviceName: 'example-service',
      sveltekit: { relayPath: '/__spectro' },
    });
    const comparison = compareConfigIdentity(withAuth, withoutAuth);
    expect(comparison.identical).toBe(false);
    expect(comparison.differingOther).toContain('sveltekit.relayAuth');
    expect(comparison.differingCritical).toEqual([]);
  });
});

describe('core/lifecycle-review-fixes', () => {
  it('nested sveltekit.relayPath is critical: differing value throws', () => {
    setActiveInstance(
      fakeGuard([]),
      buildConfigIdentity({
        serviceName: 'example-service',
        sveltekit: { relayPath: '/__spectro' },
      }),
    );
    expect(() =>
      decideInit(
        buildConfigIdentity({
          serviceName: 'example-service',
          sveltekit: { relayPath: '/other-relay' },
        }),
      ),
    ).toThrow(/sveltekit\.relayPath/);
    const same = decideInit(
      buildConfigIdentity({
        serviceName: 'example-service',
        sveltekit: { relayPath: '/__spectro' },
      }),
    );
    expect(same.action).toBe('return-existing');
  });

  it('array items compare properly: RegExp by form, functions by presence', () => {
    const first = buildConfigIdentity({
      serviceName: 'example-service',
      propagateTraceHeaderCorsUrls: [/example\.com$/, 'https://example.com', () => true],
    });
    const same = buildConfigIdentity({
      serviceName: 'example-service',
      propagateTraceHeaderCorsUrls: [/example\.com$/, 'https://example.com', () => false],
    });
    expect(compareConfigIdentity(first, same).identical).toBe(true);

    const differentPattern = buildConfigIdentity({
      serviceName: 'example-service',
      propagateTraceHeaderCorsUrls: [/other\.example\.com$/, 'https://example.com', () => true],
    });
    const patternComparison = compareConfigIdentity(first, differentPattern);
    expect(patternComparison.identical).toBe(false);
    expect(patternComparison.differingOther).toContain('propagateTraceHeaderCorsUrls.0');

    const missingFunction = buildConfigIdentity({
      serviceName: 'example-service',
      propagateTraceHeaderCorsUrls: [/example\.com$/, 'https://example.com'],
    });
    const functionComparison = compareConfigIdentity(first, missingFunction);
    expect(functionComparison.identical).toBe(false);
    expect(functionComparison.differingOther).toContain('propagateTraceHeaderCorsUrls.2');
  });

  it('circular config is a SpectroConfigError, not a stack overflow', () => {
    const circular: Record<string, unknown> = { serviceName: 'example-service' };
    circular['self'] = circular;
    expect(() => buildConfigIdentity(circular)).toThrow(SpectroConfigError);
    expect(() => buildConfigIdentity(circular)).toThrow(/circular/);
    const list: unknown[] = [];
    list.push(list);
    expect(() => buildConfigIdentity({ serviceName: 'example-service', list })).toThrow(/circular/);
  });

  it('setActiveInstance refuses to overwrite an existing record', () => {
    const record = setActiveInstance(fakeGuard([]));
    expect(() => setActiveInstance(fakeGuard([]))).toThrow(SpectroConfigError);
    transitionInstanceState(record, 'shutdown');
    expect(() => setActiveInstance(fakeGuard([]))).toThrow(/already registered/);
  });

  it('a malformed registry value (version skew) is treated as uninitialized', () => {
    const registry = globalThis as Record<symbol, unknown>;
    registry[REGISTRY_KEY] = { state: 'active', guard: 'not-a-guard' };
    expect(getInstanceState()).toBe('uninitialized');
    expect(diagnostics().spansStarted).toBe(0);
    // Registration is not blocked by the malformed value.
    expect(() => setActiveInstance(fakeGuard([]))).not.toThrow();
    expect(getInstanceState()).toBe('active');
  });

  it('diagnostics stay readable and monotonic after shutdown', () => {
    const store = new DiagnosticsStore();
    store.increment('spansStarted', 7);
    store.increment('shutdownDropped', 2);
    const record = setActiveInstance(
      fakeGuard([]),
      buildConfigIdentity({ serviceName: 'example-service' }),
      { diagnostics: store },
    );
    expect(diagnostics().spansStarted).toBe(7);
    transitionInstanceState(record, 'shutting-down');
    expect(diagnostics().spansStarted).toBe(7);
    transitionInstanceState(record, 'shutdown');
    const after = diagnostics();
    expect(after.spansStarted).toBe(7);
    expect(after.shutdownDropped).toBe(2);
  });
});
