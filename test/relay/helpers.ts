import { vi } from 'vitest';

import { createRelayHandler, type RelayHandler, type RelayOptions } from '../../src/relay/index.js';

export const TRUSTED_ORIGIN = 'https://example.com';
export const UPSTREAM = 'https://upstream.example.com/otel';
export const TRACE_ID = '0123456789abcdef0123456789abcdef';
export const SPAN_ID = '0123456789abcdef';
export const SESSION_ID = '123e4567-e89b-12d3-a456-426614174000';

export type JsonRecord = Record<string, unknown>;

export interface CapturedUpstreamRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  redirect: string | undefined;
}

/** Fake upstream: captures every forwarded request, replies as told. */
export class FakeUpstream {
  readonly requests: CapturedUpstreamRequest[] = [];
  responder: (request: CapturedUpstreamRequest) => Response | Promise<Response> = () =>
    new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

  install(): void {
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const captured: CapturedUpstreamRequest = {
        url: String(input),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : '',
        redirect: init?.redirect,
      };
      this.requests.push(captured);
      return this.responder(captured);
    });
  }

  get last(): CapturedUpstreamRequest {
    const request = this.requests[this.requests.length - 1];
    if (request === undefined) {
      throw new Error('fake upstream received no requests');
    }
    return request;
  }

  lastJson(): JsonRecord {
    return JSON.parse(this.last.body) as JsonRecord;
  }
}

export function makeHandler(overrides: Partial<RelayOptions> = {}): RelayHandler {
  return createRelayHandler({
    upstreamEndpoint: UPSTREAM,
    upstreamHeaders: { authorization: 'Bearer upstream-secret' },
    serviceName: 'example-service',
    environment: 'production',
    release: '1.2.3',
    trustedOrigin: TRUSTED_ORIGIN,
    allowAnonymous: true,
    getClientAddress: () => '203.0.113.10',
    ...overrides,
  });
}

export function stringAttr(key: string, value: string): JsonRecord {
  return { key, value: { stringValue: value } };
}

export function tracesPayload(
  span: JsonRecord = {},
  options: {
    resourceAttributes?: JsonRecord[];
    scopeAttributes?: JsonRecord[];
    scope?: JsonRecord;
    extraSpans?: JsonRecord[];
  } = {},
): JsonRecord {
  return {
    resourceSpans: [
      {
        resource: { attributes: options.resourceAttributes ?? [] },
        scopeSpans: [
          {
            scope: {
              ...(options.scope ?? { name: 'client-scope', version: '9.9.9' }),
              ...(options.scopeAttributes !== undefined
                ? { attributes: options.scopeAttributes }
                : {}),
            },
            spans: [
              {
                traceId: TRACE_ID,
                spanId: SPAN_ID,
                name: 'GET /users/[id]',
                kind: 3,
                startTimeUnixNano: '1700000000000000000',
                endTimeUnixNano: '1700000001000000000',
                attributes: [stringAttr('http.route', '/users/[id]')],
                ...span,
              },
              ...(options.extraSpans ?? []),
            ],
          },
        ],
      },
    ],
  };
}

export function logsPayload(
  record: JsonRecord = {},
  options: { resourceAttributes?: JsonRecord[] } = {},
): JsonRecord {
  return {
    resourceLogs: [
      {
        resource: { attributes: options.resourceAttributes ?? [] },
        scopeLogs: [
          {
            scope: { name: 'client-scope', version: '9.9.9' },
            logRecords: [
              {
                timeUnixNano: '1700000000000000000',
                severityNumber: 9,
                severityText: 'INFO',
                body: { stringValue: 'hello' },
                attributes: [stringAttr('event.name', 'navigation')],
                ...record,
              },
            ],
          },
        ],
      },
    ],
  };
}

export interface RelayRequestOptions {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  omitHeaders?: string[];
  body?: string | Uint8Array | ReadableStream<Uint8Array>;
}

export function relayRequest(
  signal: 'traces' | 'logs',
  payload: unknown,
  options: RelayRequestOptions = {},
): Request {
  const headers: Record<string, string> = {
    origin: TRUSTED_ORIGIN,
    'content-type': 'application/json',
    'x-spectro-client': '1',
    ...options.headers,
  };
  for (const name of options.omitHeaders ?? []) {
    delete headers[name];
  }
  const body = options.body ?? (typeof payload === 'string' ? payload : JSON.stringify(payload));
  const init: RequestInit & { duplex?: string } = {
    method: options.method ?? 'POST',
    headers,
  };
  if (options.method !== 'GET' && options.method !== 'HEAD') {
    init.body = body as BodyInit;
  }
  if (body instanceof ReadableStream) {
    init.duplex = 'half';
  }
  return new Request(`https://example.com/__spectro/v1/${signal}${options.path ?? ''}`, init);
}

/** Attribute list -> key -> AnyValue record, for assertions. */
export function attrMap(attributes: unknown): Map<string, JsonRecord> {
  const result = new Map<string, JsonRecord>();
  if (!Array.isArray(attributes)) {
    return result;
  }
  for (const entry of attributes as JsonRecord[]) {
    result.set(String(entry['key']), entry['value'] as JsonRecord);
  }
  return result;
}

export function firstResource(payload: JsonRecord, signal: 'traces' | 'logs'): JsonRecord {
  const entries = payload[signal === 'traces' ? 'resourceSpans' : 'resourceLogs'] as JsonRecord[];
  return entries[0] as JsonRecord;
}

export function firstScope(payload: JsonRecord, signal: 'traces' | 'logs'): JsonRecord {
  const scopes = firstResource(payload, signal)[
    signal === 'traces' ? 'scopeSpans' : 'scopeLogs'
  ] as JsonRecord[];
  return scopes[0] as JsonRecord;
}

export function firstSpan(payload: JsonRecord): JsonRecord {
  return (firstScope(payload, 'traces')['spans'] as JsonRecord[])[0] as JsonRecord;
}

export function firstLogRecord(payload: JsonRecord): JsonRecord {
  return (firstScope(payload, 'logs')['logRecords'] as JsonRecord[])[0] as JsonRecord;
}

export async function gzipBytes(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
