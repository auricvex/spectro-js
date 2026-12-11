import type { ClientRequest, Agent as HttpAgent } from 'node:http';
import { type ExportResult, ExportResultCode } from '@opentelemetry/core';
import { type Resource, resourceFromAttributes } from '@opentelemetry/resources';
import type { LogRecordExporter, ReadWriteLogRecord } from '@opentelemetry/sdk-logs';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import {
  cleanMetricAttributes,
  filterResourceAttributes,
  SERVER_RESOURCE_ATTRIBUTE_ALLOWLIST,
} from '../core/attributes.js';
import type { WarnFn } from '../core/config.js';
import type { DiagnosticsStore } from '../core/diagnostics.js';
import type { RedactionOptions } from '../core/redaction.js';
import type { ResolvedNodeConfig } from './config.js';
import { getCaptureSink } from './internal.js';

/** spectro version reported in resource/scope attributes. */
export const SPECTRO_VERSION = '0.1.0';

/**
 * Build the resource from the allowlist only (spec 6.6): service
 * identity from resolved config always wins over user/env resource
 * attributes, hostname/process/container/cloud identity never
 * survives, and dropped keys warn once naming the keys.
 */
export function buildResource(
  config: ResolvedNodeConfig,
  redaction: RedactionOptions,
  warn: WarnFn,
): Resource {
  const { attributes, droppedKeys } = filterResourceAttributes(
    config.resourceAttributes as Record<string, unknown>,
    SERVER_RESOURCE_ATTRIBUTE_ALLOWLIST,
    redaction,
  );
  if (droppedKeys.length > 0 && config.environment !== 'production') {
    warn(
      `spectro: resource attributes outside the allowlist were dropped: ${droppedKeys.join(', ')}`,
    );
  }
  const merged: Record<string, unknown> = {
    ...attributes,
    'service.name': config.serviceName,
    'telemetry.sdk.name': 'spectro',
    'telemetry.sdk.version': SPECTRO_VERSION,
    'telemetry.sdk.language': 'nodejs',
    'process.runtime.name': 'nodejs',
    'process.runtime.version': process.version,
  };
  if (config.release !== undefined) {
    merged['service.version'] = config.release;
    merged['spectro.release'] = config.release;
  }
  if (config.environment !== undefined) {
    merged['deployment.environment.name'] = config.environment;
  }
  // Resource attributes are simple values only.
  const simple = cleanMetricAttributes(merged, redaction);
  return resourceFromAttributes(simple as Record<string, string | number | boolean>);
}

/**
 * Transport hook counting export attempts/failures per HTTP request
 * (spec section 4.6: retries count separately). The stock OTLP
 * exporter retries internally (429/502/503/504 and network errors)
 * with no configuration to disable it and no per-attempt callback,
 * so spectro counts at the transport it does control: a custom
 * HTTP agent whose `addRequest` runs once per attempt, retries
 * included. An attempt fails when the response status is above
 * 299, or the request errors/closes without a success response
 * (network failure, exporter timeout destroying the request).
 * Exactly one failure is counted per failed attempt.
 */
export function createCountingAgentFactory(
  diagnostics: DiagnosticsStore,
): (protocol: string) => Promise<HttpAgent> {
  return async (protocol: string): Promise<HttpAgent> => {
    const mod = protocol === 'https:' ? await import('node:https') : await import('node:http');
    // Preserve the exporter's default proxy-from-environment agent
    // behaviour (Node >= 22.21 / 24.5) that a custom factory would
    // otherwise replace.
    const proxyEnv = {
      HTTP_PROXY: process.env['HTTP_PROXY'],
      HTTPS_PROXY: process.env['HTTPS_PROXY'],
      NO_PROXY: process.env['NO_PROXY'],
      http_proxy: process.env['http_proxy'],
      https_proxy: process.env['https_proxy'],
      no_proxy: process.env['no_proxy'],
    };
    // addRequest is the agent entry point Node calls per request;
    // it is not in the public Agent type surface.
    interface AgentWithAddRequest extends HttpAgent {
      addRequest(request: ClientRequest, options: never): void;
    }
    const AgentBase = mod.Agent as unknown as new (
      options?: ConstructorParameters<typeof HttpAgent>[0],
    ) => AgentWithAddRequest;
    class CountingAgent extends AgentBase {
      override addRequest(request: ClientRequest, options: never): void {
        diagnostics.increment('exportAttempts');
        let settled = false;
        const fail = (): void => {
          if (!settled) {
            settled = true;
            diagnostics.increment('exportFailures');
          }
        };
        request.once('response', (response) => {
          if ((response.statusCode ?? 0) > 299) {
            fail();
          } else {
            settled = true;
          }
        });
        request.once('error', fail);
        request.once('close', fail);
        super.addRequest(request, options);
      }
    }
    return new CountingAgent({
      keepAlive: true,
      proxyEnv,
    } as ConstructorParameters<typeof HttpAgent>[0]);
  };
}

type BatchExporter<T> = {
  export: (items: T[], callback: (result: ExportResult) => void) => void;
  shutdown: () => Promise<void>;
  forceFlush?: () => Promise<void>;
};

/**
 * Adapt an OTLP exporter (or its absence in console-only mode) to
 * the queue's export callback: count attempts/failures/dropped
 * records, sanitize lastExportError, and copy batches to the test
 * capture sink when one is registered. Always resolves.
 */
export function createBatchExport<T>(
  kind: 'spans' | 'logs',
  exporter: BatchExporter<T> | undefined,
  diagnostics: DiagnosticsStore,
  countDiscards = false,
): (batch: T[]) => Promise<void> {
  return async (batch: T[]): Promise<void> => {
    try {
      const sink = getCaptureSink();
      if (kind === 'spans') {
        sink?.onSpans?.(batch as unknown as readonly ReadableSpan[]);
      } else {
        sink?.onLogs?.(batch as unknown as readonly ReadWriteLogRecord[]);
      }
    } catch {
      // A throwing test sink must not break export.
    }
    if (exporter === undefined) {
      // No endpoint for this signal: redacted and discarded, zero
      // network. In partial-endpoint mode (some signals have an
      // endpoint, this one does not) discards are counted so the
      // loss is never silent; in full console-only mode the init
      // line already said nothing is exported.
      if (countDiscards) {
        diagnostics.increment('exportDropped', batch.length);
      }
      return;
    }
    // Attempts/failures are counted per HTTP request by the
    // counting agent (retries included); here only the final
    // batch outcome counts dropped records.
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (result: ExportResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (result.code !== ExportResultCode.SUCCESS) {
          diagnostics.increment('exportDropped', batch.length);
          diagnostics.setLastExportError(result.error ?? new Error('export failed'));
        }
        resolve();
      };
      try {
        exporter.export(batch, done);
      } catch (error) {
        done({ code: ExportResultCode.FAILED, error: error as Error });
      }
    });
  };
}

export type { LogRecordExporter, SpanExporter };
