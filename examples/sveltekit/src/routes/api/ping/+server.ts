import { logger } from '@auricvex/spectro/node';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
  logger.info('ping handled', { 'example.endpoint': '/api/ping' });
  return json({ ok: true });
};
