import { init } from '@auricvex/spectro/node';

// WARNING: demo-only auth with a fixed, clearly fake token so
// the e2e suite can exercise relayAuth. Never copy this: a real
// app validates its own session (signature, expiry, revocation)
// here. spectro never derives identity from cookies itself;
// relayAuth is the one and only auth point for relay traffic
// (spec sections 8.4, 10.3).
const DEMO_SESSION_TOKEN = 'demo-only-not-a-real-session-token';
async function getSession(request: Request): Promise<{ userId: string } | undefined> {
  const cookie = request.headers.get('cookie') ?? '';
  const present = cookie
    .split(';')
    .some((part) => part.trim() === `example-session=${DEMO_SESSION_TOKEN}`);
  return present ? { userId: 'example-user' } : undefined;
}

// The e2e suite runs the anonymous variant (public-site mode) by
// setting EXAMPLE_ALLOW_ANONYMOUS_RELAY=1. Auth and anonymous are
// never combined: if both were set, auth would win and anonymous
// would be ignored (spec section 8.4), so this file picks exactly one.
const allowAnonymousRelay = process.env.EXAMPLE_ALLOW_ANONYMOUS_RELAY === '1';
// Set when the app is built/served under paths.base (spec 10.3): the
// request pathname includes the base, so spectro strips it before
// relay matching. The browser client's relayPath includes the base.
const basePath = process.env.EXAMPLE_BASE_PATH || undefined;
// E2E variants: nativeTracing off (fallback span mode) and a
// custom relay path. A normal deployment hard-codes these.
const nativeTracing = process.env.EXAMPLE_NATIVE_TRACING !== '0';
const relayPath = process.env.EXAMPLE_RELAY_PATH || undefined;

init({
  serviceName: 'example-service',
  // endpoint + credentials come from OTEL_EXPORTER_OTLP_* env vars.
  sveltekit: {
    nativeTracing,
    ...(relayPath === undefined ? {} : { relayPath }),
    ...(basePath === undefined ? {} : { basePath }),
    ...(allowAnonymousRelay
      ? { allowAnonymousRelay: true }
      : {
          // Relay auth: validate the app session. Omit +
          // allowAnonymousRelay unset => relay fail-closed.
          relayAuth: async (request: Request) => {
            const session = await getSession(request);
            return session ? { subjectId: session.userId } : false;
          },
        }),
  },
});
