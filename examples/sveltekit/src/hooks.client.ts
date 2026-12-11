import { handleError, init } from '@auricvex/spectro/sveltekit/client';

// Base-path deployments: the client relayPath must include paths.base
// (spec section 10.3). VITE_EXAMPLE_BASE_PATH is set at build time for
// the e2e base-path variant; a normal deployment hard-codes its base
// or leaves the default '/__spectro'.
const base = import.meta.env.VITE_EXAMPLE_BASE_PATH ?? '';
const relayPath = import.meta.env.VITE_EXAMPLE_RELAY_PATH ?? `${base}/__spectro`;

init({
  serviceName: 'example-service',
  relayPath,
  // Consent demo: the app reads its own consent cookie. While consent
  // is off, instrumentations are not installed and nothing is sent
  // (spec section 7.4). Runtime changes go through setEnabled().
  enabled: () => !document.cookie.split(';').some((part) => part.trim() === 'example-consent=off'),
});

export { handleError };
