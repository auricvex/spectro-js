import { logger, traced } from '@auricvex/spectro/node';
import type { PageServerLoad } from './$types';

// Redaction demo: a token in the URL query, in a log attribute, and
// in a log message must arrive at the upstream as [REDACTED]
// (spec sections 6.6, 12.2 case 2). The e2e suite visits
// /secret?token=<value> and asserts the value never reaches the
// fake upstream in any record.
export const load: PageServerLoad = async ({ url }) => {
  const token = url.searchParams.get('token') ?? 'example-secret-token';
  return traced(
    'example.secret_demo',
    async () => {
      logger.info(`secret demo ran with token=${token}`, {
        apiKey: token,
        'example.route': '/secret',
      });
      return { ok: true };
    },
    { attributes: { 'example.token': token } },
  );
};
