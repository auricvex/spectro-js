/**
 * Type-level regression fixture, checked by `svelte-check` in
 * both example apps (Kit 3 here, Kit 2 via the shared src
 * symlink) and wired into CI. Not imported by the app, so it
 * is never bundled; it exists so Handle assignability and
 * sequence() composition cannot silently regress.
 *
 * Kit 3 exports `Handle` from '@sveltejs/kit/hooks' and Kit 2
 * from '@sveltejs/kit', so the type is derived from
 * `sequence()`'s own parameter — the exact type composition
 * requires — which compiles identically on both majors.
 */

import { handle } from '@auricvex/spectro/sveltekit';
import { sequence } from '@sveltejs/kit/hooks';

type Handle = Parameters<typeof sequence>[0];

const handleCheck: Handle = handle;
const sequenceCheck: Handle = sequence(handle, async ({ event, resolve }) => resolve(event));

export { handleCheck, sequenceCheck };
