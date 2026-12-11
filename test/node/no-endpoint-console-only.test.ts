import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { init, logger, traced } from '../../src/node/index.js';
import {
  type ConsoleCapture,
  captureConsole,
  type FakeUpstream,
  isolateEnv,
  resetInstance,
  restoreEnv,
  startFakeUpstream,
} from './helpers.js';

describe('node/no-endpoint-console-only', () => {
  let consoleCapture: ConsoleCapture;
  let upstream: FakeUpstream | undefined;

  beforeEach(() => {
    isolateEnv();
    consoleCapture = captureConsole();
  });

  afterEach(async () => {
    await resetInstance();
    consoleCapture.restore();
    restoreEnv();
    await upstream?.close();
    upstream = undefined;
  });

  it('case 1: zero network, exact console-only line, telemetry still behaves', async () => {
    upstream = await startFakeUpstream();
    const guard = init({ serviceName: 'Example service', shutdownSignals: false });

    const lines = [...consoleCapture.stdout, ...consoleCapture.stderr]
      .join('')
      .split('\n')
      .filter((line) => line.length > 0);
    expect(lines).toEqual([
      'spectro: no OTLP endpoint configured — telemetry is console-only and is NOT being exported (service: Example service)',
    ]);

    const result = await traced('example.operation', async () => 42);
    expect(result).toBe(42);
    logger.info('hello from example', { 'example.key': 'value' });
    await guard.flush();

    // Zero network: the upstream saw nothing, and spectro never
    // defaulted to localhost or anywhere else.
    expect(upstream.requests).toEqual([]);
    const diagnostics = guard.diagnostics();
    expect(diagnostics.spansStarted).toBe(1);
    expect(diagnostics.logRecordsEmitted).toBe(1);
    expect(diagnostics.exportAttempts).toBe(0);
    expect(diagnostics.exportFailures).toBe(0);

    // Console log line is JSON with the documented fields.
    const logLine = consoleCapture.stdout.find((line) => line.includes('hello from example'));
    expect(logLine).toBeDefined();
    const parsed = JSON.parse(logLine ?? '{}') as Record<string, unknown>;
    expect(parsed['level']).toBe('info');
    expect(parsed['message']).toBe('hello from example');
    expect(parsed['service.name']).toBe('Example service');
    expect(parsed['example.key']).toBe('value');
    expect(typeof parsed['timestamp']).toBe('string');
  });

  it('console logs go to stdout at info and stderr at warn and above', async () => {
    const guard = init({ serviceName: 'example-service', shutdownSignals: false });
    guard.logger.info('info line');
    guard.logger.warn('warn line');
    guard.logger.error('error line');
    expect(consoleCapture.stdout.join('')).toContain('info line');
    expect(consoleCapture.stdout.join('')).not.toContain('warn line');
    expect(consoleCapture.stderr.join('')).toContain('warn line');
    expect(consoleCapture.stderr.join('')).toContain('error line');
    await guard.flush();
  });

  it('logLevel filters before queueing and filtered records are not drops', async () => {
    const guard = init({
      serviceName: 'example-service',
      shutdownSignals: false,
      logLevel: 'warn',
    });
    guard.logger.info('filtered info');
    guard.logger.warn('kept warn');
    await guard.flush();
    expect(consoleCapture.stdout.join('')).not.toContain('filtered info');
    const diagnostics = guard.diagnostics();
    expect(diagnostics.logRecordsEmitted).toBe(1);
    expect(diagnostics.consentDropped).toBe(0);
    expect(diagnostics.logRecordsDroppedQueueFull).toBe(0);
  });

  it('child logger merges attributes and trace correlation is present in a span', async () => {
    const guard = init({ serviceName: 'example-service', shutdownSignals: false });
    const child = guard.logger.child({ 'example.component': 'worker' });
    await guard.traced('example.parent', async () => {
      child.info('inside span', { 'example.step': 1 });
    });
    await guard.flush();
    const line = consoleCapture.stdout.find((entry) => entry.includes('inside span'));
    const parsed = JSON.parse(line ?? '{}') as Record<string, unknown>;
    expect(parsed['example.component']).toBe('worker');
    expect(parsed['example.step']).toBe(1);
    expect(parsed['trace_id']).toMatch(/^[0-9a-f]{32}$/);
    expect(parsed['span_id']).toMatch(/^[0-9a-f]{16}$/);
  });
});
