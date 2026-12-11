import type { ComposedProviders } from './compose.js';
import { EXPORT_TIMEOUT_MILLIS } from './compose.js';

/**
 * Flush helpers shared by guard flush, shutdown, and the
 * setEnabled transition collect (spec sections 4.8, 6.8, 6.9).
 */

/** Resolve true when the promise settles within the bound. */
export function withTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    timer.unref();
    void promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

/**
 * Flush every signal. While disabled the metric collect still
 * runs: the exporter drops it and baselines cumulative values so
 * they cannot surface after re-enable, counting each datapoint
 * once.
 */
export async function flushAll(composed: ComposedProviders | undefined): Promise<void> {
  await Promise.all([
    composed?.spanQueue.flush() ?? Promise.resolve(),
    composed?.logQueue.flush() ?? Promise.resolve(),
    flushMetrics(composed),
  ]);
}

async function flushMetrics(composed: ComposedProviders | undefined): Promise<void> {
  if (composed === undefined) {
    return;
  }
  try {
    await composed.meterProvider.forceFlush({
      timeoutMillis: EXPORT_TIMEOUT_MILLIS,
    });
  } catch {
    // Export failures are counted by the exporter wrapper.
  }
}

/**
 * Collect metrics and drop the collect, baselining cumulative
 * values. Used on setEnabled transitions so disabled-period
 * measurements can never surface after re-enable.
 */
export async function collectMetricsDropping(
  composed: ComposedProviders | undefined,
): Promise<void> {
  if (composed === undefined) {
    return;
  }
  composed.metricExporter.dropNextCollect();
  try {
    await composed.meterProvider.forceFlush({
      timeoutMillis: EXPORT_TIMEOUT_MILLIS,
    });
  } catch {
    // Dropped collects are counted by the exporter wrapper.
  } finally {
    composed.metricExporter.clearDropNextCollect();
  }
}
