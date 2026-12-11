import { logger, traced } from '@auricvex/spectro';
import type { PageLoad } from './$types';

// Universal load: traced()/logger from the ROOT entry dispatch to
// whichever instance is active — a real span during SSR and a real
// span on client navigation, from one import (spec section 4.9).
export const load: PageLoad = async () => {
  return traced('example.universal_load', async () => {
    logger.info('universal load ran', { 'example.load': 'universal' });
    return { message: 'universal load complete' };
  });
};
