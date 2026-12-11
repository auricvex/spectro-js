import { describe, expect, it } from 'vitest';

import { TokenBucketLimiter } from '../../src/relay/rate-limit.js';

/** Relay rate-limiter mechanics behind relay/decision-table. */
describe('relay/rate-limit', () => {
  it('bursts one minute of budget, then paces with Retry-After', () => {
    let now = 0;
    const limiter = new TokenBucketLimiter(60, { now: () => now });
    for (let index = 0; index < 60; index += 1) {
      expect(limiter.tryConsume('subject').allowed).toBe(true);
    }
    const denied = limiter.tryConsume('subject');
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBe(1);
    now += 1000;
    expect(limiter.tryConsume('subject').allowed).toBe(true);
  });

  it('zero per-minute denies everything with a bounded Retry-After', () => {
    const limiter = new TokenBucketLimiter(0);
    const denied = limiter.tryConsume('subject');
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBe(60);
  });

  it('state is LRU-bounded under a flood of distinct keys', () => {
    const limiter = new TokenBucketLimiter(1, { maxKeys: 3 });
    for (let index = 0; index < 100; index += 1) {
      limiter.tryConsume(`key-${index}`);
    }
    expect(limiter.size).toBe(3);
  });

  it('consume-all is atomic: rejection burns no quota anywhere', () => {
    const subject = new TokenBucketLimiter(1);
    const ip = new TokenBucketLimiter(1);
    expect(
      TokenBucketLimiter.tryConsumeAll([
        { limiter: subject, key: 's' },
        { limiter: ip, key: 'i' },
      ]).allowed,
    ).toBe(true);
    // IP bucket is empty; a fresh subject must not be charged.
    expect(
      TokenBucketLimiter.tryConsumeAll([
        { limiter: subject, key: 'fresh' },
        { limiter: ip, key: 'i' },
      ]).allowed,
    ).toBe(false);
    const otherIp = new TokenBucketLimiter(10);
    expect(
      TokenBucketLimiter.tryConsumeAll([
        { limiter: subject, key: 'fresh' },
        { limiter: otherIp, key: 'other' },
      ]).allowed,
    ).toBe(true);
  });
});
