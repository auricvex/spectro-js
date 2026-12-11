import { describe, expect, it } from 'vitest';

import { createRelayHandler } from '../src/relay/index.js';
import {
  handleError as clientHandleError,
  init as clientInit,
  spectroNavigation,
} from '../src/sveltekit/client.js';
import { handle, handleError } from '../src/sveltekit/index.js';

describe('unbuilt entries fail honestly, never fake functionality', () => {
  it('relay handler is implemented (Phase 2)', () => {
    const handler = createRelayHandler({
      upstreamEndpoint: 'https://upstream.example.com',
      serviceName: 'example-service',
      trustedOrigin: 'https://example.com',
      allowAnonymous: true,
    });
    expect(handler.diagnostics().relayRequests).toBe(0);
  });

  it('sveltekit server handle/handleError name Phase 3', async () => {
    const event = {
      request: new Request('https://example.com/'),
      url: new URL('https://example.com/'),
      route: { id: '/' },
      getClientAddress: () => '127.0.0.1',
    };
    await expect(handle({ event, resolve: async () => new Response('ok') })).rejects.toThrow(
      /not yet implemented.*Phase 3/,
    );
    expect(() => handleError({ error: new Error('example'), event })).toThrow(
      /not yet implemented.*Phase 3/,
    );
  });

  it('sveltekit client is implemented (Phase 3)', () => {
    // No window/document in this environment: client init is the
    // browser entry and refuses to run on the server.
    expect(() => clientInit({ serviceName: 'example-service' })).toThrow(/requires a browser/);
    // handleError before init still returns the generic shape.
    const result = clientHandleError({ error: new Error('example') });
    expect(result.message).toBe('Internal Error');
    expect(result.errorId).toMatch(/^[0-9a-f-]{36}$/);
    // Navigation wiring registers callbacks without throwing.
    let registrations = 0;
    spectroNavigation(
      () => {
        registrations += 1;
      },
      () => {
        registrations += 1;
      },
    );
    expect(registrations).toBe(2);
  });
});
