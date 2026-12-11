import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attrMap,
  FakeUpstream,
  firstLogRecord,
  firstResource,
  firstScope,
  firstSpan,
  type JsonRecord,
  logsPayload,
  makeHandler,
  relayRequest,
  SESSION_ID,
  SPAN_ID,
  stringAttr,
  TRACE_ID,
  tracesPayload,
  UPSTREAM,
} from './helpers.js';

/**
 * relay/canonicalization-adversarial (spec sections 8.5, 12.2 case 4):
 * forged identity at every level, allowlist escapes, duplicate keys,
 * secrets in every free-text position, schema caps, and proof the
 * original body is never forwarded.
 */
describe('relay/canonicalization-adversarial', () => {
  let upstream: FakeUpstream;

  beforeEach(() => {
    upstream = new FakeUpstream();
    upstream.install();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stamps relay identity and strips forged identity at every level', async () => {
    const handler = makeHandler({
      allowAnonymous: false,
      auth: async () => ({ subjectId: 'subject-42' }),
    });
    const payload = tracesPayload(
      {
        attributes: [
          stringAttr('user.id', 'victim'),
          stringAttr('service.name', 'forged-service'),
          stringAttr('service.version', '0.0.1'),
          stringAttr('spectro.relay.subject_id', 'forged-subject'),
          stringAttr('session.id', SESSION_ID.toUpperCase()),
          stringAttr('http.route', '/users/[id]'),
        ],
        events: [
          {
            timeUnixNano: '1700000000500000000',
            name: 'click',
            attributes: [stringAttr('user.id', 'victim'), stringAttr('service.name', 'x')],
          },
        ],
        links: [
          {
            traceId: TRACE_ID,
            spanId: SPAN_ID,
            attributes: [
              stringAttr('user.id', 'victim'),
              stringAttr('spectro.relay.subject_id', 'forged'),
            ],
          },
        ],
      },
      {
        resourceAttributes: [
          stringAttr('service.name', 'forged-service'),
          stringAttr('service.namespace', 'forged-namespace'),
          stringAttr('deployment.environment.name', 'forged-env'),
          stringAttr('spectro.release', 'forged-release'),
          stringAttr('host.name', 'internal-host'),
          stringAttr('cloud.provider', 'example-cloud'),
          stringAttr('browser.name', 'ExampleBrowser'),
          stringAttr('user.id', 'victim'),
        ],
        scopeAttributes: [
          stringAttr('user.id', 'victim'),
          stringAttr('service.name', 'forged'),
          stringAttr('scope.note', 'kept'),
        ],
      },
    );
    const response = await handler(relayRequest('traces', payload));
    expect(response.status).toBe(202);
    expect(upstream.last.url).toBe(`${UPSTREAM}/v1/traces`);

    const forwarded = upstream.lastJson();
    const resourceAttrs = attrMap(
      (firstResource(forwarded, 'traces')['resource'] as JsonRecord)['attributes'],
    );
    expect(resourceAttrs.get('service.name')).toEqual({ stringValue: 'example-service' });
    expect(resourceAttrs.get('service.version')).toEqual({ stringValue: '1.2.3' });
    expect(resourceAttrs.get('spectro.release')).toEqual({ stringValue: '1.2.3' });
    expect(resourceAttrs.get('deployment.environment.name')).toEqual({
      stringValue: 'production',
    });
    expect(resourceAttrs.get('spectro.relay.subject_id')).toEqual({
      stringValue: 'subject-42',
    });
    expect(resourceAttrs.get('browser.name')).toEqual({ stringValue: 'ExampleBrowser' });
    expect(resourceAttrs.has('host.name')).toBe(false);
    expect(resourceAttrs.has('cloud.provider')).toBe(false);
    expect(resourceAttrs.has('service.namespace')).toBe(false);
    expect(resourceAttrs.has('user.id')).toBe(false);

    const scope = firstScope(forwarded, 'traces')['scope'] as JsonRecord;
    expect(scope['name']).toBe('@auricvex/spectro');
    expect(scope['version']).not.toBe('9.9.9');
    const scopeAttrs = attrMap(scope['attributes']);
    expect(scopeAttrs.has('user.id')).toBe(false);
    expect(scopeAttrs.has('service.name')).toBe(false);
    // Scope attributes are dropped entirely, never forwarded.
    expect(scopeAttrs.size).toBe(0);

    const span = firstSpan(forwarded);
    const spanAttrs = attrMap(span['attributes']);
    expect(spanAttrs.has('user.id')).toBe(false);
    expect(spanAttrs.has('service.name')).toBe(false);
    expect(spanAttrs.has('spectro.relay.subject_id')).toBe(false);
    expect(spanAttrs.get('session.id')).toEqual({ stringValue: SESSION_ID });
    expect(spanAttrs.get('http.route')).toEqual({ stringValue: '/users/[id]' });

    const event = (span['events'] as JsonRecord[])[0] as JsonRecord;
    expect(attrMap(event['attributes']).size).toBe(0);
    const link = (span['links'] as JsonRecord[])[0] as JsonRecord;
    expect(attrMap(link['attributes']).size).toBe(0);
    expect(upstream.last.body).not.toContain('victim');
    expect(upstream.last.body).not.toContain('forged');
  });

  it('drops malformed session.id, keeps a well-formed UUID', async () => {
    const handler = makeHandler();
    const bad = tracesPayload({
      attributes: [stringAttr('session.id', 'not-a-uuid'), stringAttr('a', 'b')],
    });
    expect((await handler(relayRequest('traces', bad))).status).toBe(202);
    const attrs = attrMap(firstSpan(upstream.lastJson())['attributes']);
    expect(attrs.has('session.id')).toBe(false);
    expect(attrs.get('a')).toEqual({ stringValue: 'b' });
  });

  it('redacts secrets in attributes, nested values, events, links, status, body', async () => {
    const handler = makeHandler();
    const secret = 'super-secret-value';
    const payload = tracesPayload({
      name: 'reset for user@example.com',
      attributes: [
        stringAttr('api-key', secret),
        stringAttr('note', `Bearer ${secret}`),
        stringAttr('url.full', 'https://example.com/reset?token=abc123'),
        {
          key: 'nested',
          value: {
            kvlistValue: {
              values: [
                stringAttr('password', secret),
                stringAttr('user.id', 'victim'),
                {
                  key: 'deep',
                  value: {
                    arrayValue: {
                      values: [{ stringValue: `mail user@example.com token=${secret}` }],
                    },
                  },
                },
              ],
            },
          },
        },
      ],
      events: [
        {
          timeUnixNano: '1700000000500000000',
          name: 'exception',
          attributes: [stringAttr('exception.message', `failed password=${secret}`)],
        },
      ],
      links: [
        {
          traceId: TRACE_ID,
          spanId: SPAN_ID,
          attributes: [stringAttr('authToken', secret)],
        },
      ],
      status: { code: 2, message: `boom token=${secret} for user@example.com` },
    });
    expect((await handler(relayRequest('traces', payload))).status).toBe(202);
    expect(upstream.last.body).not.toContain(secret);
    expect(upstream.last.body).not.toContain('user@example.com');
    expect(upstream.last.body).not.toContain('abc123');
    expect(upstream.last.body).not.toContain('victim');
    expect(upstream.last.body).toContain('[REDACTED]');
    const span = firstSpan(upstream.lastJson());
    expect((span['status'] as JsonRecord)['code']).toBe(2);

    const logs = logsPayload({
      body: { stringValue: `login user@example.com password=${secret}` },
      attributes: [stringAttr('cookie', secret)],
    });
    expect((await handler(relayRequest('logs', logs))).status).toBe(202);
    expect(upstream.last.url).toBe(`${UPSTREAM}/v1/logs`);
    expect(upstream.last.body).not.toContain(secret);
    expect(upstream.last.body).not.toContain('user@example.com');
    const record = firstLogRecord(upstream.lastJson());
    expect((record['body'] as JsonRecord)['stringValue']).toContain('[REDACTED]');
    expect(handler.diagnostics().redactionsApplied).toBeGreaterThan(0);
  });

  it('never forwards the original body byte-for-byte; unknown fields drop', async () => {
    const handler = makeHandler();
    const payload = tracesPayload({ unknownSpanField: 'drop-me' });
    (payload as JsonRecord)['unknownTopLevel'] = 'drop-me-too';
    const original = JSON.stringify(payload, null, 4);
    const response = await handler(relayRequest('traces', original));
    expect(response.status).toBe(202);
    expect(upstream.last.body).not.toBe(original);
    expect(upstream.last.body).not.toContain('drop-me');
    expect(upstream.last.body).not.toContain('\n');
  });

  it('rejects duplicate attribute keys after identity stripping', async () => {
    const handler = makeHandler();
    const duplicate = tracesPayload({
      attributes: [stringAttr('http.route', '/a'), stringAttr('http.route', '/b')],
    });
    const response = await handler(relayRequest('traces', duplicate));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'duplicate_attribute_keys' });
    expect(upstream.requests).toHaveLength(0);

    // Duplicates that identity stripping removes are not ambiguity.
    const strippedDuplicates = tracesPayload({
      attributes: [stringAttr('user.id', 'a'), stringAttr('user.id', 'b')],
    });
    expect((await handler(relayRequest('traces', strippedDuplicates))).status).toBe(202);

    const nestedDuplicate = tracesPayload({
      attributes: [
        {
          key: 'nested',
          value: { kvlistValue: { values: [stringAttr('x', '1'), stringAttr('x', '2')] } },
        },
      ],
    });
    expect((await handler(relayRequest('traces', nestedDuplicate))).status).toBe(400);
  });

  it('enforces schema caps: depth, counts, key length, types', async () => {
    const handler = makeHandler({ limits: { maxRecordsPerRequest: 2 } });
    const cases: { name: string; payload: unknown; status: number }[] = [
      {
        name: 'too many resource entries',
        payload: { resourceSpans: Array.from({ length: 17 }, () => ({})) },
        status: 400,
      },
      {
        name: 'too many scope entries',
        payload: {
          resourceSpans: [{ scopeSpans: Array.from({ length: 65 }, () => ({ spans: [] })) }],
        },
        status: 400,
      },
      {
        name: 'too many attributes',
        payload: tracesPayload({
          attributes: Array.from({ length: 129 }, (_, i) => stringAttr(`k${i}`, 'v')),
        }),
        status: 400,
      },
      {
        name: 'attribute key too long',
        payload: tracesPayload({ attributes: [stringAttr('k'.repeat(257), 'v')] }),
        status: 400,
      },
      {
        name: 'too many events',
        payload: tracesPayload({
          events: Array.from({ length: 129 }, () => ({
            timeUnixNano: '1700000000000000000',
            name: 'e',
          })),
        }),
        status: 400,
      },
      {
        name: 'record cap',
        payload: tracesPayload(
          {},
          {
            extraSpans: [
              {
                traceId: TRACE_ID,
                spanId: SPAN_ID,
                name: 'two',
                startTimeUnixNano: '1700000000000000000',
                endTimeUnixNano: '1700000000000000000',
              },
              {
                traceId: TRACE_ID,
                spanId: SPAN_ID,
                name: 'three',
                startTimeUnixNano: '1700000000000000000',
                endTimeUnixNano: '1700000000000000000',
              },
            ],
          },
        ),
        status: 413,
      },
      {
        name: 'bad trace id',
        payload: tracesPayload({ traceId: 'not-hex' }),
        status: 400,
      },
      {
        name: 'zero span id',
        payload: tracesPayload({ spanId: '0000000000000000' }),
        status: 400,
      },
      {
        name: 'numeric timestamp',
        payload: tracesPayload({ startTimeUnixNano: 1700000000000000000 }),
        status: 400,
      },
      {
        name: 'wrong signal shape',
        payload: logsPayload(),
        status: 400,
      },
      {
        name: 'multiple AnyValue variants',
        payload: tracesPayload({
          attributes: [{ key: 'x', value: { stringValue: 'a', intValue: '1' } }],
        }),
        status: 400,
      },
      {
        name: 'oversized bytesValue',
        payload: tracesPayload({
          attributes: [{ key: 'x', value: { bytesValue: 'QUJD'.repeat(3000) } }],
        }),
        status: 400,
      },
    ];
    for (const testCase of cases) {
      const before = upstream.requests.length;
      const response = await handler(relayRequest('traces', testCase.payload));
      expect(response.status, testCase.name).toBe(testCase.status);
      expect(upstream.requests.length, testCase.name).toBe(before);
    }

    const deep = `{"resourceSpans":${'['.repeat(40)}${']'.repeat(40)}}`;
    expect((await handler(relayRequest('traces', deep))).status).toBe(400);
    expect((await handler(relayRequest('traces', 'not json'))).status).toBe(400);
    expect((await handler(relayRequest('traces', ''))).status).toBe(400);
  });

  it('truncates long strings and deep nesting, counted in diagnostics', async () => {
    const handler = makeHandler();
    const payload = tracesPayload({
      name: 'n'.repeat(9000),
      attributes: [
        stringAttr('long', 'x'.repeat(9000)),
        {
          key: 'deep',
          value: {
            arrayValue: {
              values: [
                {
                  arrayValue: {
                    values: [
                      {
                        arrayValue: {
                          values: [
                            {
                              arrayValue: {
                                values: [{ arrayValue: { values: [{ stringValue: 'bottom' }] } }],
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      ],
    });
    expect((await handler(relayRequest('traces', payload))).status).toBe(202);
    const span = firstSpan(upstream.lastJson());
    expect(String(span['name']).length).toBeLessThanOrEqual(8192);
    const attrs = attrMap(span['attributes']);
    expect(String(attrs.get('long')?.['stringValue']).length).toBeLessThanOrEqual(4096);
    expect(upstream.last.body).toContain('[TRUNCATED]');
    expect(upstream.last.body).not.toContain('bottom');
    expect(handler.diagnostics().valuesTruncated).toBeGreaterThan(0);
  });

  it('preserves typed values: int, double, bool, arrays; bytes are redacted', async () => {
    const handler = makeHandler();
    const payload = tracesPayload({
      attributes: [
        { key: 'count', value: { intValue: '9007199254740993' } },
        { key: 'ratio', value: { doubleValue: 0.5 } },
        { key: 'ok', value: { boolValue: true } },
        { key: 'blob', value: { bytesValue: 'QUJD' } },
        { key: 'tags', value: { arrayValue: { values: [{ stringValue: 'a' }] } } },
        { key: 'empty', value: {} },
      ],
    });
    expect((await handler(relayRequest('traces', payload))).status).toBe(202);
    const attrs = attrMap(firstSpan(upstream.lastJson())['attributes']);
    expect(attrs.get('count')).toEqual({ intValue: '9007199254740993' });
    expect(attrs.get('ratio')).toEqual({ doubleValue: 0.5 });
    expect(attrs.get('ok')).toEqual({ boolValue: true });
    // Opaque bytes are replaced, never forwarded (redaction bypass).
    expect(attrs.get('blob')).toEqual({ stringValue: '[REDACTED]' });
    expect(attrs.get('empty')).toEqual({});
  });

  it('never forwards client Authorization or Cookie; upstream headers only', async () => {
    const handler = makeHandler();
    const response = await handler(
      relayRequest('traces', tracesPayload(), {
        headers: {
          authorization: 'Bearer client-secret',
          cookie: 'session=client-cookie',
        },
      }),
    );
    expect(response.status).toBe(202);
    expect(upstream.last.headers.get('authorization')).toBe('Bearer upstream-secret');
    expect(upstream.last.headers.get('cookie')).toBeNull();
    expect(upstream.last.headers.get('content-type')).toBe('application/json');
    expect(upstream.last.redirect).toBe('manual');
    expect(JSON.stringify([...upstream.last.headers.entries()])).not.toContain('client-');
  });

  it('strips identity from log records and nested log bodies', async () => {
    const handler = makeHandler();
    const payload = logsPayload(
      {
        body: {
          kvlistValue: {
            values: [stringAttr('user.id', 'victim'), stringAttr('note', 'kept')],
          },
        },
        attributes: [
          stringAttr('user.id', 'victim'),
          stringAttr('service.name', 'forged'),
          stringAttr('event.name', 'navigation'),
        ],
      },
      { resourceAttributes: [stringAttr('service.name', 'forged')] },
    );
    expect((await handler(relayRequest('logs', payload))).status).toBe(202);
    expect(upstream.last.body).not.toContain('victim');
    expect(upstream.last.body).not.toContain('forged');
    expect(upstream.last.body).toContain('kept');
    const record = firstLogRecord(upstream.lastJson());
    expect(attrMap(record['attributes']).has('user.id')).toBe(false);
  });

  it('duplicate allowlisted resource keys 400; stripped duplicates pass', async () => {
    const handler = makeHandler();
    const duplicate = tracesPayload(
      {},
      {
        resourceAttributes: [stringAttr('browser.name', 'A'), stringAttr('browser.name', 'B')],
      },
    );
    expect((await handler(relayRequest('traces', duplicate))).status).toBe(400);
    const stripped = tracesPayload(
      {},
      {
        resourceAttributes: [stringAttr('host.name', 'a'), stringAttr('host.name', 'b')],
      },
    );
    expect((await handler(relayRequest('traces', stripped))).status).toBe(202);
  });

  it('a __proto__ attribute key cannot pollute prototypes', async () => {
    const handler = makeHandler();
    const payload = tracesPayload({
      attributes: [
        stringAttr('__proto__', 'polluted'),
        {
          key: 'nested',
          value: {
            kvlistValue: { values: [stringAttr('__proto__', 'polluted')] },
          },
        },
      ],
    });
    expect((await handler(relayRequest('traces', payload))).status).toBe(202);
    expect(({} as JsonRecord)['polluted']).toBeUndefined();
    expect(upstream.last.body).toContain('__proto__');
  });

  it('total attribute cap bounds canonicalization work', async () => {
    const handler = makeHandler({
      limits: {
        maxWireBytes: 5_000_000,
        maxDecompressedBytes: 5_000_000,
        maxRecordsPerRequest: 1000,
      },
    });
    const span = (index: number): JsonRecord => ({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      name: `span-${index}`,
      startTimeUnixNano: '1700000000000000000',
      endTimeUnixNano: '1700000000000000000',
      attributes: Array.from({ length: 128 }, (_, i) => stringAttr(`k${i}`, 'v')),
    });
    const payload = {
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [{ scope: {}, spans: Array.from({ length: 160 }, (_, i) => span(i)) }],
        },
      ],
    };
    const response = await handler(relayRequest('traces', payload));
    expect(response.status).toBe(400);
    expect(upstream.requests).toHaveLength(0);
  });

  it('empty payload forwards canonical empty; enum names canonicalize', async () => {
    const handler = makeHandler();
    expect((await handler(relayRequest('traces', { resourceSpans: [] }))).status).toBe(202);
    expect(upstream.last.body).toBe('{"resourceSpans":[]}');

    const enums = tracesPayload({
      kind: 'SPAN_KIND_CLIENT',
      status: { code: 'STATUS_CODE_ERROR', message: 'boom' },
    });
    expect((await handler(relayRequest('traces', enums))).status).toBe(202);
    const span = firstSpan(upstream.lastJson());
    expect(span['kind']).toBe(3);
    expect((span['status'] as JsonRecord)['code']).toBe(2);
  });
});
