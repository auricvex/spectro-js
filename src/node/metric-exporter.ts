import { type ExportResult, ExportResultCode } from '@opentelemetry/core';
import {
  DataPointType,
  type MetricData,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';

import type { DiagnosticsStore } from '../core/diagnostics.js';
import { getCaptureSink } from './internal.js';

/**
 * Metric exporter wrapper: disabled-period baseline exclusion,
 * partial-endpoint discard counting, capture-sink copy, and final
 * batch outcome counting. Attempts/failures are counted per HTTP
 * request by the counting agent (see exporters.ts), retries
 * included.
 *
 * Why a baseline: metric aggregation is cumulative, so simply
 * dropping the export while disabled would let everything recorded
 * before/during the disabled period surface in the first export
 * after re-enable. Instead, every collect that lands while
 * disabled (periodic, flush, or the transition collect on
 * setEnabled) records the cumulative values as an excluded
 * baseline; enabled exports subtract the baseline, so only
 * measurements from enabled periods ever leave the process, while
 * the wire temporality stays cumulative. Gauges have no cumulative
 * value to subtract: a gauge value seen while disabled is
 * suppressed after re-enable until a different value is recorded.
 * Non-monotonic sums (active_requests) are current state, not
 * accumulation, and pass through unadjusted.
 *
 * consentDropped counts a disabled datapoint once, when it first
 * carries measurements not seen in a previous disabled collect;
 * periodic collects while disabled do not recount the same
 * cumulative datapoints.
 */

interface SeriesBaseline {
  /** Cumulative monotonic-sum value excluded so far. */
  excludedSum: number;
  /** Cumulative histogram count/sum/buckets excluded so far. */
  excludedCount: number;
  excludedHistogramSum: number;
  excludedBuckets: number[];
  /** Last cumulative values seen in a disabled collect. */
  lastSeenSum: number | undefined;
  lastSeenCount: number | undefined;
  /** Gauge value seen while disabled, suppressed until it changes. */
  suppressedGaugeValue: number | undefined;
  /** Exponential histogram had disabled measurements: drop series. */
  exponentialExcluded: boolean;
}

function newBaseline(): SeriesBaseline {
  return {
    excludedSum: 0,
    excludedCount: 0,
    excludedHistogramSum: 0,
    excludedBuckets: [],
    lastSeenSum: undefined,
    lastSeenCount: undefined,
    suppressedGaugeValue: undefined,
    exponentialExcluded: false,
  };
}

function seriesKey(scopeName: string, metric: MetricData, attributes: unknown): string {
  const entries = Object.entries(attributes as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `${scopeName}\u0000${metric.descriptor.name}\u0000${JSON.stringify(entries)}`;
}

function countDataPoints(metrics: ResourceMetrics): number {
  let total = 0;
  for (const scope of metrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      total += metric.dataPoints.length;
    }
  }
  return total;
}

export class SpectroMetricExporter implements PushMetricExporter {
  readonly #delegate: PushMetricExporter | undefined;
  readonly #diagnostics: DiagnosticsStore;
  readonly #isEnabled: () => boolean;
  readonly #countDiscards: boolean;
  readonly #baselines = new Map<string, SeriesBaseline>();
  #dropNextCollect = false;

  constructor(
    delegate: PushMetricExporter | undefined,
    diagnostics: DiagnosticsStore,
    isEnabled: () => boolean,
    countDiscards = false,
  ) {
    this.#delegate = delegate;
    this.#diagnostics = diagnostics;
    this.#isEnabled = isEnabled;
    this.#countDiscards = countDiscards;
  }

  /**
   * Drop (and baseline) the next collect regardless of the enabled
   * flag. Used for the setEnabled transition collect, which is
   * asynchronous while setEnabled itself is synchronous: the flag
   * is set before the flip so the collect that started while
   * disabled cannot export after re-enable. The caller clears the
   * flag once its collect settles, so it cannot linger and drop a
   * later legitimate export if the collect produced no export.
   */
  dropNextCollect(): void {
    this.#dropNextCollect = true;
  }

  clearDropNextCollect(): void {
    this.#dropNextCollect = false;
  }

  export(metrics: ResourceMetrics, resultCallback: (result: ExportResult) => void): void {
    const drop = this.#dropNextCollect || !this.#isEnabled();
    this.#dropNextCollect = false;
    if (drop) {
      this.#diagnostics.increment('consentDropped', this.#absorbDisabled(metrics));
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    const adjusted = this.#subtractBaselines(metrics);
    const dataPoints = countDataPoints(adjusted);
    try {
      getCaptureSink()?.onMetrics?.(adjusted);
    } catch {
      // A throwing test sink must not break export.
    }
    if (this.#delegate === undefined) {
      // No metrics endpoint: collected, redacted, discarded. In
      // partial-endpoint mode the discards are counted; in full
      // console-only mode the init line already said so.
      if (this.#countDiscards) {
        this.#diagnostics.increment('exportDropped', dataPoints);
      }
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    try {
      this.#delegate.export(adjusted, (result) => {
        if (result.code !== ExportResultCode.SUCCESS) {
          this.#diagnostics.increment('exportDropped', dataPoints);
          this.#diagnostics.setLastExportError(result.error ?? new Error('export failed'));
        }
        resultCallback(result);
      });
    } catch (error) {
      this.#diagnostics.increment('exportDropped', dataPoints);
      this.#diagnostics.setLastExportError(error);
      resultCallback({ code: ExportResultCode.FAILED, error: error as Error });
    }
  }

  /** Record disabled cumulative values as baseline; count new drops. */
  #absorbDisabled(metrics: ResourceMetrics): number {
    let dropped = 0;
    for (const scope of metrics.scopeMetrics) {
      for (const metric of scope.metrics) {
        for (const point of metric.dataPoints) {
          const key = seriesKey(scope.scope.name, metric, point.attributes);
          let baseline = this.#baselines.get(key);
          if (baseline === undefined) {
            baseline = newBaseline();
            this.#baselines.set(key, baseline);
          }
          if (metric.dataPointType === DataPointType.SUM && metric.isMonotonic) {
            const value = point.value as number;
            if (baseline.lastSeenSum === undefined || value !== baseline.lastSeenSum) {
              if (value !== baseline.excludedSum) {
                dropped += 1;
              }
            }
            baseline.lastSeenSum = value;
            baseline.excludedSum = value;
          } else if (metric.dataPointType === DataPointType.HISTOGRAM) {
            const value = point.value as {
              count: number;
              sum?: number;
              buckets: { counts: number[] };
            };
            if (baseline.lastSeenCount === undefined || value.count !== baseline.lastSeenCount) {
              if (value.count !== baseline.excludedCount) {
                dropped += 1;
              }
            }
            baseline.lastSeenCount = value.count;
            baseline.excludedCount = value.count;
            baseline.excludedHistogramSum = value.sum ?? 0;
            baseline.excludedBuckets = [...value.buckets.counts];
          } else if (metric.dataPointType === DataPointType.GAUGE) {
            const value = point.value as number;
            if (baseline.suppressedGaugeValue !== value) {
              dropped += 1;
            }
            baseline.suppressedGaugeValue = value;
          } else if (metric.dataPointType === DataPointType.EXPONENTIAL_HISTOGRAM) {
            const value = point.value as { count: number };
            if (baseline.lastSeenCount === undefined || value.count !== baseline.lastSeenCount) {
              if (value.count > 0) {
                dropped += 1;
              }
            }
            baseline.lastSeenCount = value.count;
            if (value.count > 0) {
              baseline.exponentialExcluded = true;
            }
          }
          // Non-monotonic sums are current state: nothing to absorb.
        }
      }
    }
    return dropped;
  }

  /** Subtract excluded baselines; drop datapoints left empty. */
  #subtractBaselines(metrics: ResourceMetrics): ResourceMetrics {
    if (this.#baselines.size === 0) {
      return metrics;
    }
    const scopeMetrics = metrics.scopeMetrics.map((scope) => ({
      scope: scope.scope,
      metrics: scope.metrics
        .map((metric) => this.#adjustMetric(scope.scope.name, metric))
        .filter((metric) => metric.dataPoints.length > 0),
    }));
    return { resource: metrics.resource, scopeMetrics };
  }

  #adjustMetric(scopeName: string, metric: MetricData): MetricData {
    const dataPoints = [];
    for (const point of metric.dataPoints) {
      const baseline = this.#baselines.get(seriesKey(scopeName, metric, point.attributes));
      if (baseline === undefined) {
        dataPoints.push(point);
        continue;
      }
      if (metric.dataPointType === DataPointType.SUM && metric.isMonotonic) {
        const value = (point.value as number) - baseline.excludedSum;
        if (value !== 0) {
          dataPoints.push({ ...point, value });
        }
      } else if (metric.dataPointType === DataPointType.HISTOGRAM) {
        const original = point.value as {
          count: number;
          sum?: number;
          buckets: { boundaries: number[]; counts: number[] };
          min?: number;
          max?: number;
        };
        const count = original.count - baseline.excludedCount;
        if (count > 0) {
          const value: typeof original = {
            count,
            buckets: {
              boundaries: original.buckets.boundaries,
              counts: original.buckets.counts.map(
                (bucket, index) => bucket - (baseline.excludedBuckets[index] ?? 0),
              ),
            },
          };
          if (original.sum !== undefined) {
            value.sum = original.sum - baseline.excludedHistogramSum;
          }
          // Min/max cannot be baseline-subtracted; once any
          // measurement was excluded they may describe the disabled
          // period, so they are dropped rather than leaked.
          if (baseline.excludedCount === 0) {
            if (original.min !== undefined) {
              value.min = original.min;
            }
            if (original.max !== undefined) {
              value.max = original.max;
            }
          }
          dataPoints.push({ ...point, value });
        }
      } else if (metric.dataPointType === DataPointType.GAUGE) {
        if (baseline.suppressedGaugeValue === undefined) {
          dataPoints.push(point);
        } else if (point.value !== baseline.suppressedGaugeValue) {
          baseline.suppressedGaugeValue = undefined;
          dataPoints.push(point);
        }
        // Same value as seen while disabled: suppressed.
      } else if (metric.dataPointType === DataPointType.EXPONENTIAL_HISTOGRAM) {
        if (!baseline.exponentialExcluded) {
          dataPoints.push(point);
        }
      } else {
        dataPoints.push(point);
      }
    }
    return { ...metric, dataPoints } as MetricData;
  }

  async forceFlush(): Promise<void> {
    await this.#delegate?.forceFlush();
  }

  async shutdown(): Promise<void> {
    await this.#delegate?.shutdown();
  }
}
