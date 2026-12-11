import { trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  captureException,
  diagnostics,
  init,
  logger,
  setEnabled,
  setUser,
  traced,
} from '../../src/browser/index.js';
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
  browser = installFakeBrowser({ pathname: '/home' });
});

afterEach(async () => {
  await resetSpectroForTests();
  browser.restore();
  vi.useRealTimers();
});

function appFetch(): typeof fetch {
  return browser.window['fetch'] as typeof fetch;
}

describe('browser review regressions', () => {
  it('correlation identity cannot be spoofed by user attributes', async () => {
    const guard = init({ serviceName: 'example-service' });
    setUser({ id: 'real-user' });
    logger.info('hello', { 'user.id': 'forged-user', 'session.id': 'forged-session' });
    await traced('example.operation', async () => 1, {
      attributes: { 'user.id': 'forged-user', 'session.id': 'forged-session' },
    });
    await guard.flush();
    const log = capturedLogs(browser).find(
      (record) => (record['body'] as Record<string, unknown>)['stringValue'] === 'hello',
    );
    expect(attributesOf(log as Record<string, unknown>)['user.id']).toBe('real-user');
    expect(attributesOf(log as Record<string, unknown>)['session.id']).not.toBe('forged-session');
    const span = capturedSpans(browser).find((entry) => entry['name'] === 'example.operation');
    expect(attributesOf(span as Record<string, unknown>)['user.id']).toBe('real-user');
    expect(attributesOf(span as Record<string, unknown>)['session.id']).not.toBe('forged-session');
  });

  it('forged force-keep/event attributes do not bypass session sampling', async () => {
    const guard = init({ serviceName: 'example-service', sampling: { ratio: 0 } });
    logger.error('forged error', {
      'event.name': 'spectro.browser.error',
      'spectro.error.force_keep': true,
    });
    await guard.flush();
    expect(capturedLogs(browser)).toHaveLength(0);
    expect(diagnostics().eventsEmitted).toBe(0);
    // The real error pipeline still force-keeps.
    captureException(new Error('real failure'));
    await guard.flush();
    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(1);
  });

  it('attribute keys carrying secrets are dropped, not forwarded', async () => {
    const guard = init({ serviceName: 'example-service' });
    logger.info('keys', {
      'person@example.com': 'x',
      'token=example-secret': 'y',
      nested: { 'other@example.com': 'z', safe: 'kept' },
      safe: 'kept',
    });
    await guard.flush();
    const wire = JSON.stringify(browser.exports);
    expect(wire).not.toContain('person@example.com');
    expect(wire).not.toContain('example-secret');
    expect(wire).not.toContain('other@example.com');
    expect(wire).toContain('kept');
  });

  it('no session ID is persisted before consent; grant creates it', async () => {
    init({ serviceName: 'example-service', enabled: false });
    expect(browser.storage.size).toBe(0);
    setEnabled(true);
    expect(browser.storage.get('spectro.session.id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('span started before consent is not exported after grant', async () => {
    const guard = init({ serviceName: 'example-service', enabled: false });
    const tracer = trace.getTracer('example');
    const span = tracer.startSpan('pre-consent-span');
    setEnabled(true);
    span.setStatus({ code: 2, message: 'pre-consent failure' });
    span.end();
    await settle();
    await guard.flush();
    expect(capturedSpans(browser).map((entry) => entry['name'])).not.toContain('pre-consent-span');
    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(0);
    expect(diagnostics().consentDropped).toBeGreaterThanOrEqual(1);
  });

  it('allowlist string entries match origin and path boundary, never raw prefix', async () => {
    init({
      serviceName: 'example-service',
      propagateTraceHeaderCorsUrls: ['https://api.example.org/v1'],
    });
    await appFetch()('https://api.example.org.evil.example/v1/data');
    await appFetch()('https://api.example.org@evil.example/v1/data');
    await appFetch()('https://api.example.org/v1evil/data');
    await appFetch()('https://api.example.org/v1/data');
    const seen = browser.appFetches.map((entry) =>
      new Headers(entry.init?.headers).get('traceparent'),
    );
    expect(seen[0]).toBeNull();
    expect(seen[1]).toBeNull();
    expect(seen[2]).toBeNull();
    expect(seen[3]).toMatch(/-01$/);
  });

  it('pagehide after visibility-hidden flushes records queued in between', async () => {
    const guard = init({ serviceName: 'example-service' });
    logger.info('before hide');
    browser.document['visibilityState'] = 'hidden';
    browser.document.dispatch('visibilitychange');
    await settle();
    logger.info('between hide and pagehide');
    browser.window.dispatch('pagehide');
    await settle();
    const bodies = capturedLogs(browser).map(
      (record) => (record['body'] as Record<string, unknown>)['stringValue'],
    );
    expect(bodies).toContain('before hide');
    expect(bodies).toContain('between hide and pagehide');
    await guard.shutdown();
  });

  it('re-grant after application wraps over spectro fetch still instruments once', async () => {
    const guard = init({ serviceName: 'example-service' });
    setEnabled(false);
    const platformFetch = browser.window['fetch'] as typeof fetch;
    let appWrapperCalls = 0;
    browser.window['fetch'] = (async (input: RequestInfo | URL, init?: RequestInit) => {
      appWrapperCalls += 1;
      return platformFetch(input, init);
    }) as typeof fetch;
    setEnabled(true);
    await appFetch()('/api/after-regrant');
    await settle();
    await guard.flush();
    expect(appWrapperCalls).toBe(1);
    const spans = capturedSpans(browser).filter((span) => span['name'] === 'HTTP GET');
    expect(spans).toHaveLength(1);
  });

  it('iframe init collects nothing, manual API included', async () => {
    await resetSpectroForTests();
    browser.restore();
    browser = installFakeBrowser({ framed: true });
    const guard = init({ serviceName: 'example-service' });
    expect(guard.enabled).toBe(false);
    logger.info('framed log');
    captureException(new Error('framed failure'));
    await guard.flush();
    expect(browser.exports).toHaveLength(0);
    expect(browser.storage.size).toBe(0);
  });
});

describe('browser consent function evaluation', () => {
  it('duplicate init does not re-evaluate the enabled function', async () => {
    let calls = 0;
    const enabled = () => {
      calls += 1;
      return true;
    };
    init({ serviceName: 'example-service', enabled });
    init({ serviceName: 'example-service', enabled });
    expect(calls).toBe(1);
    expect(diagnostics().initIgnored).toBe(1);
  });
});
