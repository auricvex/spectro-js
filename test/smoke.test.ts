import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { getInstanceState } from '../src/core/lifecycle.js';
import * as root from '../src/index.js';
import { logger, SpectroConfigError, traced } from '../src/index.js';
import { diagnostics as nodeDiagnostics, init as nodeInit } from '../src/node/index.js';
import { resetSpectroForTests } from '../src/testing/index.js';

describe('root entry', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(root).sort()).toEqual(['SpectroConfigError', 'logger', 'traced']);
  });

  it('is pure: no Node/DOM references and no instance on import', () => {
    // The root entry and everything it transitively imports must stay
    // runtime-agnostic and side-effect free.
    for (const file of [
      '../src/index.ts',
      '../src/types.ts',
      '../src/core/dispatch.ts',
      '../src/core/lifecycle.ts',
      '../src/core/diagnostics.ts',
    ]) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/from 'node:|\bwindow\b|\bdocument\b|\bprocess\./);
    }
    expect(getInstanceState()).toBe('uninitialized');
  });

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
