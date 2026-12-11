import { SpanStatusCode } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { init } from '../../src/node/index.js';
import {
  anyValueToJs,
  attributesToObject,
  type ConsoleCapture,
  captureConsole,
  type FakeUpstream,
  isolateEnv,
  resetInstance,
  restoreEnv,
  startFakeUpstream,
} from './helpers.js';

describe('node/redaction-export', () => {
  let consoleCapture: ConsoleCapture;
  let upstream: FakeUpstream | undefined;

  beforeEach(() => {
    isolateEnv();
    consoleCapture = captureConsole();
  });

  afterEach(async () => {
    await resetInstance();
    consoleCapture.restore();
    restoreEnv();
    await upstream?.close();
    upstream = undefined;
  });

  it('case 2 (server): secrets redacted in spans, logs, messages, URLs, and console', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });

    await guard.traced(
      'example.operation',
      async () => {
        guard.logger.info('login for person@example.com with Bearer abc.def.ghi', {
          'api-key': 'secret-api-key',
          authToken: 'secret-auth-token',
          'session.id': 'session-123',
          'session.token': 'secret-session-token',
          'url.full': 'https://example.com/reset?token=secret-query#frag',
          nested: { password: 'secret-nested', keep: 'visible' },
        });
      },
      {
        attributes: {
          authorization: 'Bearer secret-span-token',
          'user.email': 'person@example.com',
          'http.route': '/users/[id]',
        },
      },
    );
    await guard.flush();

    const wire = upstream.requests.map((request) => request.rawBody).join('\n');
    for (const secret of [
      'secret-api-key',
      'secret-auth-token',
      'secret-session-token',
      'secret-query',
      'secret-nested',
      'secret-span-token',
      'person@example.com',
      'abc.def.ghi',
    ]) {
      expect(wire, secret).not.toContain(secret);
      expect(consoleCapture.stdout.join(''), secret).not.toContain(secret);
    }
    expect(wire).toContain('[REDACTED]');

    const span = upstream.spans().find((entry) => entry['name'] === 'example.operation');
    const spanAttributes = attributesToObject(span?.['attributes']);
    expect(spanAttributes['authorization']).toBe('[REDACTED]');
    expect(spanAttributes['http.route']).toBe('/users/[id]');

    const log = upstream
      .logs()
      .find((entry) => String(anyValueToJs(entry['body'])).includes('login'));
    expect(log).toBeDefined();
    const logAttributes = attributesToObject(log?.['attributes']);
    expect(logAttributes['api-key']).toBe('[REDACTED]');
    expect(logAttributes['authToken']).toBe('[REDACTED]');
    expect(logAttributes['session.id']).toBe('session-123');
    expect(logAttributes['session.token']).toBe('[REDACTED]');
    expect(logAttributes['url.full']).toBe('https://example.com/reset?[REDACTED]');
    expect(logAttributes['nested']).toEqual({ password: '[REDACTED]', keep: 'visible' });
    // Trace correlation on the wire.
    expect(log?.['traceId']).toBe(span?.['traceId']);
    expect(log?.['spanId']).toBe(span?.['spanId']);
    expect(log?.['severityNumber']).toBe(9);
    expect(guard.diagnostics().redactionsApplied).toBeGreaterThan(0);
  });

  it('escape-hatch telemetry is redacted: late attributes, events, links, status, log body', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    const tracer = guard.otel.tracer('example-library');
    const span = tracer.startSpan('escape.operation', {
      attributes: { 'x-api-key': 'secret-early' },
      links: [
        {
          context: {
            traceId: 'a'.repeat(32),
            spanId: 'b'.repeat(16),
            traceFlags: 1,
          },
          attributes: { token: 'secret-link' },
        },
      ],
    });
    span.setAttribute('password', 'secret-late');
    span.addEvent('example.event', { secret: 'secret-event', keep: 'yes' });
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'failed for person@example.com' });
    span.end();

    guard.otel.logger('example-library').emit({
      severityNumber: 13,
      severityText: 'WARN',
      body: 'token=secret-body-value happened',
      attributes: { cookie: 'secret-cookie' },
    });
    await guard.flush();

    const wire = upstream.requests.map((request) => request.rawBody).join('\n');
    for (const secret of [
      'secret-early',
      'secret-link',
      'secret-late',
      'secret-event',
      'secret-body-value',
      'secret-cookie',
      'person@example.com',
    ]) {
      expect(wire, secret).not.toContain(secret);
    }
    const exported = upstream.spans().find((entry) => entry['name'] === 'escape.operation');
    const attributes = attributesToObject(exported?.['attributes']);
    expect(attributes['x-api-key']).toBe('[REDACTED]');
    expect(attributes['password']).toBe('[REDACTED]');
    const events = exported?.['events'] as Array<Record<string, unknown>>;
    expect(attributesToObject(events[0]?.['attributes'])['keep']).toBe('yes');
    const status = exported?.['status'] as Record<string, unknown>;
    expect(String(status['message'])).not.toContain('person@example.com');
    // Error-status completion also emitted an error log.
    expect(upstream.logs().some((entry) => entry['severityNumber'] === 17)).toBe(true);
  });

  it('attribute caps truncate and count instead of throwing', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
    });
    const attributes: Record<string, string> = {};
    for (let index = 0; index < 140; index += 1) {
      attributes[`example.key${index}`] = 'x'.repeat(5000);
    }
    await guard.traced('example.caps', async () => undefined, { attributes });
    await guard.flush();
    const span = upstream.spans().find((entry) => entry['name'] === 'example.caps');
    const exported = attributesToObject(span?.['attributes']);
    expect(Object.keys(exported).length).toBeLessThanOrEqual(128);
    for (const value of Object.values(exported)) {
      expect(String(value).length).toBeLessThanOrEqual(4096);
    }
    const diagnostics = guard.diagnostics();
    expect(diagnostics.attributesTruncated).toBeGreaterThan(0);
    expect(diagnostics.valuesTruncated).toBeGreaterThan(0);
  });

  it('custom redactor runs after built-ins and cannot reintroduce a secret', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      redactor: {
        redact: (key, value) => {
          if (key === 'example.drop') {
            return undefined;
          }
          if (key === 'example.replace') {
            return 'Bearer reintroduced-secret';
          }
          return value;
        },
      },
    });
    guard.logger.info('custom', {
      'example.drop': 'gone',
      'example.replace': 'original',
      'example.keep': 'kept',
    });
    await guard.flush();
    const wire = upstream.requests.map((request) => request.rawBody).join('\n');
    expect(wire).not.toContain('reintroduced-secret');
    const log = upstream
      .logs()
      .find((entry) => String(anyValueToJs(entry['body'])).includes('custom'));
    const attributes = attributesToObject(log?.['attributes']);
    expect(attributes['example.drop']).toBeUndefined();
    expect(attributes['example.keep']).toBe('kept');
  });

  it('dropped prototype keys do not leak: toString/constructor/__proto__', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      redactor: {
        redact: (key, value) =>
          key === 'toString' || key === 'constructor' || key === '__proto__' ? undefined : value,
      },
    });
    const attributes: Record<string, string> = { 'example.keep': 'kept' };
    Object.defineProperty(attributes, 'toString', {
      value: 'secret-tostring',
      enumerable: true,
    });
    Object.defineProperty(attributes, 'constructor', {
      value: 'secret-constructor',
      enumerable: true,
    });
    Object.defineProperty(attributes, '__proto__', {
      value: 'secret-proto',
      enumerable: true,
    });
    guard.logger.info('prototype keys', attributes);
    await guard.flush();
    const wire = upstream.requests.map((request) => request.rawBody).join('\n');
    for (const secret of ['secret-tostring', 'secret-constructor', 'secret-proto']) {
      expect(wire, secret).not.toContain(secret);
      expect(consoleCapture.stdout.join(''), secret).not.toContain(secret);
    }
    const log = upstream
      .logs()
      .find((entry) => String(anyValueToJs(entry['body'])).includes('prototype'));
    const exported = attributesToObject(log?.['attributes']);
    expect(exported['example.keep']).toBe('kept');
    expect(Object.hasOwn(exported, 'toString')).toBe(false);
    expect(Object.hasOwn(exported, 'constructor')).toBe(false);
    expect(Object.hasOwn(exported, '__proto__')).toBe(false);
  });

  it('redactEmail false is the explicit opt-out', async () => {
    upstream = await startFakeUpstream();
    const guard = init({
      serviceName: 'example-service',
      endpoint: upstream.url,
      shutdownSignals: false,
      redactEmail: false,
    });
    guard.logger.info('mail person@example.com');
    await guard.flush();
    const wire = upstream.requests.map((request) => request.rawBody).join('\n');
    expect(wire).toContain('person@example.com');
  });
});
