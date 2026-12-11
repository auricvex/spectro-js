# SvelteKit guide

SvelteKit is a first-class target: three small files, explicit
wiring, no Vite plugin. SvelteKit already emits first-party spans
for `handle`, `load`, form actions, and remote functions, so
spectro never duplicates them — it owns the providers those spans
flow through, adds RED metrics (request duration and status, keyed
by route pattern, never concrete path) and error handling around
them, serves the same-origin relay for browser telemetry, and
joins browser and server telemetry into one trace story.

`@sveltejs/kit` is an optional peer dependency (`^2.70.0 ||
^3.0.0`), verified against SvelteKit 3.5.2 and 2.70.4, both with
`adapter-node`. The Kit 2 line is unpatched upstream for known
advisories (including a high-severity remote-functions form DoS,
`GHSA-3r8g-jcqq-3p5j`, patched only in Kit >= 3.1.1), so **for
production use SvelteKit >= 3.5.2** on the patched Kit 3 line; the
Kit 2 end of the peer range is compatibility evidence, not a
recommendation. `adapter-static` has no server, so there is
nothing for the `/sveltekit` server entry to do: use the browser
entry with a generic endpoint, or a relay hosted elsewhere.

## The three files

```ts
// src/instrumentation.server.ts
import { init } from '@auricvex/spectro/node';

// Application code: validate the session (signature, expiry,
// revocation) and return its opaque user ID, or undefined.
declare function getSession(request: Request): Promise<{ userId: string } | undefined>;

init({
  serviceName: 'example-service',
  // endpoint + credentials come from OTEL_EXPORTER_OTLP_* env vars.
  sveltekit: {
    // Relay auth: validate the app session. Omit +
    // allowAnonymousRelay unset => relay fail-closed.
    relayAuth: async (request) => {
      const session = await getSession(request);
      return session ? { subjectId: session.userId } : false;
    },
  },
});
```

`getSession` is application code. spectro never derives identity
from cookies itself, and relay requests bypass application hooks,
so `relayAuth` is the one and only auth point for relay traffic.
The relay is fail-closed by default; anonymous mode
(`allowAnonymousRelay: true`) is the deliberate public-site opt-in
— read the warning in [Relay security](../relay-security.md)
first. If both are set, auth wins; set exactly one.

```ts
// src/hooks.server.ts
import { handle, handleError } from '@auricvex/spectro/sveltekit';

export { handle, handleError };
```

Composing with application hooks uses SvelteKit's `sequence`,
spectro first so relay interception and RED timing wrap the whole
application chain:

```ts
// src/hooks.server.ts, with application hooks
import { sequence } from '@sveltejs/kit/hooks';
import { handle as spectroHandle, handleError } from '@auricvex/spectro/sveltekit';

// The application's own handle hook.
declare const appHandle: Parameters<typeof sequence>[0];

export const handle = sequence(spectroHandle, appHandle);
export { handleError };
```

```ts
// src/hooks.client.ts
import { handleError, init } from '@auricvex/spectro/sveltekit/client';

init({ serviceName: 'example-service' }); // relay defaults to /__spectro
export { handleError };
```

Client `init()` takes the browser options — including the consent
gate (`enabled`, then `setEnabled()` at runtime) — with the relay
defaulting to `/__spectro` on the same origin. That is the
complete integration. If `instrumentation.server.ts` is missing,
the server `handle` passes application requests through
uninstrumented and answers relay paths with `503`, with a warning
naming the missing file — never a crash.

Runnable versions of exactly this wiring are in `examples/sveltekit`
(SvelteKit 3) and `examples/sveltekit-kit2` (the same application
source on SvelteKit 2.70.4) in the repository, exercised by the
three-browser Playwright e2e suite. The examples include a
demo-only `relayAuth` with a fixed, clearly fake session token so
the e2e suite can exercise it. **Never deploy or copy that demo
auth.**

## Native tracing configuration

Native tracing must also be enabled in application config, and the
syntax differs per major. SvelteKit 3 has no `svelte.config.js`;
the adapter and tracing live in `vite.config.ts`, and
`instrumentation.server.ts` is auto-detected:

```ts
// vite.config.ts (SvelteKit 3)
import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter(),
      tracing: { server: true },
    }),
  ],
});
```

SvelteKit 2 keeps the adapter in `svelte.config.js`, where native
tracing and `instrumentation.server.ts` are experimental flags.
The same object, as `svelte.config.js`:

```ts
// svelte.config.js (SvelteKit 2) — shown typed; the file is plain JS
import adapter from '@sveltejs/adapter-node';

const config = {
  kit: {
    adapter: adapter(),
    experimental: {
      tracing: { server: true },
      instrumentation: { server: true },
    },
  },
};

export default config;
```

Keep the app config and `sveltekit.nativeTracing` in agreement:
spectro warns when it expects native spans that never arrive, or
when native spans arrive while it is creating fallback spans. With
`sveltekit.nativeTracing: false` (native tracing off in app
config), spectro creates one server span per request, honouring
the incoming `traceparent`.

## Relay path, base path, and hook ordering

The server `handle` intercepts exactly `{relayPath}/v1/traces` and
`{relayPath}/v1/logs` (default `/__spectro/v1/traces` and
`/__spectro/v1/logs`; no trailing-slash variants) and delegates to
the relay. That prefix is reserved: interception wins over
application routes, so an app route matching `{relayPath}/...` is
unreachable. Choose a `relayPath` that does not collide with
application routes, and set the same value on the server
(`sveltekit.relayPath`) and the browser client (`relayPath`).

Because spectro runs first in `sequence`, relay requests bypass
application hooks entirely — deliberate, so telemetry does not
depend on application hook health. Relay requests produce no RED
metrics and no application trace spans; they are counted in relay
diagnostics.

Under a base path (`paths.base`, e.g. `'/base'`), request
pathnames include the base, so both sides need wiring: the server
strips the base before relay matching, and the browser client's
`relayPath` includes it:

```ts
// src/instrumentation.server.ts (base path '/base')
import { init } from '@auricvex/spectro/node';

declare function getSession(request: Request): Promise<{ userId: string } | undefined>;

init({
  serviceName: 'example-service',
  sveltekit: {
    basePath: '/base',
    relayAuth: async (request) => {
      const session = await getSession(request);
      return session ? { subjectId: session.userId } : false;
    },
  },
});
```

```ts
// src/hooks.client.ts (base path '/base')
import { handleError, init } from '@auricvex/spectro/sveltekit/client';

init({ serviceName: 'example-service', relayPath: '/base/__spectro' });
export { handleError };
```

With a custom relay path under a base, the same rule applies:
server `relayPath: '/telemetry'` with `basePath: '/base'`, client
`relayPath: '/base/telemetry'`. Without `basePath` configured
under a base deployment, relay interception misses; spectro warns
once, naming the suggested `basePath`, when a relay request
arrives under an unexpected prefix.

## Errors and `errorId`

Both `handleError` exports record the failure and return the same
generic shape — internal messages, stack traces, and database
details never reach the client through spectro:
`{ message: 'Internal Error', errorId: '<trace-id>' }`. The
`errorId` is the trace ID (or a generated correlation ID when no
trace is available), present in the error log record, so a user
can quote it and support can find the exact failure. Declare it on
`App.Error` so the error page can show it:

```ts
// src/app.d.ts
declare global {
  namespace App {
    interface Error {
      message: string;
      errorId?: string;
    }
  }
}

export {};
```

Expected errors (SvelteKit `error()` with a 4xx status) are
recorded at `warn` level without stack noise; unexpected errors
at `error` level with a fingerprint. One throw is one error log,
deduped across `handle`, `handleError`, and the browser's global
handlers. Application errors are always rethrown unchanged.

On HTML responses the server injects the sampled root span context
as a `<meta name="spectro-traceparent">` element; the browser
client reads and removes it at init and links the initial
navigation event to the server trace (a link, not a parent — the
server span ends before the client finishes loading). Same-origin
fetch calls then create client spans whose `traceparent` makes
the resulting server spans true children.

## Prerendering

Build-time prerendering is not a user request: no relay
interception, no RED metrics, and no traceparent meta baked into
the static HTML — a build-time trace ID in prerendered markup
would link every visitor to a build trace. Native spans created
while prerendering are dropped rather than exported. The browser
client still initialises normally for real visitors; the initial
navigation simply has no linked server trace.

## Optional navigation helper and universal `traced()`

Browser navigation detection works with no extra wiring, using
normalized paths. For exact SvelteKit route patterns, wire the
optional helper once in the root layout's script block, passing
the application's own navigation functions in (library code never
imports `$app/navigation` itself):

```ts
// src/routes/+layout.svelte — <script> block
import { afterNavigate, beforeNavigate } from '$app/navigation';
import { spectroNavigation } from '@auricvex/spectro/sveltekit/client';

spectroNavigation(beforeNavigate, afterNavigate);
```

When wired, navigation events and fetch-span route attributes use
`to.route.id` patterns; when not, normalized paths are used.
Neither mode is required for correctness. The initial navigation
event always carries the normalized path (plus the linked server
trace); exact patterns apply from the first SPA navigation.

Universal `load` functions use `traced()` and `logger` from the
root entry, which dispatch to whichever instance is active — a
real span during SSR and a real span on client navigation, from
one import:

```ts
// src/routes/universal/+page.ts (universal load)
import { logger, traced } from '@auricvex/spectro';

export const load = async (): Promise<{ message: string }> => {
  return traced('example.universal_load', async () => {
    logger.info('universal load ran', { 'example.load': 'universal' });
    return { message: 'universal load complete' };
  });
};
```

## Verified behaviour and honest limits

The e2e suite drives the example application in Chromium, Firefox,
and WebKit, and the matrix is green on all three. Browser
behaviour (full path, consent, redaction, errors, base path,
page-hide and tab-close flush, back-forward navigation) runs on
every browser; server-only assertions (native spans, RED metrics,
relay auth, the SvelteKit 2 smoke) run once on Chromium and skip
with a stated reason on Firefox and WebKit, so those server claims
are not per-browser claims.

The honest limits: a back/forward-cache (`pageshow.persisted`)
restore is **not proven** in headless browsers — the e2e test
proves the back-forward navigation event is emitted, but headless
browsers may not restore from bfcache, so spectro does not claim
bfcache coverage. There is no source-map upload, no session
replay, and no offline persistence. Kit 2 is compatibility
evidence only; production belongs on SvelteKit >= 3.5.2 (above).
