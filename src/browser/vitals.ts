import { type MetricType, onCLS, onFCP, onINP, onLCP, onTTFB } from 'web-vitals';

import { normalizeUrlPath } from '../core/url.js';
import type { Attributes } from '../types.js';

/**
 * Core Web Vitals via web-vitals, pinned exactly (D34). Values are
 * stored as they change and emitted as final values on flush,
 * navigation, or page hide, so the beacon carries final INP/CLS
 * rather than racing it (spec 7.6). web-vitals observers cannot be
 * unregistered upstream: registration happens at most once and
 * callbacks are gated on consent, inert while it is off. Buffered
 * pre-consent metrics are discarded or baselined on grant, never
 * backfilled (spec 7.4).
 */

export interface VitalsHost {
  isActive: () => boolean;
  emitEvent: (eventName: string, attributes: Attributes) => void;
  countConsentDropped: () => void;
}

interface VitalState {
  metric: MetricType;
  value: number;
  emittedKey: string | undefined;
  baseline?: number;
}

const VITAL_THRESHOLDS: Record<string, [number, number]> = {
  CLS: [0.1, 0.25],
  INP: [200, 500],
  LCP: [2500, 4000],
  FCP: [1800, 3000],
  TTFB: [800, 1800],
};

function ratingFor(name: string, value: number): string {
  const thresholds = VITAL_THRESHOLDS[name];
  if (thresholds === undefined) {
    return 'good';
  }
  return value <= thresholds[0] ? 'good' : value <= thresholds[1] ? 'needs-improvement' : 'poor';
}

export class WebVitals {
  readonly #host: VitalsHost;
  #registered = false;
  #states = new Map<string, VitalState>();
  #installPerf = 0;
  #backfillAllowed = true;

  constructor(host: VitalsHost) {
    this.#host = host;
  }

  /**
   * Register observers (once). `initial` is true only when consent
   * was already on at init, making buffered page-load vitals
   * legitimate; on a later grant nothing is backfilled.
   */
  install(initial: boolean): void {
    this.#installPerf = performance.now();
    this.#backfillAllowed = initial;
    if (this.#registered) {
      return;
    }
    this.#registered = true;
    const report = (metric: MetricType): void => {
      this.#onMetric(metric);
    };
    try {
      onCLS(report, { reportAllChanges: true });
      onINP(report, { reportAllChanges: true });
      onLCP(report, { reportAllChanges: true });
      onFCP(report);
      onTTFB(report);
    } catch {
      // A browser without the underlying APIs simply has no vitals.
    }
  }

  /** Discard pending values (consent revoke): never sent after it. */
  clear(): void {
    this.#states.clear();
  }

  /** Emit every pending final value not yet emitted. */
  emitPending(routeOverride?: string): void {
    for (const name of [...this.#states.keys()]) {
      this.#emit(name, routeOverride);
    }
  }

  #onMetric(metric: MetricType): void {
    if (!this.#host.isActive()) {
      return;
    }
    try {
      const entries = metric.entries ?? [];
      const allBeforeInstall =
        entries.length > 0 && entries.every((entry) => entry.startTime < this.#installPerf);
      let value = metric.value;
      const existing = this.#states.get(metric.name);
      if (!this.#backfillAllowed && allBeforeInstall) {
        // Buffered pre-consent data is discarded, not backfilled.
        // For cumulative CLS/INP the pre-grant value becomes the
        // baseline subtracted from later reports.
        if (metric.name === 'CLS' || metric.name === 'INP') {
          this.#states.set(metric.name, {
            metric,
            value: 0,
            emittedKey: existing?.emittedKey,
            baseline: metric.value,
          });
        } else {
          this.#host.countConsentDropped();
        }
        return;
      }
      const baseline = existing?.baseline;
      if (baseline !== undefined && metric.name === 'CLS') {
        value = Math.max(0, metric.value - baseline);
      } else if (baseline !== undefined && metric.name === 'INP' && metric.value <= baseline) {
        return;
      }
      this.#states.set(metric.name, {
        metric,
        value,
        emittedKey: existing?.emittedKey,
        ...(baseline === undefined ? {} : { baseline }),
      });
      if (metric.name === 'FCP' || metric.name === 'TTFB') {
        this.#emit(metric.name);
      }
    } catch {
      // Vitals never break the application.
    }
  }

  #emit(name: string, routeOverride?: string): void {
    const state = this.#states.get(name);
    if (state === undefined || !this.#host.isActive()) {
      return;
    }
    const key = `${state.metric.id}:${state.value}`;
    if (state.emittedKey === key) {
      return;
    }
    state.emittedKey = key;
    this.#host.emitEvent('spectro.browser.web_vital', {
      'spectro.web_vital.name': name,
      'spectro.web_vital.value': state.value,
      'spectro.web_vital.rating': ratingFor(name, state.value),
      'url.path': routeOverride ?? normalizeUrlPath(window.location.pathname),
    });
  }
}
