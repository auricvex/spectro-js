import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { vi } from 'vitest';

import { clearInstanceRecord } from '../../src/core/lifecycle.js';
import { getNodeInstanceInternals, setCaptureSinkForTests } from '../../src/node/internal.js';

/** Fake OTLP upstream: a local HTTP server capturing OTLP/JSON. */
export interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
  rawBody: string;
}

export interface FakeUpstream {
  url: string;
  requests: CapturedRequest[];
  spans(): Array<Record<string, unknown>>;
  logs(): Array<Record<string, unknown>>;
  metrics(): Array<Record<string, unknown>>;
  resourceAttributes(signal: 'traces' | 'logs' | 'metrics'): Record<string, unknown>;
  close(): Promise<void>;
}

export async function startFakeUpstream(
  respond: (request: CapturedRequest, response: ServerResponse) => void = (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  },
): Promise<FakeUpstream> {
  const requests: CapturedRequest[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        body = {};
      }
      const captured: CapturedRequest = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body,
        rawBody,
      };
      requests.push(captured);
      respond(captured, response);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('fake upstream did not bind');
  }
  const flatten = (
    signal: string,
    resourceKey: string,
    scopeKey: string,
    recordKey: string,
  ): Array<Record<string, unknown>> => {
    const records: Array<Record<string, unknown>> = [];
    for (const request of requests.filter((entry) => entry.url.endsWith(`/v1/${signal}`))) {
      const resources = (request.body[resourceKey] ?? []) as Array<Record<string, unknown>>;
      for (const resource of resources) {
        const scopes = (resource[scopeKey] ?? []) as Array<Record<string, unknown>>;
        for (const scope of scopes) {
          records.push(...((scope[recordKey] ?? []) as Array<Record<string, unknown>>));
        }
      }
    }
    return records;
  };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    spans: () => flatten('traces', 'resourceSpans', 'scopeSpans', 'spans'),
    logs: () => flatten('logs', 'resourceLogs', 'scopeLogs', 'logRecords'),
    metrics: () => flatten('metrics', 'resourceMetrics', 'scopeMetrics', 'metrics'),
    resourceAttributes: (signal) => {
      const resourceKey =
        signal === 'traces'
          ? 'resourceSpans'
          : signal === 'logs'
            ? 'resourceLogs'
            : 'resourceMetrics';
      for (const request of requests.filter((entry) => entry.url.endsWith(`/v1/${signal}`))) {
        const resources = (request.body[resourceKey] ?? []) as Array<Record<string, unknown>>;
        const resource = resources[0]?.['resource'] as Record<string, unknown> | undefined;
        if (resource !== undefined) {
          return attributesToObject(resource['attributes']);
        }
      }
      return {};
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** Convert an OTLP attribute list to a plain object. */
export function attributesToObject(attributes: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!Array.isArray(attributes)) {
    return result;
  }
  for (const entry of attributes as Array<Record<string, unknown>>) {
    const key = entry['key'];
    if (typeof key === 'string') {
      result[key] = anyValueToJs(entry['value']);
    }
  }
  return result;
}

export function anyValueToJs(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  if ('stringValue' in record) {
    return record['stringValue'];
  }
  if ('intValue' in record) {
    return Number(record['intValue']);
  }
  if ('doubleValue' in record) {
    return record['doubleValue'];
  }
  if ('boolValue' in record) {
    return record['boolValue'];
  }
  if ('arrayValue' in record) {
    const array = record['arrayValue'] as Record<string, unknown>;
    return ((array['values'] ?? []) as unknown[]).map(anyValueToJs);
  }
  if ('kvlistValue' in record) {
    const kvlist = record['kvlistValue'] as Record<string, unknown>;
    return attributesToObject(kvlist['values']);
  }
  return undefined;
}

const ENV_KEYS = [
  'OTEL_SERVICE_NAME',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_RESOURCE_ATTRIBUTES',
  'OTEL_TRACES_SAMPLER',
  'OTEL_TRACES_SAMPLER_ARG',
  'OTEL_SDK_DISABLED',
  'OTEL_EXPORTER_OTLP_PROTOCOL',
  'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL',
  'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL',
  'OTEL_EXPORTER_OTLP_METRICS_PROTOCOL',
  'NODE_ENV',
] as const;

let savedEnv: Record<string, string | undefined> = {};

/** Clear every OTEL_* variable spectro reads; restore afterwards. */
export function isolateEnv(): void {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
}

export function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
}

/** Shut down and forget the current instance so a fresh init works. */
export async function resetInstance(): Promise<void> {
  setCaptureSinkForTests(null);
  const internals = getNodeInstanceInternals();
  if (internals !== undefined) {
    await internals.resetForTests();
  } else {
    clearInstanceRecord();
  }
}

export interface ConsoleCapture {
  stdout: string[];
  stderr: string[];
  restore(): void;
}

/** Capture process stdout/stderr writes (spectro console output). */
export function captureConsole(): ConsoleCapture {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return {
    stdout,
    stderr,
    restore: () => {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    },
  };
}
