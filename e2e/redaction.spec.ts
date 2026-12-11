import { expectNoSecretInCapturedTelemetry } from '@auricvex/spectro/testing';

import { expect, test } from './fixtures.js';
import { spansNamed, waitForTelemetry } from './harness.js';

// Spec 12.2 case 2 (e2e layer): a token in a URL and in a log
// attribute/message is redacted before export, on both sides.
const SECRET = 'e2e-secret-token-value-12345';

test('secret in URL and log is redacted before export', async ({ page, example }) => {
  await page.goto(`${example.baseURL}/secret?token=${SECRET}`);
  await expect(page.getByRole('heading', { name: 'Secret demo' })).toBeVisible();
  await page.goto(`${example.baseURL}/?token=${SECRET}`);
  await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();

  const captured = await waitForTelemetry(
    example,
    (c) =>
      spansNamed(c, 'example.secret_demo').length >= 1 &&
      c.logs.some((l) => l.message.includes('secret demo ran')) &&
      c.events.some((e) => e.eventName === 'spectro.browser.navigation'),
    'secret demo span/log and browser navigation event',
  );

  expectNoSecretInCapturedTelemetry(example.upstream, SECRET);

  const log = captured.logs.find((l) => l.message.includes('secret demo ran'));
  expect(log?.attributes.apiKey).toBe('[REDACTED]');
  expect(log?.message).toContain('[REDACTED]');
});
