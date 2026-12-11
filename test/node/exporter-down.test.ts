import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { init } from '../../src/node/index.js';
import {
  type ConsoleCapture,
  captureConsole,
  type FakeUpstream,
  isolateEnv,
  resetInstance,
  restoreEnv,
  startFakeUpstream,
} from './helpers.js';

describe('node/exporter-down', () => {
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

  it('case 9: exporter rejecting — app still succeeds, failures counted and sanitized', async () => {
    upstream = await startFakeUpstream((_request, response) => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end('{"error":"secret-upstream-body"}');
    });
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    const result = await guard.traced('example.request', async () => 'ok');
    expect(result).toBe('ok');
    guard.logger.info('example log');
    await guard.flush();

    const diagnostics = guard.diagnostics();
    expect(diagnostics.exportAttempts).toBeGreaterThanOrEqual(2);
    expect(diagnostics.exportFailures).toBeGreaterThanOrEqual(2);
    expect(diagnostics.exportDropped).toBeGreaterThanOrEqual(2);
    expect(diagnostics.lastExportError).toBeDefined();
    expect(diagnostics.lastExportError).not.toContain('secret-upstream-body');
    expect(diagnostics.lastExportError).not.toContain(upstream.url);
    expect(diagnostics.lastExportError).toMatch(/^[A-Za-z][A-Za-z0-9_.]*( HTTP [0-9]{3})?$/);
  });

  it('case 9: hanging exporter — shutdown resolves within bound, drops counted', async () => {
    upstream = await startFakeUpstream(() => {
      // Never respond: the exporter hangs until its own timeout.
    });
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    await guard.traced('example.hanging', async () => undefined);
    guard.logger.info('hanging log');

    const started = Date.now();
    await guard.shutdown(400);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(3000);
    expect(guard.diagnostics().shutdownDropped).toBeGreaterThanOrEqual(1);
  });

  it('flush with a hanging exporter resolves within its timeout', async () => {
    upstream = await startFakeUpstream(() => {
      // Never respond.
    });
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    await guard.traced('example.flush-hang', async () => undefined);
    const started = Date.now();
    await guard.flush(300);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('queue-full drops newest and counts exactly', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    // 2100 log records into a 2048 queue; batch-full flushes drain
    // asynchronously, so emit synchronously to fill the queue.
    for (let index = 0; index < 2100; index += 1) {
      guard.logger.info(`bulk ${index}`);
    }
    const diagnostics = guard.diagnostics();
    expect(diagnostics.logRecordsDroppedQueueFull).toBe(2100 - 2048);
    expect(diagnostics.logRecordsEmitted).toBe(2048);
    await guard.flush();
    expect(upstream.logs().length).toBe(2048);
  });
});
