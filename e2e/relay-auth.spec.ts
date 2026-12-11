import { expect, test } from './fixtures.js';
import { eventsNamed, startExample, waitForTelemetry } from './harness.js';

// Relay auth demo (spec 8.4): without the session cookie the relay
// rejects browser telemetry (401, upstream receives no browser
// records); with it, telemetry flows and the subject is stamped.
// Server-config behaviour: run once, on Chromium.
test('relayAuth: unauthenticated rejected, session accepted and stamped', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'server-config assertions run on Chromium');
  const example = await startExample({ allowAnonymousRelay: false });
  try {
    const relayStatuses: number[] = [];
    page.on('response', (response) => {
      if (response.url().includes('/__spectro/')) {
        relayStatuses.push(response.status());
      }
    });

    await page.goto(`${example.baseURL}/`);
    await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();
    // Wait past one browser flush interval for the rejection.
    await expect.poll(() => relayStatuses, { timeout: 20_000 }).toContain(401);
    expect(eventsNamed(example.upstream.captured(), 'spectro.browser.navigation')).toEqual([]);

    await context.addCookies([
      { name: 'example-session', value: 'demo-only-not-a-real-session-token', url: example.origin },
    ]);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();

    const captured = await waitForTelemetry(
      example,
      (c) => eventsNamed(c, 'spectro.browser.navigation').length >= 1,
      'navigation event after session cookie set',
    );
    const navigation = eventsNamed(captured, 'spectro.browser.navigation')[0];
    expect(navigation?.resourceAttributes['spectro.relay.subject_id']).toBe('example-user');
  } finally {
    await example.dispose();
  }
});
