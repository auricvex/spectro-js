import { describe, expect, it } from 'vitest';

import { init as browserInit, setEnabled, setUser } from '../src/browser/index.js';
import { createRelayHandler } from '../src/relay/index.js';
import {
  handleError as clientHandleError,
  init as clientInit,
  spectroNavigation,
} from '../src/sveltekit/client.js';
import { handle, handleError } from '../src/sveltekit/index.js';

describe('unbuilt entries fail honestly, never fake functionality', () => {
  it('browser init/setUser/setEnabled name Phase 2', () => {
    expect(() => browserInit({ serviceName: 'example-service' })).toThrow(
      /not yet implemented.*Phase 2/,
    );
    expect(() => setUser({ id: 'example-user' })).toThrow(/not yet implemented.*Phase 2/);
    expect(() => setEnabled(true)).toThrow(/not yet implemented.*Phase 2/);
  });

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

  it('sveltekit client init/handleError/navigation name Phase 3', () => {
    expect(() => clientInit({ serviceName: 'example-service' })).toThrow(
      /not yet implemented.*Phase 3/,
    );
    expect(() => clientHandleError({ error: new Error('example') })).toThrow(
      /not yet implemented.*Phase 3/,
    );
    expect(() =>
      spectroNavigation(
        () => {},
        () => {},
      ),
    ).toThrow(/not yet implemented.*Phase 3/);
  });
});
