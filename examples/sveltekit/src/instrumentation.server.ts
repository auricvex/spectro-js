import { init } from '@auricvex/spectro/node';

// Demo session check for relay auth: a real app validates its own
// session cookie here. spectro never derives identity from cookies
// itself; relayAuth is the one and only auth point for relay traffic
// (spec sections 8.4, 10.3).
async function getSession(request: Request): Promise<{ userId: string } | undefined> {
  const cookie = request.headers.get('cookie') ?? '';
  const present = cookie
    .split(';')
    .some((part) => part.trim().startsWith('example-session=') && part.trim().length > 16);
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

init({
  serviceName: 'example-service',
  // endpoint + credentials come from OTEL_EXPORTER_OTLP_* env vars.
  sveltekit: {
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
