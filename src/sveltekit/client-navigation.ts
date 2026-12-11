/**
 * SvelteKit navigation helper (spec 10.6): exact route patterns
 * from the application's own `beforeNavigate` / `afterNavigate`
 * functions, passed in as arguments so library code never imports
 * `$app/navigation` or any app alias.
 */

import { BrowserInstance } from '../browser/instance.js';
import { getActiveInstance, getInstanceRecord } from '../core/lifecycle.js';

/** Structural subset of a SvelteKit navigation target. */
export interface SpectroNavigationTarget {
  route: { id: string | null } | null;
  url?: URL;
}

/**
 * Structural subset of the navigation object SvelteKit passes to
 * `beforeNavigate` / `afterNavigate` callbacks in both supported
 * majors. Spectro imports no `@sveltejs/kit` runtime or types: the
 * application passes its own `$app/navigation` functions in, so
 * library code never depends on app aliases (spec 10.6).
 */
export interface SpectroNavigation {
  type?: string;
  from?: SpectroNavigationTarget | null;
  to?: SpectroNavigationTarget | null;
  /** Present on `beforeNavigate` navigations; cancels the navigation. */
  cancel?: () => void;
  /**
   * Settles when the navigation finishes; rejects when it is
   * cancelled, aborted, or redirected. Used to revert the pending
   * route pattern on cancellation.
   */
  complete?: Promise<unknown>;
  willUnload?: boolean;
}

export type SpectroBeforeNavigate = (callback: (navigation: SpectroNavigation) => void) => void;
export type SpectroAfterNavigate = (callback: (navigation: SpectroNavigation) => void) => void;

/**
 * Optional navigation helper for exact SvelteKit route IDs, called
 * once in the root layout with the app's own navigation functions:
 *
 *   spectroNavigation(beforeNavigate, afterNavigate);
 *
 * When wired, SPA navigation events and fetch-span `http.route`
 * attributes use `to.route.id` patterns; the pattern is applied in
 * `beforeNavigate` so load-function fetches and the navigation
 * event itself already carry the destination pattern, and reverted
 * if the navigation is cancelled (via `cancel()` or a rejected
 * `complete` promise). A null route ID (unmatched route, leaving
 * the app) falls back to normalized paths. When not wired, browser
 * navigation detection uses normalized paths exactly as before;
 * neither mode is required for correctness.
 *
 * Wiring is idempotent for the same pair of functions (layout
 * remounts and HMR re-evaluation do not double-register), and it
 * may be called before or after `init()`: a route pattern observed
 * before init is applied by `init()` under consent. The initial
 * navigation event is emitted by `init()` before any layout can
 * wire this helper, so it always carries the normalized path (plus
 * the linked server trace, spec 10.5); exact patterns apply from
 * the first SPA navigation and to fetch spans after wiring.
 * Back/forward navigation events carry the normalized path (the
 * browser popstate listener runs before Kit can supply the
 * destination pattern); the exact pattern applies to fetch spans
 * once `afterNavigate` confirms. While consent is off, navigation
 * callbacks store nothing.
 */
export function spectroNavigation(
  beforeNavigate: SpectroBeforeNavigate,
  afterNavigate: SpectroAfterNavigate,
): void {
  if (typeof beforeNavigate !== 'function' || typeof afterNavigate !== 'function') {
    throw new TypeError(
      'spectroNavigation(beforeNavigate, afterNavigate) requires the functions ' +
        "from '$app/navigation'",
    );
  }
  const marked = beforeNavigate as { [WIRED_MARK]?: unknown };
  if (marked[WIRED_MARK] === afterNavigate) {
    return;
  }
  try {
    marked[WIRED_MARK] = afterNavigate;
  } catch {
    // A frozen function object cannot be marked; the module-level
    // pair check below still makes repeated wiring idempotent.
  }
  if (wiredPair?.before === beforeNavigate && wiredPair.after === afterNavigate) {
    return;
  }
  wiredPair = { before: beforeNavigate, after: afterNavigate };
  try {
    beforeNavigate(onBeforeNavigate);
    afterNavigate(onAfterNavigate);
  } catch (error) {
    // Wiring outside component initialisation is a programmer
    // error and must surface; allow a corrected retry.
    wiredPair = undefined;
    try {
      delete marked[WIRED_MARK];
    } catch {
      // Nothing else to undo.
    }
    throw error;
  }
}

// ---- navigation state ------------------------------------------------

const WIRED_MARK = Symbol.for('@auricvex/spectro/navigation-wired');

let wiredPair: { before: SpectroBeforeNavigate; after: SpectroAfterNavigate } | undefined;
/** Route pattern observed before init, applied by init under consent. */
let pendingRoutePattern: string | undefined;
let hasPendingRoutePattern = false;
/** In-flight navigation whose pattern is applied but unconfirmed. */
let pendingNavigation:
  | { token: number; previous: string | undefined; complete: Promise<unknown> | undefined }
  | undefined;
let navigationToken = 0;

function onBeforeNavigate(navigation: SpectroNavigation): void {
  try {
    if (typeof navigation !== 'object' || navigation === null || navigation.to == null) {
      // Leaving the app or an external target: keep the current
      // pattern; there is no destination route to record.
      return;
    }
    navigationToken += 1;
    const token = navigationToken;
    // A superseding navigation inherits the last CONFIRMED
    // pattern as its revert target, not the unconfirmed
    // destination of the navigation it replaced: A -> B ->
    // cancel B must return to the page before A, never to A.
    pendingNavigation = {
      token,
      previous: pendingNavigation?.previous ?? currentRoutePattern(),
      complete: navigation.complete,
    };
    // Apply the destination pattern now, not in afterNavigate:
    // load-function fetches run before the navigation completes,
    // and the browser navigation event fires from the history
    // wrapper before afterNavigate. Both must carry the exact
    // pattern, not the page being left.
    applyRoutePattern(validRoutePattern(navigation.to.route?.id));
    if (typeof navigation.cancel === 'function') {
      const originalCancel = navigation.cancel;
      try {
        navigation.cancel = () => {
          revertPendingNavigation(token);
          originalCancel.call(navigation);
        };
      } catch {
        // A frozen navigation object: the complete-promise path
        // below still reverts on cancellation.
      }
    }
    if (navigation.complete !== undefined && typeof navigation.complete.then === 'function') {
      void navigation.complete.then(
        () => {
          if (pendingNavigation?.token === token) {
            pendingNavigation = undefined;
          }
        },
        () => {
          // Cancelled, aborted, or redirected. The token guard
          // keeps a superseded navigation from reverting the
          // pattern of the navigation that replaced it.
          revertPendingNavigation(token);
        },
      );
    }
  } catch {
    // Instrumentation never breaks the application.
  }
}

function onAfterNavigate(navigation: SpectroNavigation): void {
  try {
    // Token guard: a stale afterNavigate for a superseded
    // navigation must not confirm or overwrite the pending
    // navigation that replaced it. Kit passes different
    // objects to before/afterNavigate but the same `complete`
    // promise, so identity of that promise is the token.
    if (
      pendingNavigation !== undefined &&
      pendingNavigation.complete !== undefined &&
      typeof navigation === 'object' &&
      navigation !== null &&
      navigation.complete !== undefined &&
      navigation.complete !== pendingNavigation.complete
    ) {
      return;
    }
    // Confirmed: a late rejection of this navigation's complete
    // promise must not revert a pattern that is now current.
    pendingNavigation = undefined;
    navigationToken += 1;
    if (typeof navigation !== 'object' || navigation === null || navigation.to == null) {
      return;
    }
    applyRoutePattern(validRoutePattern(navigation.to.route?.id));
  } catch {
    // Instrumentation never breaks the application.
  }
}

function revertPendingNavigation(token: number): void {
  if (pendingNavigation?.token !== token) {
    return;
  }
  const { previous } = pendingNavigation;
  pendingNavigation = undefined;
  applyRoutePattern(previous);
}

function currentRoutePattern(): string | undefined {
  const instance = getActiveInstance();
  if (instance instanceof BrowserInstance) {
    return instance.enabled ? instance.routePattern : undefined;
  }
  return hasPendingRoutePattern ? pendingRoutePattern : undefined;
}

function applyRoutePattern(routePattern: string | undefined): void {
  const instance = getActiveInstance();
  if (instance instanceof BrowserInstance) {
    if (!instance.enabled) {
      // Consent off: store nothing. On grant, normalized paths are
      // used until the next navigation supplies a pattern; nothing
      // observed while off is backfilled (spec 7.4).
      return;
    }
    instance.setRoutePattern(routePattern);
    return;
  }
  if (getInstanceRecord() !== undefined) {
    // Shutting down or shut down: there is no later init to apply
    // a stored pattern to.
    return;
  }
  // Before init: remember the pattern (route structure only, no
  // user data) so init can apply it under consent.
  pendingRoutePattern = routePattern;
  hasPendingRoutePattern = true;
}

/** A route ID is a pattern like '/users/[id]'; anything else falls back. */
export function validRoutePattern(routeId: unknown): string | undefined {
  if (
    typeof routeId !== 'string' ||
    routeId.length === 0 ||
    routeId.length > 512 ||
    !routeId.startsWith('/') ||
    routeId.includes('?') ||
    routeId.includes('#') ||
    /\s/.test(routeId)
  ) {
    return undefined;
  }
  return routeId;
}

/**
 * Consume a route pattern observed before `init()` (wiring first,
 * init second). The caller applies it only under consent; while
 * consent is off it is dropped, not retained (spec 7.4).
 */
export function takePendingRoutePattern(): {
  present: boolean;
  routePattern: string | undefined;
} {
  const present = hasPendingRoutePattern;
  const routePattern = pendingRoutePattern;
  hasPendingRoutePattern = false;
  pendingRoutePattern = undefined;
  return { present, routePattern };
}
