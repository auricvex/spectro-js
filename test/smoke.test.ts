import { describe, expect, it } from 'vitest';

import { logger, SpectroConfigError, traced } from '../src/index.js';
import { diagnostics as nodeDiagnostics, init as nodeInit } from '../src/node/index.js';
import { resetSpectroForTests } from '../src/testing/index.js';

describe('root entry', () => {
  it('imports without side effects and helpers are safe no-ops before init', async () => {
    expect(() => logger.info('hello', { 'example.key': 'value' })).not.toThrow();
    expect(() => logger.child({ request: 'example' }).warn('careful')).not.toThrow();

    const result = await traced('example.operation', async () => 42);
    expect(result).toBe(42);
  });

  it('traced rethrows the original error unchanged', async () => {
    const failure = new Error('example failure');
    await expect(
      traced('example.failing', () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });

  it('SpectroConfigError is a named Error subclass', () => {
    const error = new SpectroConfigError('serviceName is required');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('SpectroConfigError');
    expect(error.message).toContain('serviceName');
  });
});

describe('node entry (Phase 1 in progress)', () => {
  it('diagnostics before init are all zero, never absent', () => {
    const snapshot = nodeDiagnostics();
    expect(snapshot.spansStarted).toBe(0);
    expect(snapshot.exportFailures).toBe(0);
    expect(snapshot.relayRequests).toBe(0);
    expect(snapshot.lastExportError).toBeUndefined();
  });

  it('init throws a clear not-yet-implemented error instead of faking collection', () => {
    expect(() => nodeInit({ serviceName: 'example-service' })).toThrow(
      /not yet implemented.*Phase 1/,
    );
  });
});

describe('testing entry', () => {
  it('reset is safe when nothing is initialized', async () => {
    await expect(resetSpectroForTests()).resolves.toBeUndefined();
  });
});
