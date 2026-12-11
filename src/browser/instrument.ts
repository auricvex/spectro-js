import { normalizeUrlPath } from '../core/url.js';
import type { Attributes, LogLevel } from '../types.js';
import { type FetchHost, FetchInstrumentation } from './fetch.js';
import { WebVitals } from './vitals.js';

/**
 * Own minimal browser instrumentations (spec 7.2, D34): navigation,
 * Core Web Vitals via web-vitals (pinned exactly), errors, minimal
 * user actions, opt-in console capture and resource timing, and the
 * visibility/pagehide final-flush triggers. Everything installs on
 * consent grant and removes on revoke (spec 7.4); web-vitals
 * observers cannot be unregistered upstream, so their callbacks are
 * generation-gated and inert while consent is off, and they are
 * registered at most once per instance.
 */

export type NavigationType = 'initial' | 'spa' | 'back-forward' | 'reload';

export interface InstrumentHost extends FetchHost {
  emitEvent: (eventName: string, attributes: Attributes) => void;
  captureError: (error: unknown, attributes?: Attributes) => void;
  logConsole: (level: LogLevel, message: string) => void;
  /** A navigation happened; the host updates IDs and emits the event. */
  onNavigation: (type: NavigationType, path: string, durationMs?: number) => void;
  /** visibilitychange-hidden / pagehide: collect finals, then flush. */
  onFinalFlush: () => void;
  /** Count a pre-consent buffered record discarded on grant. */
  countConsentDropped: () => void;
  /**
   * Forget the exact route pattern before a popstate navigation
   * event: this listener was registered at init, before the
   * framework's own popstate handling can supply the destination
   * pattern, so the event must fall back to the normalized path
   * rather than carry the previous page's pattern. The framework
   * navigation helper re-sets the pattern afterwards.
   */
  clearRoutePattern: () => void;
}

export class BrowserInstrumentations {
  readonly #host: InstrumentHost;
  readonly #fetch: FetchInstrumentation;
  #installed = false;
  #generation = 0;
  #removers: Array<() => void> = [];
  #originalPushState: History['pushState'] | undefined;
  #originalReplaceState: History['replaceState'] | undefined;
  #wrappedPushState: History['pushState'] | undefined;
  #wrappedReplaceState: History['replaceState'] | undefined;
  #historyActive = false;
  #lastPath: string;
  readonly #vitals: WebVitals;
  #consoleOriginal: { warn: typeof console.warn; error: typeof console.error } | undefined;
  #consoleWrapped: { warn: typeof console.warn; error: typeof console.error } | undefined;
  #consoleActive = false;
  #consoleToken = 0;
  #resourceObserver: PerformanceObserver | undefined;
  #resourceAggregates = new Map<string, { count: number; durationMs: number }>();
  #resourceTimer: ReturnType<typeof setInterval> | undefined;

  constructor(host: InstrumentHost) {
    this.#host = host;
    this.#fetch = new FetchInstrumentation(host);
    this.#vitals = new WebVitals({
      isActive: () => this.#installed && host.isEnabled(),
      emitEvent: host.emitEvent,
      countConsentDropped: host.countConsentDropped,
    });
    this.#lastPath = normalizeUrlPath(window.location.pathname);
  }

  get installed(): boolean {
    return this.#installed;
  }

  /**
   * Install every enabled instrumentation. `initial` is true only
   * when consent was already on at init: the initial navigation and
   * buffered vitals are then legitimate page-load data. On a later
   * grant nothing is backfilled (spec 7.4).
   */
  install(initial: boolean): void {
    if (this.#installed) {
      return;
    }
    this.#installed = true;
    this.#generation += 1;
    const config = this.#host.config;
    this.#lastPath = normalizeUrlPath(window.location.pathname);

    this.#listen(window, 'error', (event) => {
      const errorEvent = event as ErrorEvent;
      // Resource load errors have no error object; they are not
      // application errors and carry element URLs, so they are skipped.
      if (errorEvent.error !== undefined && errorEvent.error !== null) {
        this.#host.captureError(errorEvent.error);
      } else if (typeof errorEvent.message === 'string' && errorEvent.message.length > 0) {
        this.#host.captureError(new Error(errorEvent.message));
      }
    });
    this.#listen(window, 'unhandledrejection', (event) => {
      this.#host.captureError((event as PromiseRejectionEvent).reason);
    });
    this.#listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.#triggerFinalFlush();
      }
    });
    this.#listen(window, 'pagehide', () => {
      this.#triggerFinalFlush();
    });
    this.#listen(window, 'pageshow', (event) => {
      if ((event as PageTransitionEvent).persisted) {
        // bfcache restore: fresh navigation ID, same session (7.2).
        if (config.navigation) {
          this.#emitNavigation('back-forward');
        }
      }
    });

    if (config.navigation) {
      this.#installNavigation(initial);
    }
    if (config.webVitals) {
      this.#vitals.install(initial);
    }
    if (config.userActions) {
      this.#listen(document, 'click', (event) => {
        this.#userAction('click', event.target);
      });
      this.#listen(document, 'submit', (event) => {
        this.#userAction('submit', event.target);
      });
    }
    if (config.fetchSpans) {
      this.#fetch.install();
    }
    if (config.consoleCapture) {
      this.#installConsole();
    }
    if (config.resourceTiming) {
      this.#installResourceTiming();
    }
  }

  /** Remove every listener/wrapper spectro added (spec 7.4, 4.8). */
  uninstall(): void {
    if (!this.#installed) {
      return;
    }
    this.#installed = false;
    this.#generation += 1;
    for (const remove of this.#removers.splice(0)) {
      try {
        remove();
      } catch {
        // Removal is best-effort; the generation gate is the backstop.
      }
    }
    this.#historyActive = false;
    if (
      this.#wrappedPushState !== undefined &&
      window.history.pushState === this.#wrappedPushState
    ) {
      window.history.pushState = this.#originalPushState as History['pushState'];
    }
    if (
      this.#wrappedReplaceState !== undefined &&
      window.history.replaceState === this.#wrappedReplaceState
    ) {
      window.history.replaceState = this.#originalReplaceState as History['replaceState'];
    }
    this.#fetch.uninstall();
    this.#consoleActive = false;
    if (this.#consoleWrapped !== undefined && this.#consoleOriginal !== undefined) {
      if (console.warn === this.#consoleWrapped.warn) {
        console.warn = this.#consoleOriginal.warn;
      }
      if (console.error === this.#consoleWrapped.error) {
        console.error = this.#consoleOriginal.error;
      }
    }
    this.#resourceObserver?.disconnect();
    this.#resourceObserver = undefined;
    this.#resourceAggregates.clear();
    if (this.#resourceTimer !== undefined) {
      clearInterval(this.#resourceTimer);
      this.#resourceTimer = undefined;
    }
    // Pending vitals collected under consent are discarded on
    // revoke, never sent after it.
    this.#vitals.clear();
  }

  #listen(target: Window | Document, type: string, handler: (event: Event) => void): void {
    const generation = this.#generation;
    const wrapped = (event: Event): void => {
      if (generation !== this.#generation || !this.#installed) {
        return;
      }
      try {
        handler(event);
      } catch {
        // Instrumentation never breaks the application.
      }
    };
    target.addEventListener(type, wrapped);
    this.#removers.push(() => {
      target.removeEventListener(type, wrapped);
    });
  }

  #triggerFinalFlush(): void {
    // No arming gate: visibility-hidden followed by pagehide must
    // flush records queued between the two, and a final flush on an
    // empty queue sends nothing, so dedupe buys nothing.
    // Final web-vitals and resource aggregates are collected first,
    // synchronously, so they are in the beacon, not racing it (7.6).
    this.collectFinal();
    this.#host.onFinalFlush();
  }

  /** Emit pending final vitals/resource aggregates into the queue. */
  collectFinal(): void {
    this.#vitals.emitPending();
    this.#emitResourceAggregates();
  }

  // ---- navigation -------------------------------------------------

  #installNavigation(initial: boolean): void {
    this.#historyActive = true;
    if (
      this.#wrappedPushState !== undefined &&
      window.history.pushState !== this.#wrappedPushState &&
      window.history.pushState !== this.#originalPushState
    ) {
      // Application code wrapped over or replaced history while
      // spectro was uninstalled. Re-wrap the current functions
      // instead of clobbering the application's wrapper; the path
      // dedupe in handleSpaNavigation prevents double events if
      // the old spectro wrapper is still in the chain below.
      this.#wrappedPushState = undefined;
      this.#wrappedReplaceState = undefined;
    }
    if (this.#wrappedPushState === undefined) {
      this.#originalPushState = window.history.pushState;
      this.#originalReplaceState = window.history.replaceState;
      const originalPush = this.#originalPushState;
      const originalReplace = this.#originalReplaceState;
      this.#wrappedPushState = function (this: History, ...args: Parameters<History['pushState']>) {
        const started = performance.now();
        const result = originalPush.apply(this, args);
        const path = normalizeUrlPath(window.location.pathname);
        queueMicrotask(() => {
          instrumentationsRef?.handleSpaNavigation(started, 'spa', path);
        });
        return result;
      };
      this.#wrappedReplaceState = function (
        this: History,
        ...args: Parameters<History['replaceState']>
      ) {
        const started = performance.now();
        const result = originalReplace.apply(this, args);
        const path = normalizeUrlPath(window.location.pathname);
        queueMicrotask(() => {
          instrumentationsRef?.handleSpaNavigation(started, 'spa', path);
        });
        return result;
      };
      instrumentationsRef = this;
    }
    window.history.pushState = this.#wrappedPushState;
    window.history.replaceState = this.#wrappedReplaceState as History['replaceState'];
    this.#listen(window, 'popstate', () => {
      this.#host.clearRoutePattern();
      this.handleSpaNavigation(performance.now(), 'back-forward');
    });
    // Hash-only changes emit no navigation event (7.2): the fragment
    // is stripped from URLs anyway, so the path cannot change.
    const navigation = (window as { navigation?: EventTarget }).navigation;
    if (navigation !== undefined && typeof navigation.addEventListener === 'function') {
      const generation = this.#generation;
      const handler = (): void => {
        if (generation === this.#generation && this.#installed) {
          this.handleSpaNavigation(performance.now());
        }
      };
      navigation.addEventListener('navigatesuccess', handler);
      this.#removers.push(() => {
        navigation.removeEventListener('navigatesuccess', handler);
      });
    }
    if (initial) {
      const entry = performance.getEntriesByType?.('navigation')[0] as
        | PerformanceNavigationTiming
        | undefined;
      const type: NavigationType =
        entry?.type === 'reload'
          ? 'reload'
          : entry?.type === 'back_forward'
            ? 'back-forward'
            : 'initial';
      const duration =
        entry !== undefined && entry.domInteractive > 0 ? entry.domInteractive : undefined;
      this.#host.onNavigation(type, this.#lastPath, duration);
    }
  }

  handleSpaNavigation(
    startedPerf: number,
    type: NavigationType = 'spa',
    pathOverride?: string,
  ): void {
    if (!this.#historyActive || !this.#installed || !this.#host.isEnabled()) {
      return;
    }
    const path = pathOverride ?? normalizeUrlPath(window.location.pathname);
    if (path === this.#lastPath) {
      // Hash-only change, replaceState to the same path, or the
      // Navigation API echoing a history navigation already emitted.
      return;
    }
    const previousPath = this.#lastPath;
    this.#lastPath = path;
    // Pending vitals belong to the page being left, route included.
    this.#vitals.emitPending(previousPath);
    this.#host.onNavigation(type, path, Math.max(0, performance.now() - startedPerf));
  }

  #emitNavigation(type: NavigationType): void {
    this.#lastPath = normalizeUrlPath(window.location.pathname);
    this.#host.onNavigation(type, this.#lastPath);
  }

  // ---- user actions -----------------------------------------------

  #userAction(type: 'click' | 'submit', target: EventTarget | null): void {
    const element = target as Element | null;
    if (element === null || typeof element.tagName !== 'string') {
      return;
    }
    const route = normalizeUrlPath(window.location.pathname);
    const inputType =
      element.tagName === 'INPUT'
        ? ((element as HTMLInputElement).type ?? '').toLowerCase()
        : undefined;
    if (inputType === 'password') {
      // Password-field clicks record nothing beyond the route (7.4).
      this.#host.emitEvent('spectro.browser.user_action', {
        'spectro.action.type': type,
        'url.path': route,
      });
      return;
    }
    const labelled =
      typeof element.closest === 'function' ? element.closest('[data-spectro-action]') : null;
    const label = labelled?.getAttribute('data-spectro-action') ?? undefined;
    const role = element.getAttribute?.('role') ?? implicitRole(element.tagName, inputType);
    const attributes: Attributes = {
      'spectro.action.type': type,
      'spectro.action.element': element.tagName.toLowerCase(),
      'url.path': route,
    };
    if (role !== undefined && role.length > 0) {
      attributes['spectro.action.role'] = role;
    }
    if (inputType !== undefined && inputType.length > 0) {
      attributes['spectro.action.input_type'] = inputType;
    }
    if (label !== undefined && label.length > 0) {
      attributes['spectro.action.label'] = label.slice(0, 128);
    }
    // Never text, never values, never name attributes, never IDs.
    this.#host.emitEvent('spectro.browser.user_action', attributes);
  }

  // ---- console capture (opt-in) ------------------------------------

  #installConsole(): void {
    this.#consoleActive = true;
    if (
      this.#consoleWrapped !== undefined &&
      this.#consoleOriginal !== undefined &&
      (console.warn === this.#consoleWrapped.warn || console.warn === this.#consoleOriginal.warn) &&
      (console.error === this.#consoleWrapped.error ||
        console.error === this.#consoleOriginal.error)
    ) {
      console.warn = this.#consoleWrapped.warn;
      console.error = this.#consoleWrapped.error;
      return;
    }
    // First install, or application code wrapped over/replaced
    // console while spectro was uninstalled: wrap the current
    // functions rather than clobbering the application's wrapper.
    // The token makes any older spectro wrapper still in the chain
    // a pure passthrough, so capture can never double-log.
    this.#consoleToken += 1;
    const token = this.#consoleToken;
    this.#consoleOriginal = { warn: console.warn, error: console.error };
    const original = this.#consoleOriginal;
    const wrap =
      (level: LogLevel, originalFn: typeof console.warn) =>
      (...args: unknown[]): void => {
        originalFn.apply(console, args);
        if (
          token !== this.#consoleToken ||
          !this.#consoleActive ||
          !this.#installed ||
          !this.#host.isEnabled()
        ) {
          return;
        }
        try {
          const message = args
            .map((arg) => (typeof arg === 'string' ? arg : safeStringify(arg)))
            .join(' ')
            .slice(0, 4096);
          this.#host.logConsole(level, message);
        } catch {
          // Console capture never breaks the application.
        }
      };
    this.#consoleWrapped = {
      warn: wrap('warn', original.warn),
      error: wrap('error', original.error),
    };
    console.warn = this.#consoleWrapped.warn;
    console.error = this.#consoleWrapped.error;
  }

  // ---- resource timing (opt-in) -------------------------------------

  #installResourceTiming(): void {
    if (typeof PerformanceObserver === 'undefined') {
      return;
    }
    const installedAt = performance.now();
    try {
      this.#resourceObserver = new PerformanceObserver((list) => {
        if (!this.#installed || !this.#host.isEnabled()) {
          return;
        }
        for (const entry of list.getEntries()) {
          if (entry.startTime < installedAt) {
            continue;
          }
          const type = (entry as PerformanceResourceTiming).initiatorType || 'other';
          const aggregate = this.#resourceAggregates.get(type) ?? { count: 0, durationMs: 0 };
          aggregate.count += 1;
          aggregate.durationMs += entry.duration;
          this.#resourceAggregates.set(type, aggregate);
        }
      });
      // No buffered entries: pre-install resources are not backfilled.
      this.#resourceObserver.observe({ type: 'resource', buffered: false });
    } catch {
      this.#resourceObserver = undefined;
      return;
    }
    this.#resourceTimer = setInterval(() => {
      this.#emitResourceAggregates();
    }, 30_000);
  }

  #emitResourceAggregates(): void {
    if (this.#resourceAggregates.size === 0 || !this.#installed || !this.#host.isEnabled()) {
      return;
    }
    for (const [type, aggregate] of this.#resourceAggregates) {
      this.#host.emitEvent('spectro.browser.resource_timing', {
        'spectro.resource.type': type,
        'spectro.resource.count': aggregate.count,
        'spectro.resource.duration_ms': Math.round(aggregate.durationMs),
        'url.path': normalizeUrlPath(window.location.pathname),
      });
    }
    this.#resourceAggregates.clear();
  }
}

// The history wrappers are plain functions (history methods are not
// bound to the instrumentation instance); this module-level reference
// is the one installed instance, mirroring the global instance
// registry. Duplicate module copies share the wrapper mark check in
// fetch and the registry guard in init, so this cannot double-wrap.
let instrumentationsRef: BrowserInstrumentations | undefined;

function implicitRole(tagName: string, inputType: string | undefined): string | undefined {
  switch (tagName) {
    case 'BUTTON':
      return 'button';
    case 'A':
      return 'link';
    case 'SELECT':
      return 'combobox';
    case 'TEXTAREA':
      return 'textbox';
    case 'INPUT':
      if (inputType === 'checkbox') {
        return 'checkbox';
      }
      if (inputType === 'radio') {
        return 'radio';
      }
      if (inputType === 'submit' || inputType === 'button') {
        return 'button';
      }
      return 'textbox';
    default:
      return undefined;
  }
}

function safeStringify(value: unknown): string {
  try {
    if (value instanceof Error) {
      return `${value.name}: ${value.message}`;
    }
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch {
    return '[unserializable]';
  }
}
