import type { RequestHandler } from './$types';

// Slow endpoint for client-abort tests: the client disconnects long
// before this resolves, which must record error.type="aborted" and
// decrement active_requests exactly once (spec section 6.4).
export const GET: RequestHandler = async () => {
  await new Promise((resolve) => setTimeout(resolve, 10_000));
  return new Response('slow done', { headers: { 'content-type': 'text/plain' } });
};
