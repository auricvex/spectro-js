import type { CapturedMetric, CapturedMetricKind } from './captured.js';
import {
  asArray,
  asInt64String,
  asNumber,
  asRecord,
  asString,
  decodeAttributes,
  isRecord,
  type JsonRecord,
  type ScopeInfo,
  scopeEntries,
  scopeInfo,
} from './otlp-shared.js';

const METRIC_KINDS: CapturedMetricKind[] = [
  'gauge',
  'sum',
  'histogram',
  'exponentialHistogram',
  'summary',
];

function decodeMetricDataPoint(
  metric: JsonRecord,
  kind: CapturedMetricKind,
  rawPoint: unknown,
  info: ScopeInfo,
): CapturedMetric {
  const point = asRecord(rawPoint, 'metric data point');
  const count = asNumber(point['count']);
  const sum = asNumber(point['sum']);
  const singular = asNumber(point['asInt'] ?? point['asDouble']);
  const captured: CapturedMetric = {
    name: asString(metric['name']) ?? '',
    kind,
    value: singular ?? sum ?? count ?? 0,
    attributes: decodeAttributes(point['attributes']),
    resourceAttributes: info.resourceAttributes,
    scopeAttributes: info.scopeAttributes,
  };
  const description = asString(metric['description']);
  if (description !== undefined) {
    captured.description = description;
  }
  const unit = asString(metric['unit']);
  if (unit !== undefined) {
    captured.unit = unit;
  }
  if (count !== undefined) {
    captured.count = count;
  }
  if (sum !== undefined) {
    captured.sum = sum;
  }
  const min = asNumber(point['min']);
  if (min !== undefined) {
    captured.min = min;
  }
  const max = asNumber(point['max']);
  if (max !== undefined) {
    captured.max = max;
  }
  if (Array.isArray(point['bucketCounts'])) {
    captured.bucketCounts = point['bucketCounts'].map((entry) => asNumber(entry) ?? 0);
  }
  if (Array.isArray(point['explicitBounds'])) {
    captured.explicitBounds = point['explicitBounds'].map((entry) => asNumber(entry) ?? 0);
  }
  const start = asInt64String(point['startTimeUnixNano']);
  if (start !== undefined) {
    captured.startTimeUnixNano = start;
  }
  const time = asInt64String(point['timeUnixNano']);
  if (time !== undefined) {
    captured.timeUnixNano = time;
  }
  if (info.scopeName !== undefined) {
    captured.scopeName = info.scopeName;
  }
  if (info.scopeVersion !== undefined) {
    captured.scopeVersion = info.scopeVersion;
  }
  return captured;
}

export function decodeMetricsPayload(payload: unknown): CapturedMetric[] {
  const root = asRecord(payload, 'metrics payload');
  const metrics: CapturedMetric[] = [];
  for (const resourceEntry of asArray(root['resourceMetrics'], 'resourceMetrics')) {
    const resource = asRecord(resourceEntry, 'resourceMetrics entry');
    for (const scopeEntry of scopeEntries(
      resource,
      'scopeMetrics',
      'instrumentationLibraryMetrics',
    )) {
      const info = scopeInfo(resource, scopeEntry);
      for (const entry of asArray(scopeEntry['metrics'], 'scopeMetrics.metrics')) {
        const metric = asRecord(entry, 'metric');
        for (const kind of METRIC_KINDS) {
          const container = metric[kind];
          if (!isRecord(container)) {
            continue;
          }
          for (const point of asArray(container['dataPoints'], `metric.${kind}.dataPoints`)) {
            metrics.push(decodeMetricDataPoint(metric, kind, point, info));
          }
        }
      }
    }
  }
  return metrics;
}
