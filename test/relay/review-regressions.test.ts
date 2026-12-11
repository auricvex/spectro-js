import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRelayHandler } from '../../src/relay/index.js';
import {
  attrMap,
  FakeUpstream,
  firstResource,
  firstSpan,
  type JsonRecord,
  makeHandler,
  relayRequest,
  SESSION_ID,
  stringAttr,
  TRUSTED_ORIGIN,
  tracesPayload,
  UPSTREAM,
} from './helpers.js';

describe('relay review regressions', () => {
  let upstream: FakeUpstream;

  beforeEach(() => {
    upstream = new FakeUpstream();
    upstream.install();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('identity key case/separator variants are stripped; session.id canonicalized', async () => {
    const handler = makeHandler();
    const payload = tracesPayload({
      attributes: [
        stringAttr('User.Id', 'victim'),
        stringAttr('user_id', 'victim'),
        stringAttr('Service.Name', 'forged'),
        stringAttr('spectro.relay.subject-id', 'forged'),
        stringAttr('Session.Id', SESSION_ID),
        stringAttr('http.route', '/users/[id]'),
      ],
    });
    const response = await handler(relayRequest('traces', payload));
    expect(response.status).toBe(202);
    expect(upstream.last.body).not.toContain('victim');
    expect(upstream.last.body).not.toContain('forged');
    const attrs = attrMap(firstSpan(upstream.lastJson())['attributes']);
    expect(attrs.get('session.id')).toEqual({ stringValue: SESSION_ID });
    expect(attrs.has('Session.Id')).toBe(false);
  });

  it('attribute keys carrying secrets are dropped, nested included', async () => {
    const handler = makeHandler();
    const payload = tracesPayload({
      attributes: [
        stringAttr('person@example.com', 'x'),
        stringAttr('token=example-secret', 'y'),
        {
          key: 'nested',
          value: {
            kvlistValue: {
              values: [stringAttr('other@example.com', 'z'), stringAttr('safe', 'kept')],
            },
          },
        },
        stringAttr('safe', 'kept'),
      ],
    });
    const response = await handler(relayRequest('traces', payload));
    expect(response.status).toBe(202);
    expect(upstream.last.body).not.toContain('person@example.com');
    expect(upstream.last.body).not.toContain('example-secret');
    expect(upstream.last.body).not.toContain('other@example.com');
    expect(upstream.last.body).toContain('kept');
  });

  it('bytesValue cannot exfiltrate base64 past redaction', async () => {
    const handler = makeHandler();
    const secret = Buffer.from('example-secret-value').toString('base64');
    const payload = tracesPayload({
      attributes: [{ key: 'blob', value: { bytesValue: secret } }],
    });
    const response = await handler(relayRequest('traces', payload));
    expect(response.status).toBe(202);
    expect(upstream.last.body).not.toContain(secret);
    expect(attrMap(firstSpan(upstream.lastJson())['attributes']).get('blob')).toEqual({
      stringValue: '[REDACTED]',
    });
  });

  it('enum names cannot reach Object.prototype members', async () => {
    const handler = makeHandler();
    for (const kind of ['constructor', 'toString', '__proto__']) {
      const response = await handler(relayRequest('traces', tracesPayload({ kind })));
      expect(response.status).toBe(400);
    }
    expect(upstream.requests).toHaveLength(0);
  });

  it('kvlist nesting depth cap cannot be reset by alternating lists', async () => {
    const handler = makeHandler();
    let value: JsonRecord = { stringValue: 'deep-value' };
    for (let level = 0; level < 5; level += 1) {
      value = { kvlistValue: { values: [{ key: `level${level}`, value }] } };
    }
    const payload = tracesPayload({ attributes: [{ key: 'nested', value }] });
    const response = await handler(relayRequest('traces', payload));
    expect(response.status).toBe(202);
    expect(upstream.last.body).not.toContain('deep-value');
    expect(upstream.last.body).toContain('[TRUNCATED]');
  });

  it('telemetry.sdk identity is stamped, scope attributes and tracestate dropped', async () => {
    const handler = makeHandler();
    const payload = tracesPayload(
      { traceState: 'vendor=example-state' },
      {
        resourceAttributes: [
          stringAttr('telemetry.sdk.name', 'forged-sdk'),
          stringAttr('telemetry.sdk.version', '9.9.9'),
          stringAttr('telemetry.sdk.language', 'forged-lang'),
        ],
        scopeAttributes: [stringAttr('scope.note', 'kept-note')],
      },
    );
    const response = await handler(relayRequest('traces', payload));
    expect(response.status).toBe(202);
    expect(upstream.last.body).not.toContain('forged');
    expect(upstream.last.body).not.toContain('kept-note');
    expect(upstream.last.body).not.toContain('example-state');
    const resourceAttrs = attrMap(
      (firstResource(upstream.lastJson(), 'traces')['resource'] as JsonRecord)['attributes'],
    );
    expect(resourceAttrs.get('telemetry.sdk.name')).toEqual({ stringValue: 'spectro' });
    expect(resourceAttrs.get('telemetry.sdk.language')).toEqual({ stringValue: 'webjs' });
  });

  it('config rejects cap-disabling limits and duplicate upstream headers', () => {
    const base = {
      upstreamEndpoint: UPSTREAM,
      serviceName: 'example-service',
      trustedOrigin: TRUSTED_ORIGIN,
      allowAnonymous: true,
    };
    expect(() => createRelayHandler({ ...base, limits: { authTimeoutMs: 3_000_000_000 } })).toThrow(
      /authTimeoutMs/,
    );
    expect(() => createRelayHandler({ ...base, limits: { maxWireBytes: 1_000_000_000 } })).toThrow(
      /maxWireBytes/,
    );
    expect(() =>
      createRelayHandler({
        ...base,
        upstreamHeaders: { Authorization: 'Bearer a', authorization: 'Bearer b' },
      }),
    ).toThrow(/duplicate/);
  });
});
