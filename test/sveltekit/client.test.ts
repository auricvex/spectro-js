import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { logger as universalLogger, traced as universalTraced } from '../../src/index.js';
import {
  diagnostics,
  handleError,
  init,
  logger,
  setEnabled,
  setUser,
  traced,
} from '../../src/sveltekit/client.js';
import { resetSpectroForTests } from '../../src/testing/index.js';
import {
  attributesOf,
  capturedLogs,
  capturedSpans,
  eventsNamed,
  type FakeBrowser,
  installFakeBrowser,
  settle,
} from '../browser/helpers.js';

let browser: FakeBrowser;

beforeEach(() => {
  browser = installFakeBrowser({ pathname: '/home' });
});

afterEach(async () => {
  await resetSpectroForTests();
  browser.restore();
});

async function freshBrowser(): Promise<void> {
  await resetSpectroForTests();
  browser.restore();
  browser = installFakeBrowser({ pathname: '/home' });
}

function metaPresent(): boolean {
  const querySelector = browser.document['querySelector'] as (selector: string) => unknown;
  return querySelector('meta[name="spectro-traceparent"]') !== null;
}

function logBodies(): unknown[] {
  return capturedLogs(browser).map(
    (record) => (record['body'] as Record<string, unknown>)['stringValue'],
  );
}

describe('sveltekit/client init (spec 10.2, 10.5)', () => {
  it('defaults to the same-origin relay and emits the initial navigation', async () => {
    const guard = init({ serviceName: 'example-service' });
    logger.info('client log');
    await guard.flush();

    const logExport = browser.exports.find((entry) => entry.url.includes('/v1/logs'));
    expect(logExport?.url).toBe('https://example.com/__spectro/v1/logs');
    expect(logExport?.headers['x-spectro-client']).toBe('1');
    const navigations = eventsNamed(browser, 'spectro.browser.navigation');
    expect(navigations).toHaveLength(1);
    expect(attributesOf(navigations[0] as Record<string, unknown>)['url.path']).toBe('/home');
  });

  it('passes relayPath and config validation through unchanged', async () => {
    const guard = init({ serviceName: 'example-service', relayPath: '/base/__spectro' });
    logger.info('based log');
    await guard.flush();
    expect(browser.exports.some((entry) => entry.url.includes('/base/__spectro/v1/logs'))).toBe(
      true,
    );

    await freshBrowser();
    expect(() =>
      init({
        serviceName: 'example-service',
        relayPath: '/__spectro',
        endpoint: 'https://collector.example.com',
      }),
    ).toThrow(/mutually exclusive/);
  });

  it('consent function is evaluated once; duplicate init returns the same guard', async () => {
    let evaluations = 0;
    const config = {
      serviceName: 'example-service',
      enabled: () => {
        evaluations += 1;
        return false;
      },
    };
    const guard = init(config);
    expect(guard.enabled).toBe(false);
    expect(init(config)).toBe(guard);
    expect(evaluations).toBe(1);
    expect(diagnostics().initIgnored).toBe(1);

    setEnabled(true);
    expect(guard.enabled).toBe(true);
    expect(evaluations).toBe(1);
  });

  it('installs error handlers synchronously so first-load errors are captured', async () => {
    const guard = init({ serviceName: 'example-service' });
    // No await between init and these assertions: hooks.client
    // module evaluation must have handlers in place pre-hydration.
    expect(browser.window.listenerCount('error')).toBe(1);
    expect(browser.window.listenerCount('unhandledrejection')).toBe(1);
    browser.window.dispatch('error', { error: new Error('first load exploded') });
    browser.window.dispatch('unhandledrejection', { reason: new Error('first rejection') });
    await guard.flush();
    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(2);
  });

  it('sampled traceparent meta links the initial navigation and is removed', async () => {
    browser.setMetaTraceparent('00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01');
    const guard = init({ serviceName: 'example-service' });
    expect(metaPresent()).toBe(false);
    await guard.flush();

    const navigations = eventsNamed(browser, 'spectro.browser.navigation');
    expect(navigations).toHaveLength(1);
    const attributes = attributesOf(navigations[0] as Record<string, unknown>);
    expect(attributes['spectro.linked_trace_id']).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(attributes['spectro.linked_span_id']).toBe('bbbbbbbbbbbbbbbb');
    // Link, not parent: the event carries no trace ID of its own
    // borrowed from the server span.
    expect(navigations[0]?.['traceId']).not.toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  });

  it('unsampled, malformed, and absent meta produce no link; meta is removed', async () => {
    for (const value of [
      '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-00',
      'not-a-traceparent',
      '00-00000000000000000000000000000000-bbbbbbbbbbbbbbbb-01',
      'ff-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
    ]) {
      browser.setMetaTraceparent(value);
      const guard = init({ serviceName: 'example-service' });
      expect(metaPresent()).toBe(false);
      await guard.flush();
      const navigations = eventsNamed(browser, 'spectro.browser.navigation');
      expect(navigations).toHaveLength(1);
      expect(
        attributesOf(navigations[0] as Record<string, unknown>)['spectro.linked_trace_id'],
      ).toBeUndefined();
      await freshBrowser();
    }

    const guard = init({ serviceName: 'example-service' });
    await guard.flush();
    const navigations = eventsNamed(browser, 'spectro.browser.navigation');
    expect(
      attributesOf(navigations[0] as Record<string, unknown>)['spectro.linked_trace_id'],
    ).toBeUndefined();
  });

  it('consent off: meta removed, link not retained, nothing backfilled on grant', async () => {
    browser.setMetaTraceparent('00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01');
    const guard = init({ serviceName: 'example-service', enabled: false });
    expect(metaPresent()).toBe(false);
    await guard.flush();
    await settle();
    expect(browser.exports).toHaveLength(0);

    setEnabled(true);
    logger.info('after grant');
    await guard.flush();
    expect(eventsNamed(browser, 'spectro.browser.navigation')).toHaveLength(0);
    expect(JSON.stringify(browser.exports)).not.toContain('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  });
});

describe('sveltekit/client handleError (spec 10.4)', () => {
  it('Kit 3 shape: captures, returns generic message with session correlation ID', async () => {
    const guard = init({ serviceName: 'example-service' });
    const result = handleError({
      kind: 'unknown',
      error: new Error('database connection failed for internal-host'),
      event: { route: { id: '/users/[id]' } },
    });
    expect(result.message).toBe('Internal Error');
    expect(JSON.stringify(result)).not.toContain('internal-host');
    expect(result.errorId).toBe(browser.storage.get('spectro.session.id'));

    await guard.flush();
    const errors = eventsNamed(browser, 'spectro.browser.error');
    expect(errors).toHaveLength(1);
    const attributes = attributesOf(errors[0] as Record<string, unknown>);
    expect(attributes['spectro.error_id']).toBe(result.errorId);
    expect(attributes['spectro.sveltekit.kind']).toBe('unknown');
    expect(attributes['http.route']).toBe('/users/[id]');
  });

  it('Kit 2 shape: status and message destructured, 5xx captured as error', async () => {
    const guard = init({ serviceName: 'example-service' });
    const result = handleError({
      error: new Error('upstream exploded'),
      event: { route: { id: '/checkout' } },
      status: 500,
      message: 'Internal Error',
    });
    expect(result.message).toBe('Internal Error');
    await guard.flush();
    const errors = eventsNamed(browser, 'spectro.browser.error');
    expect(errors).toHaveLength(1);
    const attributes = attributesOf(errors[0] as Record<string, unknown>);
    expect(attributes['http.response.status_code']).toBe(500);
    expect(attributes['http.route']).toBe('/checkout');
  });

  it('dedupes against the global handlers: one throw, one event', async () => {
    const guard = init({ serviceName: 'example-service' });
    const failure = new Error('render exploded');
    browser.window.dispatch('error', { error: failure });
    handleError({ kind: 'unknown', error: failure, event: { route: { id: '/' } } });
    await guard.flush();
    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(1);
    expect(diagnostics().errorsCaptured).toBe(2);
    expect(diagnostics().errorsDeduped).toBe(1);
  });

  it('expected 4xx (Kit 2 status) is warn-level without stack noise', async () => {
    const guard = init({ serviceName: 'example-service' });
    const result = handleError({
      error: new Error('Not found'),
      event: { route: { id: '/users/[id]' } },
      status: 404,
      message: 'Not found',
    });
    expect(result).toEqual({ message: 'Internal Error', errorId: expect.any(String) });
    await guard.flush();

    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(0);
    const warnings = capturedLogs(browser).filter(
      (record) =>
        (record['body'] as Record<string, unknown>)['stringValue'] === 'sveltekit.expected_error',
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.['severityText']).toBe('WARN');
    const attributes = attributesOf(warnings[0] as Record<string, unknown>);
    expect(attributes['http.response.status_code']).toBe(404);
    expect(attributes['http.route']).toBe('/users/[id]');
    expect(attributes['exception.stacktrace']).toBeUndefined();
  });

  it('expected 4xx (Kit 3 status on the error) is warn-level', async () => {
    const guard = init({ serviceName: 'example-service' });
    handleError({
      kind: 'framework',
      error: { status: 422, message: 'Invalid input' },
      event: { route: { id: '/form' } },
    });
    await guard.flush();
    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(0);
    const warnings = capturedLogs(browser).filter(
      (record) =>
        (record['body'] as Record<string, unknown>)['stringValue'] === 'sveltekit.expected_error',
    );
    expect(warnings).toHaveLength(1);
    expect(attributesOf(warnings[0] as Record<string, unknown>)['http.response.status_code']).toBe(
      422,
    );
  });

  it('consent off: no capture, generic shape with a generated ID', async () => {
    const guard = init({ serviceName: 'example-service', enabled: false });
    const result = handleError({ kind: 'unknown', error: new Error('hidden failure') });
    expect(result.message).toBe('Internal Error');
    expect(result.errorId).toMatch(/^[0-9a-f-]{36}$/);
    // No session exists while consent is off, and none is exposed.
    expect(browser.storage.get('spectro.session.id')).toBeUndefined();
    await guard.flush();
    await settle();
    expect(browser.exports).toHaveLength(0);
    expect(diagnostics().consentDropped).toBeGreaterThanOrEqual(1);
  });

  it('before init and with garbage input: generic shape, never throws', () => {
    const before = handleError({ error: new Error('too early') });
    expect(before.message).toBe('Internal Error');
    expect(before.errorId).toMatch(/^[0-9a-f-]{36}$/);
    const garbage = handleError(null as unknown as { error: unknown });
    expect(garbage.message).toBe('Internal Error');
    expect(garbage.errorId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('errorId is the active trace ID when a span is active', async () => {
    const guard = init({ serviceName: 'example-service' });
    let errorId = '';
    await traced('example.operation', () => {
      errorId = handleError({ kind: 'unknown', error: new Error('inside span') }).errorId;
    });
    await guard.flush();
    const spans = capturedSpans(browser).filter((span) => span['name'] === 'example.operation');
    expect(spans).toHaveLength(1);
    expect(errorId).toBe(spans[0]?.['traceId']);
  });
});

describe('sveltekit/universal-traced (client half, case 8)', () => {
  it('root-entry traced() and logger produce a span and log via client init', async () => {
    const guard = init({ serviceName: 'example-service' });
    const value = await universalTraced('universal.load', async () => 42);
    expect(value).toBe(42);
    universalLogger.info('universal log');
    const failure = new Error('universal failure');
    await expect(
      universalTraced('universal.load', async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await guard.flush();

    const spans = capturedSpans(browser).filter((span) => span['name'] === 'universal.load');
    expect(spans).toHaveLength(2);
    expect(logBodies()).toContain('universal log');
  });
});

describe('sveltekit/client re-exports', () => {
  it('setUser and setEnabled work through the client entry', async () => {
    const guard = init({ serviceName: 'example-service' });
    setUser({ id: 'user-123' });
    logger.info('with user');
    await guard.flush();

    setEnabled(false);
    logger.info('while off');
    setUser({ id: 'user-999' });
    setEnabled(true);
    logger.info('back on');
    await guard.flush();

    const logs = capturedLogs(browser);
    const byBody = (body: string) =>
      logs.find((record) => (record['body'] as Record<string, unknown>)['stringValue'] === body);
    expect(attributesOf(byBody('with user') as Record<string, unknown>)['user.id']).toBe(
      'user-123',
    );
    expect(byBody('while off')).toBeUndefined();
    // Revoke cleared the user; the ID set while off was dropped,
    // not retained, so it does not resurrect on grant.
    expect(attributesOf(byBody('back on') as Record<string, unknown>)['user.id']).toBeUndefined();
  });
});

describe('sveltekit/client expected-error kinds and duplicate metas', () => {
  it('app/framework/validation kinds warn unless known status is 5xx', async () => {
    const guard = init({ serviceName: 'example-service' });
    handleError({
      kind: 'app',
      error: { message: 'Not found' },
      event: { route: { id: '/missing' } },
    });
    handleError({ kind: 'app', error: { status: 404, message: 'Not found' } });
    handleError({ kind: 'validation', error: { status: 400, message: 'Bad Request' } });
    handleError({ kind: 'framework', error: { status: 503, message: 'Unavailable' } });
    handleError({ kind: 'app', error: { status: 500, message: 'Boom' } });
    await guard.flush();
    const warnings = capturedLogs(browser).filter(
      (record) =>
        (record['body'] as Record<string, unknown>)['stringValue'] === 'sveltekit.expected_error',
    );
    expect(warnings).toHaveLength(3);
    expect(warnings.every((record) => record['severityText'] === 'WARN')).toBe(true);
    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(2);
  });

  it('removes all duplicate traceparent metas at init', async () => {
    browser.setMetaTraceparent('00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01');
    browser.setMetaTraceparent('00-cccccccccccccccccccccccccccccccc-dddddddddddddddd-01');
    const guard = init({ serviceName: 'example-service' });
    expect(metaPresent()).toBe(false);
    await guard.flush();
    const navigation = eventsNamed(browser, 'spectro.browser.navigation');
    expect(navigation).toHaveLength(1);
    expect(attributesOf(navigation[0] as Record<string, unknown>)['spectro.linked_trace_id']).toBe(
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    );
  });
});
