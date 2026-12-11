import { logger } from '@auricvex/spectro/node';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params }) => {
  // The concrete ID is application data. It must never appear in
  // metric attributes: RED metrics key by the route pattern
  // '/users/[id]' (spec section 6.4).
  logger.info('user page loaded', { 'example.route': '/users/[id]' });
  return { id: params.id };
};
