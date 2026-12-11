import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

describe('browser/consent-toggle-purge (case 3)', () => {
  it('consent off: zero network, instrumentations not installed, drops counted', async () => {
    const originalFetch = browser.window['fetch'];
    const guard = init({ serviceName: 'example-service', enabled: false });
    expect(guard.enabled).toBe(false);
    // No fetch wrapper, no listeners.
    expect(browser.window['fetch']).toBe(originalFetch);
    expect(browser.window.listenerCount('error')).toBe(0);
    expect(browser.document.listenerCount('click')).toBe(0);

    logger.info('pre-consent log');
    await traced('example.operation', async () => 42);
    captureException(new Error('pre-consent failure'));
    setUser({ id: 'user-123' });
    browser.window.dispatch('error', { error: new Error('unhandled') });
    await guard.flush();
    await settle();

    expect(browser.exports).toHaveLength(0);
    expect(browser.beacons).toHaveLength(0);
    expect(diagnostics().consentDropped).toBeGreaterThanOrEqual(4);
    expect(diagnostics().errorsCaptured).toBe(1);
  });

  it('grant installs, no backfill, setUser while disabled is not resurrected', async () => {
    const guard = init({ serviceName: 'example-service', enabled: () => false });
    setUser({ id: 'user-123' });
    logger.info('before grant');

    setEnabled(true);
    expect(guard.enabled).toBe(true);
    expect(browser.window['fetch']).not.toBeUndefined();
    logger.info('after grant');
    await guard.flush();

    const logs = capturedLogs(browser);
    const bodies = logs.map((record) => (record['body'] as Record<string, unknown>)['stringValue']);
    expect(bodies).toContain('after grant');
    expect(bodies).not.toContain('before grant');
    // No initial navigation backfill, no resurrected user.
    expect(eventsNamed(browser, 'spectro.browser.navigation')).toHaveLength(0);
    for (const record of logs) {
      expect(attributesOf(record)['user.id']).toBeUndefined();
    }
    // After grant, setUser works.
    setUser({ id: 'user-456' });
    logger.info('with user');
    await guard.flush();
    const withUser = capturedLogs(browser).filter(
      (record) => (record['body'] as Record<string, unknown>)['stringValue'] === 'with user',
    );
    expect(withUser).toHaveLength(1);
    expect(attributesOf(withUser[0] as Record<string, unknown>)['user.id']).toBe('user-456');
  });

  it('revoke purges queues, clears user, removes listeners and fetch wrapper', async () => {
    const originalFetch = browser.window['fetch'];
    const guard = init({ serviceName: 'example-service' });
    setUser({ id: 'user-123' });
    logger.info('queued before revoke');
    captureException(new Error('queued error'));
    expect(browser.window['fetch']).not.toBe(originalFetch);

    setEnabled(false);
    expect(guard.enabled).toBe(false);
    expect(browser.window['fetch']).toBe(originalFetch);
    expect(browser.window.listenerCount('error')).toBe(0);
    expect(browser.document.listenerCount('click')).toBe(0);
    expect(diagnostics().consentDropped).toBeGreaterThanOrEqual(2);

    await guard.flush();
    await settle();
    // Purged records never leave, including on a later re-grant.
    setEnabled(true);
    logger.info('after re-grant');
    await guard.flush();
    const bodies = capturedLogs(browser).map(
      (record) => (record['body'] as Record<string, unknown>)['stringValue'],
    );
    expect(bodies).not.toContain('queued before revoke');
    expect(bodies).toContain('after re-grant');
    const after = capturedLogs(browser).filter(
      (record) => (record['body'] as Record<string, unknown>)['stringValue'] === 'after re-grant',
    );
    expect(attributesOf(after[0] as Record<string, unknown>)['user.id']).toBeUndefined();
  });

  it('error force-keep never overrides consent, even in a sampled-out session', async () => {
    const guard = init({
      serviceName: 'example-service',
      sampling: { ratio: 0 },
      enabled: false,
    });
    captureException(new Error('must not leave'));
    setEnabled(true);
    // Sampled-out session: the error is force-kept after grant.
    captureException(new Error('force kept failure'));
    logger.info('sampled out log');
    await guard.flush();

    const errors = eventsNamed(browser, 'spectro.browser.error');
    expect(errors).toHaveLength(1);
    expect(attributesOf(errors[0] as Record<string, unknown>)['exception.message']).toBe(
      'force kept failure',
    );
    const bodies = capturedLogs(browser).map(
      (record) => (record['body'] as Record<string, unknown>)['stringValue'],
    );
    expect(bodies).not.toContain('sampled out log');
    expect(diagnostics().logRecordsSampledOut).toBeGreaterThanOrEqual(1);
    expect(diagnostics().exportDropped).toBe(0);
  });

  it('duplicate init is idempotent and never double-wraps fetch (browser/lifecycle-hmr)', async () => {
    const guard = init({ serviceName: 'example-service' });
    const wrapped = browser.window['fetch'];
    const again = init({ serviceName: 'example-service' });
    expect(again).toBe(guard);
    expect(browser.window['fetch']).toBe(wrapped);
    expect(diagnostics().initIgnored).toBe(1);
    expect(() => init({ serviceName: 'other-service' })).toThrow(/serviceName/);
    await guard.shutdown();
    expect(() => init({ serviceName: 'example-service' })).toThrow(/shut down/);
  });

  it('invalid config throws naming the field; both endpoint and relayPath throws', () => {
    expect(() => init({ serviceName: '' })).toThrow(/serviceName/);
    expect(() =>
      init({ serviceName: 'example-service', endpoint: 'https://example.com', relayPath: '/x' }),
    ).toThrow(/mutually exclusive/);
    expect(() => init({ serviceName: 'example-service', endpoint: 'http://example.com' })).toThrow(
      /https/,
    );
    expect(() => init({ serviceName: 'example-service', sampling: { ratio: 2 } })).toThrow(
      /sampling\.ratio/,
    );
  });
});
