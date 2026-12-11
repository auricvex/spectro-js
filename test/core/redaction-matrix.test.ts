import { describe, expect, it } from 'vitest';

import { cleanAttributes, cleanMetricAttributes } from '../../src/core/attributes.js';
import { DiagnosticsStore } from '../../src/core/diagnostics.js';
import {
  isSensitiveKey,
  redactAttributes,
  redactText,
  redactValue,
  tokenizeKey,
} from '../../src/core/redaction.js';

// Non-negotiable case 2 (core part): a secret in an attribute, a log
// message, a URL query (absolute, relative, embedded), and an email
// address is redacted everywhere; session.id is preserved and
// api-key / x-api-key / authToken redact.
describe('core/redaction-matrix', () => {
  it('redacts secrets by tokenized key, preserving session.id', () => {
    const result = redactAttributes({
      password: 'hunter2',
      'api-key': 'key-1',
      'x-api-key': 'key-2',
      apiKey: 'key-3',
      api_key: 'key-4',
      authToken: 'token-1',
      'session.token': 'token-2',
      sessionToken: 'token-3',
      authorization: 'Bearer abc',
      'http.request.header.cookie': 'session=abc',
      privateKey: 'pem',
      'session.id': 'tab-123',
      author: 'Example Author',
      'service.name': 'example-service',
      count: 3,
    });
    expect(result).toEqual({
      password: '[REDACTED]',
      'api-key': '[REDACTED]',
      'x-api-key': '[REDACTED]',
      apiKey: '[REDACTED]',
      api_key: '[REDACTED]',
      authToken: '[REDACTED]',
      'session.token': '[REDACTED]',
      sessionToken: '[REDACTED]',
      authorization: '[REDACTED]',
      'http.request.header.cookie': '[REDACTED]',
      privateKey: '[REDACTED]',
      'session.id': 'tab-123',
      author: 'Example Author',
      'service.name': 'example-service',
      count: 3,
    });
  });

  it('tokenizes keys on separators and camelCase boundaries', () => {
    expect(tokenizeKey('x-api-key')).toEqual(['x', 'api', 'key']);
    expect(tokenizeKey('authToken')).toEqual(['auth', 'token']);
    expect(tokenizeKey('APIKey')).toEqual(['api', 'key']);
    expect(isSensitiveKey('author')).toBe(false);
    expect(isSensitiveKey('session.id')).toBe(false);
    expect(isSensitiveKey('user.passwordHash')).toBe(true);
  });

  it('redacts value patterns in free text regardless of key', () => {
    expect(redactText('login failed password=hunter2 for user')).toBe(
      'login failed password=[REDACTED] for user',
    );
    expect(redactText('passwd: hunter2, retrying')).toBe('passwd: [REDACTED], retrying');
    expect(redactText('api_key=abc123 secret=xyz')).toBe('api_key=[REDACTED] secret=[REDACTED]');
    expect(redactText('authorization: Bearer abc.def')).toBe('authorization: [REDACTED]');
    expect(redactText('header was Bearer abc123token')).toBe('header was Bearer [REDACTED]');
    expect(redactText('header was Basic dXNlcjpwYXNz')).toBe('header was Basic [REDACTED]');
    expect(redactText('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart seen')).toBe(
      'jwt [REDACTED] seen',
    );
    expect(redactText('{"password": "hunter2"}')).toBe('{"password": [REDACTED]}');
  });

  it('redacts PEM blocks and Luhn-valid card numbers only', () => {
    const pem = 'key:\n-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----\ndone';
    expect(redactText(pem)).toBe('key:\n[REDACTED]\ndone');
    // 4242... is a Luhn-valid test card; the near-miss is not.
    expect(redactText('card 4242 4242 4242 4242 charged')).toBe('card [REDACTED] charged');
    expect(redactText('card 4242-4242-4242-4242 charged')).toBe('card [REDACTED] charged');
    expect(redactText('reference 4242 4242 4242 4241 kept')).toBe(
      'reference 4242 4242 4242 4241 kept',
    );
  });

  it('redacts email by default, with an explicit opt-out', () => {
    expect(redactText('mail user@example.com bounced')).toBe('mail [REDACTED] bounced');
    expect(redactAttributes({ 'user.email': 'user@example.com' })).toEqual({
      'user.email': '[REDACTED]',
    });
    expect(redactText('mail user@example.com', { redactEmail: false })).toBe(
      'mail user@example.com',
    );
  });

  it('strips URL query and fragment: absolute, relative, embedded', () => {
    expect(redactText('GET https://example.com/reset?token=abc#top failed')).toBe(
      'GET https://example.com/reset?[REDACTED] failed',
    );
    expect(redactText('GET /reset?token=abc failed')).toBe('GET /reset?[REDACTED] failed');
    expect(redactText('see https://example.com/x?y=1#z.')).toBe(
      'see https://example.com/x?[REDACTED].',
    );
    expect(redactAttributes({ 'url.full': 'https://example.com/a?b=c' })).toEqual({
      'url.full': 'https://example.com/a?[REDACTED]',
    });
    expect(redactText('path /users/123 loaded')).toBe('path /users/123 loaded');
    expect(redactText('fetch https://user:hunter2@example.com/x failed')).toBe(
      'fetch https://[REDACTED]@example.com/x failed',
    );
  });

  it('walks complex values, redacting nested sensitive keys', () => {
    const result = redactAttributes({
      payload: { user: 'example', password: 'hunter2', nested: [{ token: 'abc' }] },
      list: ['user@example.com', 'plain'],
    });
    expect(result).toEqual({
      payload: { user: 'example', password: '[REDACTED]', nested: [{ token: '[REDACTED]' }] },
      list: ['[REDACTED]', 'plain'],
    });
  });

  it('caps depth, arrays, object keys, strings, and attribute count', () => {
    const diagnostics = new DiagnosticsStore();
    const deep = { a: { a: { a: { a: { a: 'too deep' } } } } };
    expect(redactValue('deep', deep, { diagnostics })).toEqual({
      a: { a: { a: { a: '[TRUNCATED]' } } },
    });

    const bigArray = Array.from({ length: 100 }, (_, index) => index);
    const cappedArray = redactValue('list', bigArray, { diagnostics });
    expect(Array.isArray(cappedArray) && cappedArray.length).toBe(64);

    const bigObject: Record<string, number> = {};
    for (let index = 0; index < 100; index += 1) {
      bigObject[`key${index}`] = index;
    }
    const cappedObject = redactValue('object', bigObject, { diagnostics });
    expect(
      typeof cappedObject === 'object' &&
        cappedObject !== null &&
        !Array.isArray(cappedObject) &&
        Object.keys(cappedObject).length,
    ).toBe(64);

    const longString = redactValue('text', 'x'.repeat(5000), { diagnostics });
    expect(typeof longString === 'string' && longString.length).toBe(4096);
    expect(typeof longString === 'string' && longString.endsWith('[TRUNCATED]')).toBe(true);

    const many: Record<string, number> = {};
    for (let index = 0; index < 200; index += 1) {
      many[`attr${index}`] = index;
    }
    expect(Object.keys(redactAttributes(many, { diagnostics })).length).toBe(128);
    expect(diagnostics.snapshot().attributesTruncated).toBe(72);
    expect(diagnostics.snapshot().valuesTruncated).toBeGreaterThanOrEqual(4);
  });

  it('replaces circular structures and counts every redaction', () => {
    const diagnostics = new DiagnosticsStore();
    const circular: Record<string, unknown> = { name: 'example' };
    circular['self'] = circular;
    expect(redactValue('node', circular, { diagnostics })).toEqual({
      name: 'example',
      self: '[CIRCULAR]',
    });

    redactAttributes({ password: 'x', note: 'mail user@example.com', ok: 'fine' }, { diagnostics });
    expect(diagnostics.snapshot().redactionsApplied).toBe(2);
  });

  it('runs the custom redactor after built-ins; throw drops and counts', () => {
    const diagnostics = new DiagnosticsStore();
    const result = redactAttributes(
      { keep: 'a', drop: 'b', explode: 'c', password: 'hunter2' },
      {
        diagnostics,
        redactor: {
          redact(key, value) {
            if (key === 'drop') {
              return undefined;
            }
            if (key === 'explode') {
              throw new Error('example redactor failure');
            }
            if (key === 'password') {
              // Built-ins already ran: the custom redactor sees only
              // the redacted value, never the secret.
              expect(value).toBe('[REDACTED]');
            }
            return value;
          },
        },
      },
    );
    expect(result).toEqual({ keep: 'a', password: '[REDACTED]' });
    expect(diagnostics.snapshot().redactionErrors).toBe(1);
  });

  it('metric attributes are simple values only', () => {
    const diagnostics = new DiagnosticsStore();
    const result = cleanMetricAttributes(
      {
        'http.route': '/users/[id]',
        'http.response.status_code': 200,
        nested: { a: 1 },
        list: [1, 2],
        nothing: null,
        ratio: Number.NaN,
      },
      { diagnostics },
    );
    expect(result).toEqual({
      'http.route': '/users/[id]',
      'http.response.status_code': 200,
    });
    expect(diagnostics.snapshot().attributesTruncated).toBe(4);

    expect(cleanAttributes({ nested: { a: 1 }, nothing: null })).toEqual({
      nested: { a: 1 },
      nothing: null,
    });
    // Non-plain values record their redacted string form.
    expect(
      cleanAttributes({ when: new Date('2026-12-11T00:00:00Z'), err: new Error('x') }),
    ).toEqual({ when: '2026-12-11T00:00:00.000Z', err: 'Error: x' });
  });
});

describe('core/redaction-review-fixes', () => {
  it('redacts key variants: digit suffixes, compounds, common names', () => {
    for (const key of [
      'token1',
      'password2',
      'apiKey2',
      'clientsecret',
      'accesstoken',
      'authtoken',
      'userpassword',
      'pwd',
      'passphrase',
      'credentials',
      'encryptionKey',
      'signingKey',
      'accessKey',
      'bearer',
      'jwt',
      'otp',
      'user.otpCode',
    ]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
    for (const key of ['author', 'authority', 'tokenizer', 'session.id', 'monkey', 'keyboard']) {
      expect(isSensitiveKey(key), key).toBe(false);
    }
    expect(redactText('pwd=examplevalue token1=examplevalue client_secret=examplevalue')).toBe(
      'pwd=[REDACTED] token1=[REDACTED] client_secret=[REDACTED]',
    );
  });

  it('redacts value edges: unsigned/short JWT, Bearer colon, cards, emails, PGP', () => {
    expect(redactText('jwt eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0. seen')).toBe('jwt [REDACTED] seen');
    expect(redactText('jwt eyJh.eyJi.eyJj seen')).toBe('jwt [REDACTED] seen');
    expect(redactText('header Bearer abc:def123 end')).toBe('header Bearer [REDACTED] end');
    expect(redactText('card x4242424242424242y charged')).toBe('card x[REDACTED]y charged');
    // A Luhn-valid card buried in a 20-digit run redacts the whole run.
    expect(redactText('ref 94242424242424242999 end')).toBe('ref [REDACTED] end');
    expect(redactText('mail user@[127.0.0.1] bounced')).toBe('mail [REDACTED] bounced');
    expect(redactText('mail user@localhost bounced')).toBe('mail [REDACTED] bounced');
    const pgp =
      'key:\n-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc123\n-----END PGP PRIVATE KEY BLOCK-----\ndone';
    expect(redactText(pgp)).toBe('key:\n[REDACTED]\ndone');
    // Documented limit: an unquoted multi-word value redacts only its
    // first word; quoting the value redacts all of it.
    expect(redactText('password: correct horse')).toBe('password: [REDACTED] horse');
    expect(redactText('password: "correct horse"')).toBe('password: [REDACTED]');
  });

  it('never throws: invalid Date and throwing getters fail closed', () => {
    const diagnostics = new DiagnosticsStore();
    expect(redactAttributes({ when: new Date(Number.NaN) }, { diagnostics })).toEqual({
      when: '[REDACTED]',
    });
    expect(diagnostics.snapshot().redactionErrors).toBe(1);

    const hostile: Record<string, unknown> = { ok: 'fine' };
    Object.defineProperty(hostile, 'boom', {
      enumerable: true,
      get() {
        throw new Error('no value');
      },
    });
    expect(redactAttributes(hostile, { diagnostics })).toEqual({ ok: 'fine' });
    expect(diagnostics.snapshot().redactionErrors).toBe(2);

    const nested: Record<string, unknown> = { keep: 1 };
    Object.defineProperty(nested, 'boom', {
      enumerable: true,
      get() {
        throw new Error('no value');
      },
    });
    expect(redactValue('payload', nested, { diagnostics })).toEqual({ keep: 1 });
    expect(diagnostics.snapshot().redactionErrors).toBe(3);

    const list: unknown[] = ['a', 'b'];
    Object.defineProperty(list, '1', {
      get() {
        throw new Error('no item');
      },
    });
    expect(redactValue('list', list, { diagnostics })).toEqual(['a', '[REDACTED]']);
    expect(diagnostics.snapshot().redactionErrors).toBe(4);

    const hostileError = new Error('example');
    Object.defineProperty(hostileError, 'name', {
      get() {
        throw new Error('no name');
      },
    });
    expect(redactAttributes({ err: hostileError }, { diagnostics })).toEqual({
      err: '[REDACTED]',
    });
    expect(diagnostics.snapshot().redactionErrors).toBe(5);
    expect(() => cleanAttributes(hostile)).not.toThrow();
  });

  it('re-runs built-in value rules on custom redactor output', () => {
    const result = redactAttributes(
      { note: 'plain', contact: 'plain', payload: 'plain', link: 'plain' },
      {
        redactor: {
          redact(key) {
            if (key === 'note') {
              return 'header Bearer example-token-value';
            }
            if (key === 'contact') {
              return 'mail user@example.com';
            }
            if (key === 'payload') {
              return { password: 'example-value' };
            }
            return 'https://example.com/reset?code=abc123';
          },
        },
      },
    );
    expect(result).toEqual({
      note: 'header Bearer [REDACTED]',
      contact: 'mail [REDACTED]',
      payload: { password: '[REDACTED]' },
      link: 'https://example.com/reset?[REDACTED]',
    });
  });

  it('counts truncation per dropped item/value, exactly', () => {
    const arrayDiagnostics = new DiagnosticsStore();
    redactValue(
      'list',
      Array.from({ length: 100 }, (_, index) => index),
      { diagnostics: arrayDiagnostics },
    );
    expect(arrayDiagnostics.snapshot().valuesTruncated).toBe(36);

    const objectDiagnostics = new DiagnosticsStore();
    const bigObject: Record<string, number> = {};
    for (let index = 0; index < 100; index += 1) {
      bigObject[`key${index}`] = index;
    }
    redactValue('object', bigObject, { diagnostics: objectDiagnostics });
    expect(objectDiagnostics.snapshot().valuesTruncated).toBe(36);

    const circularDiagnostics = new DiagnosticsStore();
    const circular: Record<string, unknown> = { name: 'example' };
    circular['self'] = circular;
    redactValue('node', circular, { diagnostics: circularDiagnostics });
    expect(circularDiagnostics.snapshot().valuesTruncated).toBe(1);

    const deepDiagnostics = new DiagnosticsStore();
    redactValue(
      'deep',
      { a: { a: { a: { a: { a: 'too deep' } } } } },
      {
        diagnostics: deepDiagnostics,
      },
    );
    expect(deepDiagnostics.snapshot().valuesTruncated).toBe(1);

    const stringDiagnostics = new DiagnosticsStore();
    redactValue('text', 'x'.repeat(5000), { diagnostics: stringDiagnostics });
    expect(stringDiagnostics.snapshot().valuesTruncated).toBe(1);

    const attributeDiagnostics = new DiagnosticsStore();
    const many: Record<string, number> = {};
    for (let index = 0; index < 200; index += 1) {
      many[`attr${index}`] = index;
    }
    redactAttributes(many, { diagnostics: attributeDiagnostics });
    expect(attributeDiagnostics.snapshot().attributesTruncated).toBe(72);
    expect(attributeDiagnostics.snapshot().valuesTruncated).toBe(0);
  });

  it('keeps __proto__ as an own property without polluting prototypes', () => {
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>;
    const result = redactAttributes(parsed);
    expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(true);
    expect(result['a']).toBe(1);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    const nested = redactValue('payload', parsed);
    expect(
      typeof nested === 'object' &&
        nested !== null &&
        Object.prototype.hasOwnProperty.call(nested, '__proto__'),
    ).toBe(true);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});
