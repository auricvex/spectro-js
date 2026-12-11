import { describe, expect, it } from 'vitest';

import {
  errorFingerprint,
  extractErrorInfo,
  normalizeErrorMessage,
  redactStackTrace,
  topStackFrame,
} from '../../src/core/fingerprint.js';
import {
  isIdLikeSegment,
  normalizeUrl,
  normalizeUrlPath,
  redactUrlsInText,
  stripUrlQueryAndFragment,
  stripUrlUserinfo,
} from '../../src/core/url.js';

describe('core/url-normalization', () => {
  it('normalizes UUID, long hex, long token, and numeric segments', () => {
    expect(normalizeUrlPath('/users/123')).toBe('/users/:id');
    expect(normalizeUrlPath('/users/550e8400-e29b-41d4-a716-446655440000/posts')).toBe(
      '/users/:id/posts',
    );
    expect(normalizeUrlPath('/files/0123456789abcdef0123')).toBe('/files/:id');
    expect(normalizeUrlPath('/reset/AbC123xYz789QwErTy456')).toBe('/reset/:id');
    expect(normalizeUrlPath('/users/alice-smith')).toBe('/users/alice-smith');
    expect(normalizeUrlPath('/v1/items')).toBe('/v1/items');
    expect(isIdLikeSegment('123')).toBe(true);
    expect(isIdLikeSegment('alice')).toBe(false);
  });

  it('strips query and fragment and keeps the origin', () => {
    expect(stripUrlQueryAndFragment('https://example.com/x?y=1#z')).toBe('https://example.com/x');
    expect(normalizeUrl('https://example.com/users/123?tab=a#top')).toBe(
      'https://example.com/users/:id',
    );
    expect(normalizeUrl('/users/123?tab=a')).toBe('/users/:id');
    expect(normalizeUrl('https://example.com')).toBe('https://example.com/');
  });
});

describe('core/fingerprint', () => {
  it('scrubs numbers, UUIDs, URLs, and secrets from messages', () => {
    expect(
      normalizeErrorMessage(
        'user 123 failed for 550e8400-e29b-41d4-a716-446655440000 at https://example.com/x?token=abc',
      ),
    ).toBe('user # failed for [UUID] at [URL]');
    expect(normalizeErrorMessage('password=hunter2 rejected')).toBe('password=[REDACTED] rejected');
    expect(normalizeErrorMessage('mail user@example.com bounced 3 times')).toBe(
      'mail [REDACTED] bounced # times',
    );
  });

  it('extracts the top frame without line or column', () => {
    const stack = [
      'Error: example',
      '    at loadUser (https://example.com/assets/app.js:10:15)',
      '    at main (https://example.com/assets/app.js:20:1)',
    ].join('\n');
    expect(topStackFrame(stack)).toBe('loadUser@/assets/app.js');
    expect(topStackFrame('loadUser@/assets/app.js:10:15')).toBe('loadUser@/assets/app.js');
    expect(topStackFrame(undefined)).toBe('');
  });

  it('fingerprints repeat occurrences together and distinct bugs apart', () => {
    const make = (message: string): Error => {
      const error = new Error(message);
      error.stack = `Error: ${message}\n    at loadUser (/srv/app.js:10:15)`;
      return error;
    };
    const first = errorFingerprint(make('user 123 not found'));
    const second = errorFingerprint(make('user 456 not found'));
    const other = errorFingerprint(make('database unavailable'));
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(errorFingerprint('plain string failure')).toMatch(/^[0-9a-f]{16}$/);
    expect(errorFingerprint(undefined)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('redacts and truncates stack traces at 8192 chars', () => {
    const stack = `Error: password=hunter2\n${'    at fn (/srv/app.js:1:1)\n'.repeat(500)}`;
    const redacted = redactStackTrace(stack);
    expect(redacted).not.toContain('hunter2');
    expect(redacted.length).toBe(8192);
    expect(redacted.endsWith('[TRUNCATED]')).toBe(true);
  });
});

describe('core/url-redaction-adversarial', () => {
  it('strips query/fragment from bare, query-only, and fragment-only URLs', () => {
    // Non-sensitive parameter names: stripping must not depend on the
    // parameter looking like a secret.
    expect(redactUrlsInText('open reset?code=abc123 now')).toBe('open reset?[REDACTED] now');
    expect(redactUrlsInText('open ?code=abc123 now')).toBe('open ?[REDACTED] now');
    expect(redactUrlsInText('open ?q=example now')).toBe('open ?[REDACTED] now');
    expect(redactUrlsInText('open #code=abc123 now')).toBe('open #[REDACTED] now');
    expect(redactUrlsInText('open example.com?code=abc123 now')).toBe(
      'open example.com?[REDACTED] now',
    );
    expect(redactUrlsInText('open example.com/reset#code=abc123 now')).toBe(
      'open example.com/reset#[REDACTED] now',
    );
    expect(redactUrlsInText('open /reset#section now')).toBe('open /reset#[REDACTED] now');
    expect(redactUrlsInText('open https://example.com/x#frag now')).toBe(
      'open https://example.com/x#[REDACTED] now',
    );
    expect(redactUrlsInText('open https://example.com/x?q=1#frag now')).toBe(
      'open https://example.com/x?[REDACTED] now',
    );
    // Ordinary prose and bare paths are untouched.
    expect(redactUrlsInText('is it ready? Yes, see /users/123')).toBe(
      'is it ready? Yes, see /users/123',
    );
  });

  it('strips matrix parameters from paths', () => {
    expect(redactUrlsInText('GET /path;jsessionid=abc123 HTTP')).toBe('GET /path;[REDACTED] HTTP');
    expect(redactUrlsInText('GET path;jsessionid=abc123/next?q=1 HTTP')).toBe(
      'GET path;[REDACTED]/next?[REDACTED] HTTP',
    );
    expect(normalizeUrl('/path;jsessionid=abc123/users/123')).toBe('/path/users/:id');
    expect(stripUrlQueryAndFragment('/path;jsessionid=abc123')).toBe('/path');
  });

  it('removes protocol-relative userinfo in both paths', () => {
    expect(redactUrlsInText('fetch //user:example-pass@example.com/x?q=1 failed')).toBe(
      'fetch //[REDACTED]@example.com/x?[REDACTED] failed',
    );
    expect(normalizeUrl('//user:example-pass@example.com/users/123?q=1')).toBe(
      '//example.com/users/:id',
    );
    expect(stripUrlUserinfo('//user:example-pass@example.com/x')).toBe('//example.com/x');
    expect(normalizeUrl('reset?code=abc123')).toBe('reset');
    expect(normalizeUrl('?code=abc123')).toBe('');
  });

  it('does not backtrack quadratically on a huge scheme-like run', () => {
    const huge = 'a'.repeat(200_000);
    const started = performance.now();
    expect(redactUrlsInText(huge)).toBe(huge);
    const withQuery = redactUrlsInText(`${huge}://example.com/x?code=abc123`);
    expect(withQuery).not.toContain('abc123');
    // Generous bound: the unbounded pattern took ~18s on this input.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('stays linear on punctuation and segment repetitions', () => {
    // CodeQL js/polynomial-redos flags URL_CANDIDATE for inputs with
    // many '!' repetitions; measured behaviour is linear (the
    // left-boundary lookbehind plus bounded scheme prevent retries
    // inside a run). Pin that so a future pattern change that does
    // backtrack fails here instead of in production.
    const cases = [
      '!'.repeat(100_000),
      `https://example.com/${'!'.repeat(100_000)}`,
      'a!'.repeat(50_000),
      'a/'.repeat(50_000),
    ];
    const started = performance.now();
    for (const input of cases) {
      expect(redactUrlsInText(input).length).toBeGreaterThan(0);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('fingerprinting never throws on throwing getters', () => {
    const hostile = new Error('example failure');
    Object.defineProperty(hostile, 'name', {
      get() {
        throw new Error('no name');
      },
    });
    expect(extractErrorInfo(hostile)).toEqual({ name: 'Error', message: 'example failure' });
    expect(errorFingerprint(hostile)).toMatch(/^[0-9a-f]{16}$/);
    const record: Record<string, unknown> = {};
    Object.defineProperty(record, 'message', {
      get() {
        throw new Error('no message');
      },
    });
    expect(extractErrorInfo(record).message).toBe('Unknown error');
    expect(() => errorFingerprint(record)).not.toThrow();
  });
});
