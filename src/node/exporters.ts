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
export const SPECTRO_VERSION = '0.0.0';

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
      // Console-only: redacted, counted, discarded, zero network.
      return;
    }
    diagnostics.increment('exportAttempts');
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (result: ExportResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (result.code !== ExportResultCode.SUCCESS) {
          diagnostics.increment('exportFailures');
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
