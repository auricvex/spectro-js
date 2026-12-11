import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeUpstream, logsPayload, makeHandler, relayRequest, tracesPayload } from './helpers.js';

/**
 * relay/client-address (spec sections 8.4, 12.2 case 5): the relay
 * never trusts X-Forwarded-For; only the host-supplied trusted
 * address keys the rate limiter, and no address means one shared
 * unknown bucket, never unlimited.
 */
describe('relay/client-address', () => {
  let upstream: FakeUpstream;

  beforeEach(() => {
    upstream = new FakeUpstream();
    upstream.install();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('spoofed X-Forwarded-For does not change the rate-limit key', async () => {
    const handler = makeHandler({
      getClientAddress: () => null,
      limits: { preAuthPerIpPerMinute: 2 },
    });
    for (let index = 0; index < 2; index += 1) {
      const response = await handler(
        relayRequest('traces', tracesPayload(), {
          headers: { 'x-forwarded-for': '198.51.100.' + index },
        }),
      );
      expect(response.status).toBe(202);
    }
    const spoofed = await handler(
      relayRequest('traces', tracesPayload(), {
        headers: { 'x-forwarded-for': '198.51.100.99', 'x-real-ip': '198.51.100.98' },
      }),
    );
    expect(spoofed.status).toBe(429);
    expect(upstream.requests).toHaveLength(2);
  });

  it('trusted getClientAddress keys separate buckets per address', async () => {
    let address = '203.0.113.1';
    const handler = makeHandler({
      getClientAddress: () => address,
      limits: { preAuthPerIpPerMinute: 1, perSubjectPerMinute: 100, perIpPerMinute: 100 },
    });
    expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(202);
    expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(429);
    address = '203.0.113.2';
    expect((await handler(relayRequest('traces', tracesPayload()))).status).toBe(202);
    expect(upstream.requests).toHaveLength(2);
  });

  it('no trusted address shares one unknown bucket, never unlimited', async () => {
    const handler = makeHandler({
      getClientAddress: () => null,
      limits: { preAuthPerIpPerMinute: 1 },
    });
    expect((await handler(relayRequest('logs', logsPayload()))).status).toBe(202);
    expect((await handler(relayRequest('logs', logsPayload()))).status).toBe(429);
  });

  it('a throwing getClientAddress degrades to the unknown bucket', async () => {
    const handler = makeHandler({
      getClientAddress: () => {
        throw new Error('adapter failure');
      },
    });
    const response = await handler(relayRequest('traces', tracesPayload()));
    expect(response.status).toBe(202);
    expect(upstream.requests).toHaveLength(1);
  });
});
