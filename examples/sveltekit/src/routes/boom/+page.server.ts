import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
  throw new Error('example server failure with internal detail');
};
