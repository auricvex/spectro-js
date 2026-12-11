import { handleError, handle as spectroHandle } from '@auricvex/spectro/sveltekit';
import { sequence } from '@sveltejs/kit/hooks';

// Kit 3 exports Handle from '@sveltejs/kit/hooks', Kit 2 from
// '@sveltejs/kit'; deriving it from sequence() compiles on both.
type Handle = Parameters<typeof sequence>[0];

// The application's own handle hook. Spectro goes first in the
// sequence so relay requests are answered before application
// hooks run (they never see telemetry traffic), and so RED
// timing covers the whole application chain. Transform order
// in sequence() is reverse handler order — this app transform
// runs first, spectro's traceparent injection second — so the
// meta cannot be stripped by the app transform.
const appHandle: Handle = async ({ event, resolve }) => {
  const response = await resolve(event, {
    transformPageChunk: ({ html }) => html.replace('</body>', '<!-- example-app-hook --></body>'),
  });
  response.headers.set('x-example-app-hook', '1');
  return response;
};

export const handle: Handle = sequence(spectroHandle, appHandle);
export { handleError };
