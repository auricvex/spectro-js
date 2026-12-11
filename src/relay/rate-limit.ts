/**
 * Token-bucket rate limiting for the relay (spec section 8.4).
 *
 * Buckets refill continuously at `perMinute / 60` tokens per second
 * and hold at most `perMinute` tokens, so a client may burst one
 * minute's budget and is then paced. State is per-process (documented
 * in the spec: multi-instance deployments get per-instance limits)
 * and LRU-bounded, so the limiter itself cannot be memory-DoSed by a
 * flood of distinct keys. Evicting the least-recently-used bucket
 * resets that key's budget; that is the accepted price of a hard
 * memory bound, and the pre-auth bucket keyed by client address is
 * the stage that absorbs unauthenticated floods.
 */

export interface RateLimitDecision {
  allowed: boolean;
  /** Seconds until one token is available; 0 when allowed. */
  retryAfterSeconds: number;
}

interface Bucket {
  tokens: number;
  updatedAtMs: number;
}

const DEFAULT_MAX_KEYS = 10_000;

export class TokenBucketLimiter {
  readonly #perMinute: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  readonly #buckets = new Map<string, Bucket>();

  constructor(perMinute: number, options: { maxKeys?: number; now?: () => number } = {}) {
    this.#perMinute = perMinute;
    this.#maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
    this.#now = options.now ?? Date.now;
  }

  #refill(bucket: Bucket, nowMs: number): void {
    const elapsedMs = Math.max(0, nowMs - bucket.updatedAtMs);
    bucket.tokens = Math.min(
      this.#perMinute,
      bucket.tokens + (elapsedMs / 60_000) * this.#perMinute,
    );
    bucket.updatedAtMs = nowMs;
  }

  #bucketFor(key: string, nowMs: number): Bucket {
    const existing = this.#buckets.get(key);
    if (existing !== undefined) {
      // Refresh LRU position: Map iteration order is insertion order.
      this.#buckets.delete(key);
      this.#buckets.set(key, existing);
      this.#refill(existing, nowMs);
      return existing;
    }
    if (this.#buckets.size >= this.#maxKeys) {
      const oldest = this.#buckets.keys().next();
      if (!oldest.done) {
        this.#buckets.delete(oldest.value);
      }
    }
    const bucket: Bucket = { tokens: this.#perMinute, updatedAtMs: nowMs };
    this.#buckets.set(key, bucket);
    return bucket;
  }

  #decision(bucket: Bucket): RateLimitDecision {
    if (bucket.tokens >= 1) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (this.#perMinute <= 0) {
      return { allowed: false, retryAfterSeconds: 60 };
    }
    const deficit = 1 - bucket.tokens;
    const seconds = Math.ceil((deficit / this.#perMinute) * 60);
    return { allowed: false, retryAfterSeconds: Math.max(1, seconds) };
  }

  /** Consume one token for `key` if available. */
  tryConsume(key: string): RateLimitDecision {
    const bucket = this.#bucketFor(key, this.#now());
    const decision = this.#decision(bucket);
    if (decision.allowed) {
      bucket.tokens -= 1;
    }
    return decision;
  }

  /**
   * Consume one token from every limiter for its key, or from none:
   * post-auth subject and IP buckets are checked together so a
   * request rejected by one never burns the other's quota.
   */
  static tryConsumeAll(
    entries: readonly { limiter: TokenBucketLimiter; key: string }[],
  ): RateLimitDecision {
    const prepared = entries.map(({ limiter, key }) => ({
      limiter,
      bucket: limiter.#bucketFor(key, limiter.#now()),
    }));
    let worst: RateLimitDecision = { allowed: true, retryAfterSeconds: 0 };
    for (const { limiter, bucket } of prepared) {
      const decision = limiter.#decision(bucket);
      if (!decision.allowed && decision.retryAfterSeconds >= worst.retryAfterSeconds) {
        worst = decision;
      }
    }
    if (!worst.allowed) {
      return worst;
    }
    for (const { bucket } of prepared) {
      bucket.tokens -= 1;
    }
    return worst;
  }

  /** Number of tracked keys; bounded by construction. */
  get size(): number {
    return this.#buckets.size;
  }
}
