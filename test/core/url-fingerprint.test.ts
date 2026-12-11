import { describe, expect, it } from 'vitest';

import {
  errorFingerprint,
  normalizeErrorMessage,
  redactStackTrace,
  topStackFrame,
} from '../../src/core/fingerprint.js';
import {
  isIdLikeSegment,
  normalizeUrl,
  normalizeUrlPath,
  stripUrlQueryAndFragment,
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
