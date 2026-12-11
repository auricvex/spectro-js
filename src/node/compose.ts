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
import {
  buildResource,
  createBatchExport,
  createCountingAgentFactory,
  SPECTRO_VERSION,
} from './exporters.js';
import { NodeLogger } from './logger.js';
import { SpectroMetricExporter } from './metric-exporter.js';
import { createMetricAttributesProcessor, NodeMetrics } from './metrics.js';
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
  metricExporter: SpectroMetricExporter;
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
    // Per-attempt counting transport hook (retries included).
    httpAgentOptions: createCountingAgentFactory(diagnostics),
  });
  // Partial-endpoint mode: some signals export, others discard.
  // Discards are counted so the loss is never silent (the init
  // warning naming the missing signals is in instance.ts).
  const endpointCount = Object.keys(config.endpoints).length;
  const partialEndpoints = endpointCount > 0 && endpointCount < 3;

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
    exportBatch: createBatchExport('spans', spanExporter, diagnostics, partialEndpoints),
    onDropQueueFull: () => {
      diagnostics.increment('spansDroppedQueueFull');
    },
  });
  const logQueue = new BoundedBatchQueue<ReadWriteLogRecord>({
    exportBatch: createBatchExport('logs', logExporter, diagnostics, partialEndpoints),
    onDropQueueFull: () => {
      diagnostics.increment('logRecordsDroppedQueueFull');
    },
  });

  // Relay-prefixed native spans never export (spec 10.3). The
  // route pattern is base-stripped while url.path includes the
  // base, so both prefix forms are dropped. The default relay
  // path applies even when no sveltekit options were given: the
  // handle intercepts it (fail-closed) either way.
  const relayPath = config.sveltekit?.relayPath ?? '/__spectro';
  const basePath = config.sveltekit?.basePath;
  const relayPathPrefixes =
    basePath === undefined ? [relayPath] : [relayPath, `${basePath}${relayPath}`];
  const tracerProvider = new TracerProvider({
    resource,
    sampler: createAlwaysRecordSampler(
      new SpectroSampler({
        ratio: config.sampling.ratio,
        forceKeep: config.sampling.forceKeep,
        mode: config.samplerMode,
        diagnostics,
        relayPathPrefixes,
      }),
    ),
    spanProcessors: [
      new SpectroSpanProcessor({
        queue: spanQueue,
        diagnostics,
        redaction,
        isEnabled: hooks.isEnabled,
        onErrorSpan: hooks.onErrorSpan,
        relayPathPrefixes,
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
  const metricExporterWrapper = new SpectroMetricExporter(
    metricExporter,
    diagnostics,
    hooks.isEnabled,
    partialEndpoints,
  );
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
        exporter: metricExporterWrapper,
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
    metricExporter: metricExporterWrapper,
  };
}
