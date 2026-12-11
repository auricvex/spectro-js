/**
 * spectro SvelteKit client entry: browser `init()` with SvelteKit
 * defaults, client `handleError`, and the optional navigation
 * helper.
 *
 * Phase 3 status: the export shape is in place; the implementation
 * lands in Phase 3 (on the Phase 2 browser entry) and currently
 * throws clear not-yet-implemented errors.
 */

import type { BrowserConfig } from '../browser/index.js';
import { notYetImplemented } from '../core/lifecycle.js';
import type { SpectroGuard } from '../types.js';

export type { BrowserConfig } from '../browser/index.js';
export {
  captureException,
  diagnostics,
  logger,
  setEnabled,
  setUser,
  traced,
} from '../browser/index.js';

/** Start browser telemetry with SvelteKit defaults (relay '/__spectro'). */
export function init(_config: BrowserConfig): SpectroGuard {
  throw notYetImplemented('@auricvex/spectro/sveltekit/client init()', 'Phase 3');
}

/**
 * SvelteKit client `handleError`: captures the error through the
 * browser pipeline and returns a generic message with a correlation
 * ID as the user-facing error ID.
 */
export function handleError(_input: {
  error: unknown;
  event?: unknown;
  status?: number;
  message?: string;
  kind?: string;
}): { message: string; errorId: string } {
  throw notYetImplemented('@auricvex/spectro/sveltekit/client handleError', 'Phase 3');
}

/**
 * Optional navigation helper for exact SvelteKit route IDs, called
 * once in the root layout with the app's own navigation functions:
 *
 *   spectroNavigation(beforeNavigate, afterNavigate);
 */
export function spectroNavigation(
  _beforeNavigate: (callback: (navigation: unknown) => void) => void,
  _afterNavigate: (callback: (navigation: unknown) => void) => void,
): void {
  throw notYetImplemented('spectroNavigation()', 'Phase 3');
}
