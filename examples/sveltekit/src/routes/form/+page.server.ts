import { logger, traced } from '@auricvex/spectro/node';
import type { Actions } from './$types';

export const actions: Actions = {
  default: async ({ request }) => {
    const form = await request.formData();
    const name = String(form.get('name') ?? '');
    return traced('example.form_action', async () => {
      logger.info('form submitted', { 'example.form': 'greeting' });
      return { greeting: `Hello, ${name || 'example'}` };
    });
  },
};
