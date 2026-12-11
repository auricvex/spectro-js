/**
 * spectro SvelteKit server entry: `handle` and `handleError`.
 * All options come from `init({ sveltekit: {...} })` in
 * `src/instrumentation.server.ts`; there is no separate handle
 * factory.
 *
 * Phase 3 status: the export shape is in place; the implementation
 * lands in Phase 3 and currently throws a clear
 * not-yet-implemented error rather than passing requests through
 * while pretending to instrument them.
 *
 * The event types below are minimal structural shapes for this
 * pre-release scaffold. Phase 3 switches them to the
 * `@sveltejs/kit` types (an optional peer dependency).
 */
import { notYetImplemented } from '../core/lifecycle.js';

export type { NodeConfig, SvelteKitServerOptions } from '../node/index.js';

/** Minimal structural shape of the SvelteKit request event used here. */
export interface SpectroRequestEvent {
  request: Request;
  url: URL;
  route: { id: string | null };
  getClientAddress(): string;
}

export type SpectroResolve = (
  event: SpectroRequestEvent,
  options?: {
    transformPageChunk?: (input: { html: string; done: boolean }) => string | undefined;
  },
) => Promise<Response>;

/**
 * SvelteKit `handle`: relay interception, RED metrics by route
 * pattern, and root-span enrichment. Never duplicates SvelteKit's
 * native spans.
 */
export async function handle(_input: {
  event: SpectroRequestEvent;
  resolve: SpectroResolve;
}): Promise<Response> {
  throw notYetImplemented('@auricvex/spectro/sveltekit handle', 'Phase 3');
}

/**
 * SvelteKit server `handleError`: records the exception and returns
 * a generic message with the trace ID as the user-facing error ID.
 */
export function handleError(_input: {
  error: unknown;
  event: SpectroRequestEvent;
  status?: number;
  message?: string;
  kind?: string;
}): { message: string; errorId: string } {
  throw notYetImplemented('@auricvex/spectro/sveltekit handleError', 'Phase 3');
}
