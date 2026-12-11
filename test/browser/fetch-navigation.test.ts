import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { diagnostics, init } from '../../src/browser/index.js';
import { resetSpectroForTests } from '../../src/testing/index.js';
import {
  attributesOf,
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
});

function appFetch(): typeof fetch {
  return browser.window['fetch'] as typeof fetch;
}

describe('browser/fetch-preservation (case 8)', () => {
  it('same-origin: traceparent injected, span exported, query stripped', async () => {
    const guard = init({ serviceName: 'example-service' });
    const response = await appFetch()('/api/items/12345?token=secret-value');
    expect(response.status).toBe(200);
    await settle();
    await guard.flush();

    expect(browser.appFetches).toHaveLength(1);
    const initSeen = browser.appFetches[0]?.init;
    const headers = new Headers(initSeen?.headers);
    expect(headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    const spans = capturedSpans(browser).filter((span) => span['name'] === 'HTTP GET');
    expect(spans).toHaveLength(1);
    const attributes = attributesOf(spans[0] as Record<string, unknown>);
    expect(attributes['url.path']).toBe('/api/items/:id');
    expect(attributes['url.full']).toBe('https://example.com/api/items/:id');
    expect(attributes['http.response.status_code']).toBe(200);
    expect(JSON.stringify(browser.exports)).not.toContain('secret-value');
    // The span trace ID is the propagated trace ID.
    expect(headers.get('traceparent')).toContain(spans[0]?.['traceId'] as string);
  });

  it('cross-origin: no injection by default, injection only when allowlisted', async () => {
    const guard = init({
      serviceName: 'example-service',
      propagateTraceHeaderCorsUrls: ['https://api.example.org'],
    });
    await appFetch()('https://other.example.net/data');
    await appFetch()('https://api.example.org/data');
    await settle();
    await guard.flush();

    const [other, allowed] = browser.appFetches;
    expect(new Headers(other?.init?.headers).get('traceparent')).toBeNull();
    expect(new Headers(allowed?.init?.headers).get('traceparent')).toMatch(/-01$/);
    expect(capturedSpans(browser).filter((span) => span['name'] === 'HTTP GET')).toHaveLength(2);
  });

  it('rejection identity, abort, and streaming body are preserved', async () => {
    const guard = init({ serviceName: 'example-service' });
    const failure = new TypeError('network down');
    browser.setAppFetch(async () => {
      throw failure;
    });
    const promise = appFetch()('/api/fail');
    await expect(promise).rejects.toBe(failure);

    const abortError = new DOMException('aborted', 'AbortError');
    browser.setAppFetch(async () => {
      throw abortError;
    });
    await expect(appFetch()('/api/abort')).rejects.toBe(abortError);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk-1'));
        controller.enqueue(new TextEncoder().encode('chunk-2'));
        controller.close();
      },
    });
    browser.setAppFetch(async () => new Response(stream, { status: 200 }));
    const response = await appFetch()('/api/stream');
    expect(await response.text()).toBe('chunk-1chunk-2');
    await settle();
    await guard.flush();

    const spans = capturedSpans(browser).filter((span) => span['name'] === 'HTTP GET');
    expect(spans).toHaveLength(3);
    const errorTypes = spans.map((span) => attributesOf(span)['error.type']);
    expect(errorTypes).toContain('TypeError');
    expect(errorTypes).toContain('aborted');
  });

  it('Request objects: cloned only for propagation, body/credentials preserved', async () => {
    const guard = init({ serviceName: 'example-service' });
    let seenBody = '';
    let seenCredentials: string | undefined;
    let seenTraceparent: string | null = null;
    browser.setAppFetch(async (input) => {
      const request = input as Request;
      seenBody = await request.text();
      seenCredentials = request.credentials;
      seenTraceparent = request.headers.get('traceparent');
      return new Response('ok', { status: 201 });
    });
    const request = new Request('https://example.com/api/submit', {
      method: 'POST',
      body: 'payload-body',
      credentials: 'include',
      headers: { 'x-example': '1' },
    });
    const response = await appFetch()(request);
    expect(response.status).toBe(201);
    expect(seenBody).toBe('payload-body');
    expect(seenCredentials).toBe('include');
    expect(seenTraceparent).toMatch(/-01$/);
    await settle();
    await guard.flush();
    const spans = capturedSpans(browser).filter((span) => span['name'] === 'HTTP POST');
    expect(spans).toHaveLength(1);
    expect(attributesOf(spans[0] as Record<string, unknown>)['http.response.status_code']).toBe(
      201,
    );
  });

  it('own export requests and data:/blob: URLs are never instrumented', async () => {
    const guard = init({ serviceName: 'example-service' });
    await appFetch()('/__spectro/v1/logs', { method: 'POST', body: '{}' });
    browser.setAppFetch(async () => new Response('ok'));
    await appFetch()('data:text/plain,hello');
    await settle();
    await guard.flush();
    const fetchSpans = capturedSpans(browser).filter(
      (span) => typeof span['name'] === 'string' && (span['name'] as string).startsWith('HTTP '),
    );
    expect(fetchSpans).toHaveLength(0);
  });

  it('wrapper restoration: chain wrapped over spectro is left intact and disabled', async () => {
    const guard = init({ serviceName: 'example-service' });
    const spectroWrapper = browser.window['fetch'] as typeof fetch;
    let appWrapperCalls = 0;
    const appWrapper = (async (input: RequestInfo | URL, init?: RequestInit) => {
      appWrapperCalls += 1;
      return spectroWrapper(input, init);
    }) as typeof fetch;
    browser.window['fetch'] = appWrapper;

    guard.setEnabled(false);
    // The chain is not broken: app wrapper stays installed.
    expect(browser.window['fetch']).toBe(appWrapper);
    await appFetch()('/api/after-revoke');
    expect(appWrapperCalls).toBe(1);
    await settle();
    expect(diagnostics().spansStarted).toBe(0);
  });
});

describe('browser/navigation-lifecycle (case 12)', () => {
  it('initial, SPA, back-forward, hash-only, and bfcache behaviours', async () => {
    const guard = init({ serviceName: 'example-service' });
    const history = browser.window['history'] as History;
    history.pushState({}, '', '/items/98765?secret=1');
    await settle();
    history.pushState({}, '', '/items/98765#section');
    await settle();
    browser.navigate('/settings');
    browser.window.dispatch('popstate');
    browser.window.dispatch('pageshow', { persisted: true });
    await guard.flush();

    const navigations = eventsNamed(browser, 'spectro.browser.navigation');
    const types = navigations.map((record) => attributesOf(record)['spectro.navigation.type']);
    expect(types).toEqual(['initial', 'spa', 'back-forward', 'back-forward']);
    const paths = navigations.map((record) => attributesOf(record)['url.path']);
    expect(paths).toEqual(['/home', '/items/:id', '/settings', '/settings']);
    expect(JSON.stringify(browser.exports)).not.toContain('secret=1');
    // Fresh navigation IDs per navigation, same session.
    const navIds = navigations.map((record) => attributesOf(record)['spectro.navigation.id']);
    expect(new Set(navIds).size).toBe(navIds.length);
    const sessionIds = navigations.map((record) => attributesOf(record)['session.id']);
    expect(new Set(sessionIds).size).toBe(1);
  });

  it('linked server trace context is attached once and meta removed', async () => {
    browser.setMetaTraceparent('00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01');
    const guard = init({ serviceName: 'example-service' });
    await guard.flush();
    const navigations = eventsNamed(browser, 'spectro.browser.navigation');
    expect(navigations).toHaveLength(1);
    const attributes = attributesOf(navigations[0] as Record<string, unknown>);
    expect(attributes['spectro.linked_trace_id']).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(attributes['spectro.linked_span_id']).toBe('bbbbbbbbbbbbbbbb');
  });

  it('user actions record tag/role/label only, never text, values, or IDs', async () => {
    const guard = init({ serviceName: 'example-service' });
    const button = {
      tagName: 'BUTTON',
      getAttribute: (name: string) => (name === 'role' ? null : null),
      closest: (selector: string) =>
        selector === '[data-spectro-action]' ? { getAttribute: () => 'checkout' } : null,
    };
    browser.document.dispatch('click', { target: button });
    const password = {
      tagName: 'INPUT',
      type: 'password',
      getAttribute: () => null,
      closest: () => null,
    };
    browser.document.dispatch('click', { target: password });
    const form = {
      tagName: 'FORM',
      getAttribute: () => null,
      closest: () => null,
    };
    browser.document.dispatch('submit', { target: form });
    await guard.flush();

    const actions = eventsNamed(browser, 'spectro.browser.user_action');
    expect(actions).toHaveLength(3);
    const first = attributesOf(actions[0] as Record<string, unknown>);
    expect(first['spectro.action.type']).toBe('click');
    expect(first['spectro.action.element']).toBe('button');
    expect(first['spectro.action.role']).toBe('button');
    expect(first['spectro.action.label']).toBe('checkout');
    const passwordAttributes = attributesOf(actions[1] as Record<string, unknown>);
    expect(passwordAttributes['spectro.action.element']).toBeUndefined();
    expect(passwordAttributes['spectro.action.input_type']).toBeUndefined();
    expect(passwordAttributes['url.path']).toBe('/home');
    const submit = attributesOf(actions[2] as Record<string, unknown>);
    expect(submit['spectro.action.type']).toBe('submit');
    expect(submit['spectro.action.element']).toBe('form');
  });

  it('errors dedupe per fingerprint and respect the rate cap', async () => {
    const guard = init({ serviceName: 'example-service' });
    const { captureException } = await import('../../src/browser/index.js');
    for (let index = 0; index < 5; index += 1) {
      captureException(new Error('render loop exploded'));
    }
    await guard.flush();
    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(1);
    expect(diagnostics().errorsCaptured).toBe(5);
    expect(diagnostics().errorsDeduped).toBe(4);

    for (let index = 0; index < 25; index += 1) {
      captureException(new Error(`distinct failure ${String.fromCharCode(97 + index)}`));
    }
    await guard.flush();
    // 1 + 19 more distinct fingerprints = 20 cap; the rest rate-capped.
    expect(eventsNamed(browser, 'spectro.browser.error')).toHaveLength(20);
    expect(diagnostics().errorsRateCapped).toBe(6);
  });
});
