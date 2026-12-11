import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { LoggerProvider, type ReadWriteLogRecord } from '@opentelemetry/sdk-logs';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import {
  createAlwaysRecordSampler,
  type ReadableSpan,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

import type { WarnFn } from '../core/config.js';
import type { DiagnosticsStore } from '../core/diagnostics.js';
import type { RedactionOptions } from '../core/redaction.js';
import type { ResolvedNodeConfig } from './config.js';
import { buildResource, createBatchExport, SPECTRO_VERSION } from './exporters.js';
import { NodeLogger } from './logger.js';
import { createMetricAttributesProcessor, NodeMetrics, SpectroMetricExporter } from './metrics.js';
import { SpectroLogProcessor, SpectroSampler, SpectroSpanProcessor } from './processors.js';
import { BoundedBatchQueue } from './queue.js';

/**
 * Manual OTel SDK composition (spec section 6.1): resource with the
 * allowlist, tracer provider with spectro's sampler (wrapped in
 * AlwaysRecord, D36) and processors, meter provider with a 60 s
 * periodic reader, logger provider, and spectro's bounded queues
 * in front of OTLP/JSON exporters with a 10 s timeout. No
 * `sdk-node`, no auto-instrumentation, no stock batch processors.
 */

export const EXPORT_TIMEOUT_MILLIS = 10_000;

export interface ComposedProviders {
  tracerProvider: TracerProvider;
  meterProvider: MeterProvider;
  loggerProvider: LoggerProvider;
  spanQueue: BoundedBatchQueue<ReadableSpan>;
  logQueue: BoundedBatchQueue<ReadWriteLogRecord>;
  exporters: Array<{ shutdown: () => Promise<void> }>;
  logger: NodeLogger;
  metrics: NodeMetrics;
}

export interface ComposeHooks {
  isEnabled: () => boolean;
  isActive: () => boolean;
  errorLogsAllowed: (sampled: boolean) => boolean;
  onErrorSpan: (span: ReadableSpan) => void;
}

export function composeProviders(
  config: ResolvedNodeConfig,
  diagnostics: DiagnosticsStore,
  redaction: RedactionOptions,
  warn: WarnFn,
  hooks: ComposeHooks,
): ComposedProviders {
  const resource = buildResource(config, redaction, warn);
  const exporterConfig = (signal: 'traces' | 'logs' | 'metrics') => ({
    url: config.endpoints[signal] as string,
    headers: config.headers,
    timeoutMillis: EXPORT_TIMEOUT_MILLIS,
  });

  const spanExporter =
    config.endpoints.traces === undefined
      ? undefined
      : new OTLPTraceExporter(exporterConfig('traces'));
  const logExporter =
    config.endpoints.logs === undefined ? undefined : new OTLPLogExporter(exporterConfig('logs'));
  const metricExporter =
    config.endpoints.metrics === undefined
      ? undefined
      : new OTLPMetricExporter(exporterConfig('metrics'));

  const spanQueue = new BoundedBatchQueue<ReadableSpan>({
    exportBatch: createBatchExport('spans', spanExporter, diagnostics),
    onDropQueueFull: () => {
      diagnostics.increment('spansDroppedQueueFull');
    },
  });
  const logQueue = new BoundedBatchQueue<ReadWriteLogRecord>({
    exportBatch: createBatchExport('logs', logExporter, diagnostics),
    onDropQueueFull: () => {
      diagnostics.increment('logRecordsDroppedQueueFull');
    },
  });

  const tracerProvider = new TracerProvider({
    resource,
    sampler: createAlwaysRecordSampler(
      new SpectroSampler({
        ratio: config.sampling.ratio,
        forceKeep: config.sampling.forceKeep,
        mode: config.samplerMode,
        diagnostics,
      }),
    ),
    spanProcessors: [
      new SpectroSpanProcessor({
        queue: spanQueue,
        diagnostics,
        redaction,
        isEnabled: hooks.isEnabled,
        onErrorSpan: hooks.onErrorSpan,
      }),
    ],
    spanLimits: {
      attributeCountLimit: 128,
      eventCountLimit: 128,
      linkCountLimit: 128,
      attributePerEventCountLimit: 128,
      attributePerLinkCountLimit: 128,
    },
  });
  const loggerProvider = new LoggerProvider({
    resource,
    processors: [
      new SpectroLogProcessor({
        queue: logQueue,
        diagnostics,
        redaction,
        isEnabled: hooks.isEnabled,
      }),
    ],
    logRecordLimits: { attributeCountLimit: 128 },
  });
  const meterProvider = new MeterProvider({
    resource,
    sdkMetricsEnabled: false,
    views: [
      {
        instrumentName: '*',
        attributesProcessors: [createMetricAttributesProcessor(redaction)],
      },
    ],
    readers: [
      new PeriodicExportingMetricReader({
        exporter: new SpectroMetricExporter(metricExporter, diagnostics, hooks.isEnabled),
        exportIntervalMillis: 60_000,
        exportTimeoutMillis: EXPORT_TIMEOUT_MILLIS,
      }),
    ],
  });

  const logger = new NodeLogger({
    serviceName: config.serviceName,
    logLevel: config.logLevel,
    consoleLogs: config.consoleLogs,
    redaction,
    diagnostics,
    otelLogger: loggerProvider.getLogger('@auricvex/spectro', SPECTRO_VERSION),
    isEnabled: hooks.isEnabled,
    isActive: hooks.isActive,
    errorLogsAllowed: hooks.errorLogsAllowed,
  });
  const metrics = new NodeMetrics({
    meter: meterProvider.getMeter('@auricvex/spectro', SPECTRO_VERSION),
    diagnostics,
    redaction,
    isEnabled: hooks.isEnabled,
    isActive: hooks.isActive,
    runtimeMetrics: config.runtimeMetrics,
  });

  return {
    tracerProvider,
    meterProvider,
    loggerProvider,
    spanQueue,
    logQueue,
    exporters: [spanExporter, logExporter].filter(
      (exporter): exporter is NonNullable<typeof exporter> => exporter !== undefined,
    ),
    logger,
    metrics,
  };
}
