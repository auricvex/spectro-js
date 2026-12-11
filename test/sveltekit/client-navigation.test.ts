import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  init,
  type SpectroAfterNavigate,
  type SpectroBeforeNavigate,
  type SpectroNavigation,
  setEnabled,
  spectroNavigation,
} from '../../src/sveltekit/client.js';
import { resetSpectroForTests } from '../../src/testing/index.js';
import {
  attributesOf,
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

/** Fake $app/navigation pair recording registrations. */
function fakeNavigationFunctions() {
  const beforeCallbacks: Array<(navigation: SpectroNavigation) => void> = [];
  const afterCallbacks: Array<(navigation: SpectroNavigation) => void> = [];
  return {
    beforeCallbacks,
    afterCallbacks,
    beforeNavigate: ((callback) => {
      beforeCallbacks.push(callback);
    }) as SpectroBeforeNavigate,
    afterNavigate: ((callback) => {
      afterCallbacks.push(callback);
    }) as SpectroAfterNavigate,
    before(navigation: SpectroNavigation): void {
      for (const callback of beforeCallbacks) {
        callback(navigation);
      }
    },
    after(navigation: SpectroNavigation): void {
      for (const callback of afterCallbacks) {
        callback(navigation);
      }
    },
  };
}

function navigationTo(routeId: string | null, extra: Partial<SpectroNavigation> = {}) {
  return {
    type: 'link',
    from: { route: { id: '/home' } },
    to: { route: { id: routeId } },
    ...extra,
  } satisfies SpectroNavigation;
}

function appFetch(): typeof fetch {
  return browser.window['fetch'] as typeof fetch;
}

function history(): History {
  return browser.window['history'] as History;
}

async function fetchSpanRoute(guard: { flush: () => Promise<void> }): Promise<unknown> {
  await appFetch()('/api/items');
  await settle();
  await guard.flush();
  const spans = capturedSpans(browser).filter((span) => span['name'] === 'HTTP GET');
  const last = spans[spans.length - 1];
  return last === undefined ? undefined : attributesOf(last)['http.route'];
}

describe('sveltekit/client spectroNavigation (spec 10.6)', () => {
  it('exact route pattern on SPA navigation events and fetch spans', async () => {
    const guard = init({ serviceName: 'example-service' });
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/home' } } });

    // Kit order: beforeNavigate, then the URL changes (history
    // wrapper emits the navigation event), then afterNavigate.
    fake.before(navigationTo('/users/[id]'));
    history().pushState({}, '', '/users/12345');
    await settle();
    fake.after(navigationTo('/users/[id]'));

    expect(await fetchSpanRoute(guard)).toBe('/users/[id]');
    const navigations = eventsNamed(browser, 'spectro.browser.navigation');
    const paths = navigations.map((record) => attributesOf(record)['url.path']);
    // Initial event: normalized path (emitted by init, before any
    // layout could wire the helper). SPA event: exact pattern.
    expect(paths).toEqual(['/home', '/users/[id]']);
  });

  it('null route ID falls back to normalized paths, no http.route', async () => {
    const guard = init({ serviceName: 'example-service' });
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/home' } } });

    fake.before(navigationTo(null));
    history().pushState({}, '', '/missing/98765');
    await settle();
    fake.after(navigationTo(null));

    expect(await fetchSpanRoute(guard)).toBeUndefined();
    const navigations = eventsNamed(browser, 'spectro.browser.navigation');
    const paths = navigations.map((record) => attributesOf(record)['url.path']);
    expect(paths).toEqual(['/home', '/missing/:id']);
  });

  it('leaving the app (to: null) keeps the current pattern', async () => {
    const guard = init({ serviceName: 'example-service' });
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/home' } } });
    fake.before({ type: 'leave', from: { route: { id: '/home' } }, to: null });
    expect(await fetchSpanRoute(guard)).toBe('/home');
  });

  it('cancelled navigation reverts the pattern (cancel call)', async () => {
    const guard = init({ serviceName: 'example-service' });
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/home' } } });

    let cancelled = false;
    const navigation = navigationTo('/users/[id]', {
      cancel: () => {
        cancelled = true;
      },
    });
    fake.before(navigation);
    // Destination pattern is live during the (would-be) load.
    expect(await fetchSpanRoute(guard)).toBe('/users/[id]');

    navigation.cancel?.();
    expect(cancelled).toBe(true);
    // No afterNavigate follows a cancellation; the pattern is back
    // to the page the user stayed on.
    expect(await fetchSpanRoute(guard)).toBe('/home');
  });

  it('cancelled navigation reverts the pattern (complete rejects)', async () => {
    const guard = init({ serviceName: 'example-service' });
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/home' } } });

    let rejectComplete: (reason: Error) => void = () => {};
    const complete = new Promise<unknown>((_resolve, reject) => {
      rejectComplete = reject;
    });
    fake.before(navigationTo('/settings', { complete }));
    rejectComplete(new Error('navigation cancelled'));
    await settle();
    expect(await fetchSpanRoute(guard)).toBe('/home');
  });

  it('repeated wiring with the same functions is idempotent', () => {
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    expect(fake.beforeCallbacks).toHaveLength(1);
    expect(fake.afterCallbacks).toHaveLength(1);
  });

  it('non-function wiring arguments are a programmer error', () => {
    expect(() =>
      spectroNavigation(
        undefined as unknown as SpectroBeforeNavigate,
        fakeNavigationFunctions().afterNavigate,
      ),
    ).toThrow(TypeError);
  });

  it('wired before init: observed pattern is applied by init under consent', async () => {
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/users/[id]' } } });

    const guard = init({ serviceName: 'example-service' });
    expect(await fetchSpanRoute(guard)).toBe('/users/[id]');
  });

  it('wired before init with consent off: pattern dropped, not backfilled', async () => {
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/users/[id]' } } });

    const guard = init({ serviceName: 'example-service', enabled: false });
    setEnabled(true);
    expect(await fetchSpanRoute(guard)).toBeUndefined();
  });

  it('navigation while consent is off stores nothing', async () => {
    const guard = init({ serviceName: 'example-service', enabled: false });
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/users/[id]' } } });
    setEnabled(true);
    expect(await fetchSpanRoute(guard)).toBeUndefined();
  });

  it('back/forward event uses normalized path, pattern applies after', async () => {
    const guard = init({ serviceName: 'example-service' });
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/home' } } });

    // Spectro's popstate listener was registered at init, before
    // Kit's, so it fires before beforeNavigate can supply the
    // destination pattern: the event must not carry '/home'.
    browser.navigate('/users/12345');
    browser.window.dispatch('popstate');
    fake.before(navigationTo('/users/[id]', { type: 'popstate' }));
    fake.after(navigationTo('/users/[id]', { type: 'popstate' }));

    expect(await fetchSpanRoute(guard)).toBe('/users/[id]');
    const navigations = eventsNamed(browser, 'spectro.browser.navigation');
    const paths = navigations.map((record) => attributesOf(record)['url.path']);
    expect(paths).toEqual(['/home', '/users/:id']);
    const types = navigations.map((record) => attributesOf(record)['spectro.navigation.type']);
    expect(types).toEqual(['initial', 'back-forward']);
  });

  it('not wired: normalized-path fallback (existing browser behaviour)', async () => {
    const guard = init({ serviceName: 'example-service' });
    history().pushState({}, '', '/items/98765');
    await settle();
    expect(await fetchSpanRoute(guard)).toBeUndefined();
    const navigations = eventsNamed(browser, 'spectro.browser.navigation');
    const paths = navigations.map((record) => attributesOf(record)['url.path']);
    expect(paths).toEqual(['/home', '/items/:id']);
  });
});

describe('sveltekit/navigation superseded navigations', () => {
  it('A -> B -> cancel B reverts to the last confirmed pattern, not A', async () => {
    const guard = init({ serviceName: 'example-service' });
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/home' } } });
    fake.before(navigationTo('/a'));
    let cancelled = false;
    const navigationB = navigationTo('/b', {
      cancel: () => {
        cancelled = true;
      },
    });
    fake.before(navigationB);
    expect(await fetchSpanRoute(guard)).toBe('/b');
    navigationB.cancel?.();
    expect(cancelled).toBe(true);
    expect(await fetchSpanRoute(guard)).toBe('/home');
  });

  it('stale afterNavigate for a superseded navigation is ignored', async () => {
    const guard = init({ serviceName: 'example-service' });
    const fake = fakeNavigationFunctions();
    spectroNavigation(fake.beforeNavigate, fake.afterNavigate);
    fake.after({ type: 'enter', from: null, to: { route: { id: '/home' } } });
    const completeA = Promise.resolve();
    const completeB = Promise.resolve();
    fake.before(navigationTo('/a', { complete: completeA }));
    fake.before(navigationTo('/b', { complete: completeB }));
    // Stale confirmation for A arrives while B is pending.
    fake.after(navigationTo('/a', { complete: completeA }));
    expect(await fetchSpanRoute(guard)).toBe('/b');
    fake.after(navigationTo('/b', { complete: completeB }));
    expect(await fetchSpanRoute(guard)).toBe('/b');
  });
});
