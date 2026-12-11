import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { captureException, diagnostics, init, logger, traced } from '../../src/browser/index.js';
import { resetSpectroForTests } from '../../src/testing/index.js';
import {
  attributesOf,
  capturedLogs,
  capturedSpans,
  eventsNamed,
  type FakeBrowser,
  installFakeBrowser,
  settle,
} from './helpers.js';

let browser: FakeBrowser;

beforeEach(() => {
  browser = installFakeBrowser();
});

afterEach(async () => {
  await resetSpectroForTests();
  browser.restore();
});

describe('browser public API', () => {
  it('traced rethrows the original error and force-keeps one error event', async () => {
    const guard = init({ serviceName: 'example-service', sampling: { ratio: 0 } });
    const failure = new Error('operation failed');
    await expect(
      traced('example.operation', async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await guard.flush();
    // Sampled-out span is not exported; the error event is.
    expect(capturedSpans(browser)).toHaveLength(0);
    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(1);
    expect(diagnostics().spansSampledOut).toBe(1);
  });

  it('escape-hatch telemetry is redacted and sampled like spectro telemetry', async () => {
    const guard = init({ serviceName: 'example-service' });
    const span = guard.otel.tracer('example').startSpan('escape.operation', {
      attributes: { apiKey: 'example-secret', 'session.id': 'keep-me' },
    });
    span.end();
    guard.otel.logger('example').emit({
      severityNumber: 9,
      body: 'escape log user@example.com',
      attributes: { authorization: 'Bearer example-token' },
    });
    await guard.flush();
    const spans = capturedSpans(browser).filter((entry) => entry['name'] === 'escape.operation');
    expect(spans).toHaveLength(1);
    expect(attributesOf(spans[0] as Record<string, unknown>)['apiKey']).toBe('[REDACTED]');
    expect(JSON.stringify(browser.exports)).not.toContain('example-secret');
    expect(JSON.stringify(browser.exports)).not.toContain('example-token');
    expect(JSON.stringify(browser.exports)).not.toContain('user@example.com');
  });

  it('log level filtering happens before queueing and is not a drop', async () => {
    const guard = init({ serviceName: 'example-service', logLevel: 'warn' });
    logger.info('filtered info');
    logger.warn('kept warn');
    // captureException beats logLevel.
    captureException(new Error('kept error'));
    await guard.flush();
    const bodies = capturedLogs(browser).map(
      (record) => (record['body'] as Record<string, unknown>)['stringValue'],
    );
    expect(bodies).not.toContain('filtered info');
    expect(bodies).toContain('kept warn');
    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(1);
  });

  it('direct-endpoint mode posts plain OTLP to endpoint/v1/logs', async () => {
    const guard = init({
      serviceName: 'example-service',
      endpoint: 'https://collector.example.com/otel',
    });
    logger.info('direct log');
    await guard.flush();
    const logExport = browser.exports.find((entry) => entry.url.includes('/v1/logs'));
    expect(logExport?.url).toBe('https://collector.example.com/otel/v1/logs');
    expect(logExport?.headers['x-spectro-client']).toBeUndefined();
    expect(logExport?.headers['content-type']).toBe('application/json');
  });

  it('console capture is off by default and opt-in captures warn/error redacted', async () => {
    const guard = init({ serviceName: 'example-service' });
    console.warn('not captured user@example.com');
    await guard.flush();
    expect(JSON.stringify(browser.exports)).not.toContain('not captured');
    await resetSpectroForTests();

    const guard2 = init({ serviceName: 'example-service', consoleCapture: true });
    console.error('captured failure token=example-secret');
    await guard2.flush();
    const bodies = capturedLogs(browser).map(
      (record) => (record['body'] as Record<string, unknown>)['stringValue'],
    );
    expect(bodies.some((body) => String(body).includes('captured failure'))).toBe(true);
    expect(JSON.stringify(browser.exports)).not.toContain('example-secret');
  });

  it('shutdown flushes, removes listeners, and restores fetch/history', async () => {
    const originalFetch = browser.window['fetch'];
    const history = browser.window['history'] as History;
    const originalPush = history.pushState;
    const guard = init({ serviceName: 'example-service' });
    logger.info('before shutdown');
    await guard.shutdown();
    expect(browser.window['fetch']).toBe(originalFetch);
    expect(history.pushState).toBe(originalPush);
    expect(browser.window.listenerCount('error')).toBe(0);
    const bodies = capturedLogs(browser).map(
      (record) => (record['body'] as Record<string, unknown>)['stringValue'],
    );
    expect(bodies).toContain('before shutdown');
    // Helpers after shutdown are safe no-ops.
    logger.info('after shutdown');
    await settle();
    expect(
      capturedLogs(browser).some(
        (record) => (record['body'] as Record<string, unknown>)['stringValue'] === 'after shutdown',
      ),
    ).toBe(false);
  });

  it('iframe init installs no auto-instrumentation', async () => {
    await resetSpectroForTests();
    browser.restore();
    browser = installFakeBrowser({ framed: true });
    const originalFetch = browser.window['fetch'];
    const guard = init({ serviceName: 'example-service' });
    await guard.flush();
    expect(browser.window['fetch']).toBe(originalFetch);
    expect(eventsNamed(browser, 'spectro.browser.navigation')).toHaveLength(0);
  });
});
