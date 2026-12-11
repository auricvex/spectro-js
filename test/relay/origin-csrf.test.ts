import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FakeUpstream,
  logsPayload,
  makeHandler,
  relayRequest,
  TRUSTED_ORIGIN,
  tracesPayload,
} from './helpers.js';

/**
 * relay/origin-csrf (spec sections 8.4, 12.2 case 5): cross-site
 * form posts, beacons, and fetches against a cookie-auth relay are
 * rejected on Origin; missing Origin is rejected; the exact trusted
 * origin is the only one that passes.
 */
describe('relay/origin-csrf', () => {
  let upstream: FakeUpstream;
  let authCalls: number;

  beforeEach(() => {
    upstream = new FakeUpstream();
    upstream.install();
    authCalls = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function cookieAuthHandler() {
    return makeHandler({
      allowAnonymous: false,
      auth: async (request) => {
        authCalls += 1;
        // Cookie-auth mode: the host callback reads the session cookie.
        return request.headers.get('cookie')?.includes('session=valid') === true
          ? { subjectId: 'subject-1' }
          : false;
      },
    });
  }

  it('cross-site form post is rejected on Origin before auth', async () => {
    const handler = cookieAuthHandler();
    const response = await handler(
      new Request('https://example.com/__spectro/v1/traces', {
        method: 'POST',
        headers: {
          origin: 'https://evil.example.com',
          'content-type': 'text/plain',
          cookie: 'session=valid',
        },
        body: JSON.stringify(tracesPayload()),
      }),
    );
    expect(response.status).toBe(403);
    expect(authCalls).toBe(0);
    expect(upstream.requests).toHaveLength(0);
  });

  it('cross-site beacon is rejected on Origin', async () => {
    const handler = cookieAuthHandler();
    const response = await handler(
      relayRequest('logs', logsPayload(), {
        omitHeaders: ['x-spectro-client'],
        headers: {
          origin: 'https://evil.example.com',
          'sec-fetch-mode': 'no-cors',
          cookie: 'session=valid',
        },
      }),
    );
    expect(response.status).toBe(403);
    expect(upstream.requests).toHaveLength(0);
  });

  it('cross-site fetch is rejected on Origin; no CORS headers ever', async () => {
    const handler = cookieAuthHandler();
    const response = await handler(
      relayRequest('traces', tracesPayload(), {
        headers: { origin: 'https://sub.example.com', cookie: 'session=valid' },
      }),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();

    const preflight = await handler(
      new Request('https://example.com/__spectro/v1/traces', {
        method: 'OPTIONS',
        headers: {
          origin: 'https://evil.example.com',
          'access-control-request-method': 'POST',
        },
      }),
    );
    expect(preflight.status).toBe(405);
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
    expect(upstream.requests).toHaveLength(0);
  });

  it('missing, null, and near-miss origins are rejected', async () => {
    const handler = cookieAuthHandler();
    const origins: (string | undefined)[] = [
      undefined,
      'null',
      'https://example.com:443',
      'http://example.com',
      'https://example.com/',
      'https://example.com.evil.example.com',
      'https://EXAMPLE.COM',
    ];
    for (const origin of origins) {
      const response = await handler(
        relayRequest('traces', tracesPayload(), {
          ...(origin === undefined ? { omitHeaders: ['origin'] } : {}),
          headers: {
            ...(origin !== undefined ? { origin } : {}),
            cookie: 'session=valid',
          },
        }),
      );
      expect(response.status, `origin ${String(origin)}`).toBe(403);
    }
    expect(upstream.requests).toHaveLength(0);
    expect(handler.diagnostics().relayRejected).toBe(origins.length);
  });

  it('exact trusted origin passes; anonymous mode still requires it', async () => {
    const handler = cookieAuthHandler();
    const accepted = await handler(
      relayRequest('traces', tracesPayload(), {
        headers: { origin: TRUSTED_ORIGIN, cookie: 'session=valid' },
      }),
    );
    expect(accepted.status).toBe(202);
    expect(upstream.requests).toHaveLength(1);
    // The session cookie authenticated the request but is not forwarded.
    expect(upstream.last.headers.get('cookie')).toBeNull();

    const anonymous = makeHandler();
    const rejected = await anonymous(
      relayRequest('traces', tracesPayload(), {
        headers: { origin: 'https://evil.example.com' },
      }),
    );
    expect(rejected.status).toBe(403);
  });

  it('trusted origin with a port requires that exact port', async () => {
    const handler = makeHandler({ trustedOrigin: 'https://example.com:8443' });
    const wrongPort = await handler(
      relayRequest('traces', tracesPayload(), {
        headers: { origin: 'https://example.com' },
      }),
    );
    expect(wrongPort.status).toBe(403);
    const exact = await handler(
      relayRequest('traces', tracesPayload(), {
        headers: { origin: 'https://example.com:8443' },
      }),
    );
    expect(exact.status).toBe(202);
  });
});
