# spectro for JavaScript / TypeScript

[![npm version](https://img.shields.io/npm/v/@auricvex/spectro)](https://www.npmjs.com/package/@auricvex/spectro)
[![npm downloads](https://img.shields.io/npm/dm/@auricvex/spectro)](https://www.npmjs.com/package/@auricvex/spectro)
[![CI](https://github.com/auricvex/spectro-js/actions/workflows/ci.yml/badge.svg)](https://github.com/auricvex/spectro-js/actions/workflows/ci.yml)
[![E2E](https://github.com/auricvex/spectro-js/actions/workflows/e2e.yml/badge.svg)](https://github.com/auricvex/spectro-js/actions/workflows/e2e.yml)
[![Audit](https://github.com/auricvex/spectro-js/actions/workflows/audit.yml/badge.svg)](https://github.com/auricvex/spectro-js/actions/workflows/audit.yml)
[![License: MIT](https://img.shields.io/npm/l/@auricvex/spectro)](LICENSE)
[![Node](https://img.shields.io/node/v/@auricvex/spectro)](package.json)

**spectro makes collecting observability simple.**

One call per runtime, one required field, safe defaults: traces, logs,
and metrics over OTLP/HTTP, with redaction before export and
diagnostics that explain everything that was dropped. No
auto-instrumentation patching your libraries, no config file, no
build plugin, and no credentials anywhere near browser code.

## Quick start

```sh
pnpm add @auricvex/spectro @opentelemetry/api
```

`@opentelemetry/api` is a peer dependency, so the application and
spectro share exactly one API instance. Node.js `>=22.15.0` is
required.

Endpoint and credentials come from the environment, never from
code:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://example.com/otel
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20<token>  # server env only
```

### SvelteKit: the three files

These three files are the complete integration, exactly as
written — the `e2e/readme-setup` test extracts them from this
README, builds a SvelteKit application around them, and proves
browser telemetry reaches the upstream through the relay:

> **Warning — anonymous relay:** as written below, the relay
> accepts browser telemetry from anyone who can reach your site,
> with no authentication. Rate limits, validation, redaction, and
> canonicalization still apply, but they bound abuse rather than
> prevent forged telemetry or upstream cost. That is the right
> choice only for a public site with no sessions; if your
> application has sessions, use the `relayAuth` form below
> instead of `allowAnonymousRelay`. See
> [Relay security](docs/relay-security.md).

```ts
// src/instrumentation.server.ts
import { init } from '@auricvex/spectro/node';

init({
  serviceName: 'example-service',
  // endpoint + credentials come from OTEL_EXPORTER_OTLP_* env vars.
  sveltekit: {
    // Public site: browser telemetry is accepted anonymously
    // (the relay still rate-limits, validates, redacts, and
    // canonicalizes it). If your application has sessions,
    // replace this with relayAuth validating them, below; with
    // neither option set, the relay fails closed.
    allowAnonymousRelay: true,
  },
});
```

```ts
// src/hooks.server.ts
import { handle, handleError } from '@auricvex/spectro/sveltekit';

export { handle, handleError };
```

```ts
// src/hooks.client.ts
import { init, handleError } from '@auricvex/spectro/sveltekit/client';

init({ serviceName: 'example-service' }); // relay defaults to /__spectro
export { handleError };
```

For an application with sessions, replace `allowAnonymousRelay`
with a `relayAuth` callback that validates the session properly
(signature, expiry, revocation) and returns `false` to reject,
or `{ subjectId }` with an opaque user ID to accept:

```ts
// inside init({ sveltekit: { ... } }) in instrumentation.server.ts
relayAuth: async (request) => {
  const session = await getSession(request); // application code
  return session ? { subjectId: session.userId } : false;
},
```

spectro never derives identity from cookies itself, and
`relayAuth` is the one and only auth point for relay traffic.
If both `relayAuth` and `allowAnonymousRelay` are set, auth
wins and anonymous mode is ignored, so set exactly one.

Native tracing must also be enabled in application config —
see [Native tracing configuration](#native-tracing-configuration)
for the SvelteKit 3 and SvelteKit 2 syntax. For a Node.js
service without SvelteKit, one `init()` is the whole setup;
see [Node.js](#nodejs) below.

> **Status: `0.1.0`, first release.** The Node.js, browser,
> relay, SvelteKit, and testing entries are built in this
> repository and exercised by the test and e2e suites; the table
> below states exactly what exists. spectro never fakes telemetry
> collection.

| Entry point                                                            | Status                                                                |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `@auricvex/spectro` (types, universal `traced()` / `logger`)           | Available; helpers are safe no-ops until a runtime `init()`           |
| `@auricvex/spectro/node`                                               | Phase 1: `init()`, guard, logger, `traced()`, diagnostics             |
| `@auricvex/spectro/testing`                                            | Phase 1: fake OTLP upstream, captured telemetry, reset for tests      |
| `@auricvex/spectro/browser`                                            | Phase 2: `init()`, navigation/vitals/errors/actions, fetch spans      |
| `@auricvex/spectro/relay`                                              | Phase 2: standalone same-origin relay handler                         |
| `@auricvex/spectro/sveltekit` and `@auricvex/spectro/sveltekit/client` | Phase 3: server `handle`/`handleError`, client `init()`/`handleError` |

## Documentation

Guides and reference live in [`docs/`](docs/README.md): the
[Node.js](docs/guides/node.md), [browser](docs/guides/browser.md),
and [SvelteKit](docs/guides/sveltekit.md) guides, the
[configuration reference](docs/configuration.md) (every option,
checked in CI against the code), [privacy and
defaults](docs/privacy.md), [relay security](docs/relay-security.md),
and [migration and upgrade notes](docs/migration.md). Every
TypeScript example in the documentation is typechecked in CI.

## Design contract

- **One call per runtime.** Server: one `init()`. Browser: one
  `init()`. SvelteKit: three small files, nothing else.
- **One required field.** `serviceName` — from config, or from
  `OTEL_SERVICE_NAME` on the server. Everything else has a safe
  default or comes from standard `OTEL_*` environment variables.
- **Safe defaults.** Sampling, redaction, privacy, batching, and flush
  behaviour are correct for a small application with zero tuning.
  Email addresses are redacted by default.
- **Telemetry never crashes the app.** Invalid configuration throws
  at `init()`; after init, exporter and network failures are counted
  in `diagnostics()`, never thrown into application code.
- **No silent loss.** Anything spectro drops in a running process —
  sampled out, queue full, consent off, export failed — increments a
  diagnostics counter, so "we sent nothing" is explainable from
  `diagnostics()`. The honest limits: a process killed before flush,
  telemetry that was never created, or an upstream that accepts a
  batch and then discards it are outside what any in-process counter
  can report; flush/shutdown timeouts count what was still queued
  when they expire.
- **Standard wire, standard names.** OTLP/HTTP only, OpenTelemetry
  semantic conventions wherever a convention exists. Any OTLP backend
  works; there is no vendor lock-in.
- **Secrets are unrepresentable where they must not go.** Upstream
  credentials exist only in server environment variables
  (`OTEL_EXPORTER_OTLP_HEADERS`). The browser configuration type has
  no credential fields at all.
- **Honest support claims.** A runtime or browser is "supported"
  only when CI tests it.

spectro is ESM-only: a dual ESM/CJS package risks two copies of the
library, one registering the telemetry providers while the other
creates spans into the void — silent data loss, the worst outcome for
an observability library. Node.js `>=22.15.0` is required, and
`@opentelemetry/api` is a peer dependency so the application and
spectro share exactly one API instance.

## Node.js

One call starts traces, logs, and metrics over OTLP/HTTP:

```ts
// Example service — server entry point
import { captureException, init, logger, traced } from '@auricvex/spectro/node';

const guard = init({
  serviceName: 'example-service',
  environment: process.env.NODE_ENV,
  release: '1.2.3',
  // endpoint + credentials come from OTEL_EXPORTER_OTLP_* env vars.
});

await traced('example.operation', async () => {
  logger.info('operation complete', { 'example.outcome': 'ok' });
});

try {
  // application code
} catch (error) {
  captureException(error);
  throw error;
}

// On shutdown: flush within an overall timeout, then stop providers.
await guard.shutdown();
```

`traced()` starts a span, runs the function inside its context,
records the exception and error status if it throws, always ends the
span, and rethrows the original error unchanged. `logger` emits
structured records correlated with the active trace; `logger.child()`
merges attributes into every record. Helpers imported before
`init()` (or after shutdown) are safe no-ops, so library code can
import them unconditionally.

With no endpoint configured (config or environment), spectro exports
nothing, never defaults to a localhost collector, and logs exactly
one line at init:

```text
spectro: no OTLP endpoint configured — telemetry is console-only and is NOT being exported (service: example-service)
```

That is the development default, and it is impossible to mistake for
production export. A runnable version of this setup, verified
against a fake OTLP upstream with no collector needed, is in
[`examples/node`](examples/node):

```sh
pnpm --filter @auricvex/spectro-example-node start
```

### Configuration

Explicit config wins over `OTEL_*` environment variables, which win
over defaults. Invalid configuration (a missing `serviceName` after
the environment merge, a sampling ratio outside `0..1`, a malformed
endpoint) throws synchronously at `init()`, naming the field. There
are no `SPECTRO_*` environment variables.

| Option               | Default              | Environment equivalent                                                              |
| -------------------- | -------------------- | ----------------------------------------------------------------------------------- |
| `serviceName`        | from environment     | `OTEL_SERVICE_NAME`                                                                 |
| `environment`        | `NODE_ENV`           | —                                                                                   |
| `release`            | unset                | — (maps to `service.version` + `spectro.release`)                                   |
| `endpoint`           | unset → console-only | `OTEL_EXPORTER_OTLP_ENDPOINT` (per-signal `OTEL_EXPORTER_OTLP_*_ENDPOINT` honoured) |
| _(no config field)_  | —                    | `OTEL_EXPORTER_OTLP_HEADERS` — upstream credentials, server environment only        |
| `sampling.ratio`     | `1.0`                | `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG`                                   |
| `sampling.forceKeep` | `[]`                 | —                                                                                   |
| `redactEmail`        | `true`               | —                                                                                   |
| `logLevel`           | `'info'`             | —                                                                                   |
| `consoleLogs`        | `true`               | —                                                                                   |
| `runtimeMetrics`     | `true`               | — (event-loop delay, heap, GC)                                                      |
| `shutdownSignals`    | `true`               | — (flush on `SIGTERM`/`SIGINT`, then re-raise)                                      |
| `enabled`            | `true`               | `OTEL_SDK_DISABLED=true` is the stronger switch                                     |
| `resourceAttributes` | `{}`                 | `OTEL_RESOURCE_ATTRIBUTES` (allowlist-filtered)                                     |

#### SvelteKit server options

SvelteKit server options have exactly one configuration path:
`init({ sveltekit: { ... } })` in `instrumentation.server.ts`.
There is no separate handle factory — two ways to configure the
same thing is how options silently diverge.

| Option                          | Default        | Notes                                                                                          |
| ------------------------------- | -------------- | ---------------------------------------------------------------------------------------------- |
| `sveltekit.relayPath`           | `'/__spectro'` | Relay interception prefix; must match the browser client's `relayPath` (base-path rules below) |
| `sveltekit.basePath`            | unset          | SvelteKit `paths.base`, e.g. `'/base'`; stripped before relay matching                         |
| `sveltekit.relayAuth`           | unset          | Relay auth callback; unset + anonymous unset means fail-closed                                 |
| `sveltekit.allowAnonymousRelay` | `false`        | Explicit public-site opt-in; if `relayAuth` is also set, auth wins                             |
| `sveltekit.nativeTracing`       | `true`         | SvelteKit native tracing assumed on; `false` selects fallback spans                            |
| `sveltekit.relayLimits`         | documented     | Relay limit overrides; defaults in the table below                                             |

| `sveltekit.relayLimits` field | Default            |
| ----------------------------- | ------------------ |
| `maxWireBytes`                | `262144` (256 KiB) |
| `maxDecompressedBytes`        | `1048576` (1 MiB)  |
| `maxRecordsPerRequest`        | `1000`             |
| `preAuthPerIpPerMinute`       | `120`              |
| `perSubjectPerMinute`         | `60`               |
| `perIpPerMinute`              | `300` (post-auth)  |
| `authTimeoutMs`               | `2000`             |
| `upstreamTimeoutMs`           | `10000`            |

Endpoint rules: the endpoint is a base URL — signal paths append
after any path prefix (`https://example.com/otel` →
`https://example.com/otel/v1/traces`). Embedded credentials, query
strings, fragments, and a base ending in `/v1/traces|logs|metrics`
are rejected at init. Duplicate `init()` with an identical config
returns the existing guard (the HMR path); a differing
`serviceName`/`endpoint`/`environment`/`release` throws, because two
different services in one process is a bug. `init()` after
`shutdown()` throws; tests use the `/testing` reset instead.

### Redaction and sampling defaults

Redaction runs before batching and export — on span attributes and
events, log attributes and bodies, metric attributes, and console
output — so downstream never sees the original values:

- Credential-shaped keys (`password`, `apiKey`, `x-api-key`,
  `authToken`, `authorization`, `cookie`, …) are replaced with
  `[REDACTED]`, matched by tokenized key parts so separator and
  camelCase variants are covered while lookalikes like `author` are
  not. `session.id` is preserved; `session.token` is not.
- Value rules redact `Bearer`/`Basic` credentials, JWT-shaped
  strings, private-key blocks, `password=…`-style free text,
  Luhn-valid card numbers, and **email addresses by default**
  (`redactEmail: false` opts out). URL query strings and fragments
  are stripped wherever URLs appear.
- Complex values are walked recursively with depth, count, and size
  caps; circular structures become `[CIRCULAR]`. A custom
  `redactor` runs after the built-ins and its output is re-checked,
  so it cannot reintroduce a secret.

Sampling is parent-based and always-on at ratio `1.0` by default.
Set `sampling.ratio` to turn volume down, and
`sampling.forceKeep` rules (span name, route pattern, or attribute
values) to keep specific spans regardless of ratio. One exception:
force-keep does **not** override a sampled-out remote parent — a
child of an unsampled upstream trace stays unsampled in every mode,
because exporting it would create an orphan span and second-guess
the upstream decision. Force-keep applies to root spans and to
children of sampled parents. A sampler cannot know at span
start whether a span will end in error, so spectro does not claim
"keep all errors" for spans: errors are force-kept as log records
carrying the trace ID even when the span was sampled out, so the
failure is never invisible. Consent/`enabled: false` and
`OTEL_SDK_DISABLED` beat every force-keep rule.

### Diagnostics

`guard.diagnostics()` (or `diagnostics()` from the Node entry)
returns monotonic counters: spans started/sampled out/force-kept,
log records emitted, export attempts/failures/dropped, redactions
applied, queue-full and shutdown drops, and more. Counters that do
not apply to a runtime are `0`, never absent, and they contain no
attribute values, URLs, or credentials — they are safe to expose on
a health endpoint. `lastExportError`, when present, is sanitized to
an error name plus HTTP status only.

One ownership note: while a spectro instance is active, spectro owns
the OpenTelemetry diagnostic logger (`diag.setLogger`) — `init()`
installs its own so provider-registration refusals and exporter
complaints are surfaced instead of vanishing, replacing any diag
logger set before it. Do not install your own diag logger while
spectro is active; it would either replace spectro's (and re-hide
those failures) or be replaced by it.

## Testing

`@auricvex/spectro/testing` is a black-box harness: a fake OTLP
upstream that decodes what actually left the process, assertion
helpers, and the instance reset that permits a fresh `init()` in
tests. Production code must never import it — treat that as a
lint-level error in your own codebase.

```ts
import { init, logger, traced } from '@auricvex/spectro/node';
import {
  expectLog,
  expectNoSecretInCapturedTelemetry,
  expectSpan,
  resetSpectroForTests,
  startFakeUpstream,
} from '@auricvex/spectro/testing';

const upstream = await startFakeUpstream();
const guard = init({ serviceName: 'example-service', endpoint: upstream.url });

await traced('example.operation', async () => {
  logger.info('operation complete', { apiKey: 'example-secret' });
});
await guard.flush();

expectSpan(upstream, 'example.operation');
expectLog(upstream, 'operation complete', {
  attributes: { apiKey: '[REDACTED]' },
});
expectNoSecretInCapturedTelemetry(upstream, 'example-secret');

await resetSpectroForTests(); // shutdown + clear registry + clear captures
await upstream.close();
```

## SvelteKit

SvelteKit is a first-class target, not an adapter bolted onto the
generic entries: three small files, explicit wiring, no Vite
plugin. SvelteKit already emits first-party spans for `handle`,
`load`, form actions, and remote functions, so spectro never
duplicates them — it owns the providers those spans flow through,
adds RED metrics (request duration and status, keyed by route
pattern, never concrete path) and error handling around them,
serves the same-origin relay for browser telemetry, and joins
browser and server telemetry into one trace story. With
`sveltekit.nativeTracing: false` (native tracing off in app
config), spectro instead creates one server span per request,
honouring the incoming `traceparent`.

`@sveltejs/kit` is an optional peer dependency with range
`^2.70.0 || ^3.0.0`, verified against SvelteKit 3.5.2 and
2.70.4, both with `adapter-node` (6.0.7 and 5.5.8 respectively).
Unsupported versions fail at install through the peer range
rather than misbehaving at runtime. The Kit 2 line is unpatched
upstream for known advisories (including a high-severity
remote-functions form DoS, `GHSA-3r8g-jcqq-3p5j`, patched only in
Kit >=3.1.1), so for production use SvelteKit >=3.5.2 on the patched
Kit 3 line. The Kit 2 end of the peer range is retained as
compatibility evidence for existing Kit 2 applications, not as a
recommendation to stay on Kit 2; the Kit 2 example is a test-only
fixture and is never deployed (see
[`examples/sveltekit-kit2`](examples/sveltekit-kit2)). `adapter-static` has no
server, so there is nothing for the `/sveltekit` server entry to
do: use the browser entry with a generic endpoint, or a relay
hosted elsewhere, and leave the server entry unused.

### The three files

The canonical three files live in [Quick start](#quick-start)
above and are exercised verbatim by the `e2e/readme-setup`
test; they are not repeated here, so the copies cannot drift.
The client `init()` takes the browser options from the Browser
section below — including the consent gate (`enabled`, then
`setEnabled()` at runtime) — with the relay defaulting to
`/__spectro` on the same origin. If
`instrumentation.server.ts` is missing, the server `handle`
passes application requests through uninstrumented and answers
relay paths with `503`, with a warning naming the missing
file — never a crash.

Composing with application hooks uses SvelteKit's `sequence`,
spectro first so relay interception and RED timing wrap the whole
application chain:

```ts
// src/hooks.server.ts, with application hooks
import { sequence } from '@sveltejs/kit/hooks';
import { handle as spectroHandle, handleError } from '@auricvex/spectro/sveltekit';

// appHandle is the application's own handle hook.
export const handle = sequence(spectroHandle, appHandle);
export { handleError };
```

Runnable versions of this wiring, with e2e-only environment
variants (anonymous relay, base path, native-tracing-off,
custom relay path), a consent-cookie demo on the client, and a
demo-only `relayAuth` with a fixed, clearly fake session token
so the e2e suite can exercise it, are in
[`examples/sveltekit`](examples/sveltekit) (SvelteKit 3) and
[`examples/sveltekit-kit2`](examples/sveltekit-kit2) (the same
application source on SvelteKit 2.70.4). **Never deploy or copy
that demo auth** — a real application validates its own session
in `relayAuth`, as in Quick start.

### Native tracing configuration

Native tracing must also be enabled in application config, and
the syntax differs per major. SvelteKit 3 has no
`svelte.config.js`; the adapter and tracing live in
`vite.config.ts`, and `instrumentation.server.ts` is
auto-detected:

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

SvelteKit 2 keeps the adapter in `svelte.config.js`, where
native tracing and `instrumentation.server.ts` are experimental
flags:

```js
// svelte.config.js (SvelteKit 2)
import adapter from '@sveltejs/adapter-node';

/** @type {import('@sveltejs/kit').Config} */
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
when native spans arrive while it is creating fallback spans.

### Relay path, base path, and hook ordering

The server `handle` intercepts exactly
`{relayPath}/v1/traces` and `{relayPath}/v1/logs` (default
`/__spectro/v1/traces` and `/__spectro/v1/logs`; no
trailing-slash variants) and delegates to the relay. That prefix
is reserved: interception wins over application routes, so an app
route that would match `{relayPath}/...` is unreachable. Choose a
`relayPath` that does not collide with application routes, and
set the same value on the server (`sveltekit.relayPath`) and the
browser client (`relayPath`).

Because spectro runs first in `sequence`, relay requests bypass
application hooks entirely — auth hooks, i18n, and the rest never
see telemetry traffic. That is deliberate (telemetry must not
depend on application hook health), and it means
`sveltekit.relayAuth` is the one and only auth point for relay
traffic: it receives the raw request, and the application's
session hook has not run before it. Relay requests produce no
RED metrics and no application trace spans; they are counted in
relay diagnostics.

Under a base path (`paths.base`, e.g. `'/base'`), the request
pathname includes the base, so both sides need wiring: the
server strips the base before relay matching, and the browser
client's `relayPath` includes it:

```ts
// src/instrumentation.server.ts (base path '/base')
import { init } from '@auricvex/spectro/node';

init({
  serviceName: 'example-service',
  sveltekit: {
    basePath: '/base',
    relayAuth: async (request) => {
      const session = await getSession(request); // app code
      return session ? { subjectId: session.userId } : false;
    },
  },
});
```

```ts
// src/hooks.client.ts (base path '/base')
import { init, handleError } from '@auricvex/spectro/sveltekit/client';

init({ serviceName: 'example-service', relayPath: '/base/__spectro' });
export { handleError };
```

With a custom relay path under a base, the same rule applies:
server `relayPath: '/telemetry'` with `basePath: '/base'`, client
`relayPath: '/base/telemetry'`. Without `basePath` configured
under a base deployment, relay interception misses; spectro
warns once, naming the suggested `basePath`, when a relay
request arrives under an unexpected prefix.

### Errors and `errorId`

Both `handleError` exports record the failure and return the
same generic shape — internal messages, stack traces, and
database details never reach the client through spectro:

```ts
{ message: 'Internal Error', errorId: '<trace-id>' }
```

The `errorId` is the trace ID (or a generated correlation ID
when no trace is available), present in the error log record, so
a user can quote it and support can find the exact failure.
Declare it on `App.Error` so the error page can show it:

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
handlers. Application errors are always rethrown unchanged —
spectro never converts them into its own responses.

On HTML responses the server injects the sampled root span
context as a `<meta name="spectro-traceparent">` element; the
browser client reads and removes it at init and links the
initial navigation event to the server trace (a link, not a
parent — the server span ends before the client finishes
loading). Same-origin fetch calls then create client spans whose
`traceparent` makes the resulting server spans true children.

### Prerendering

Build-time prerendering is not a user request, and spectro
treats it that way: no relay interception, no RED metrics, and
no traceparent meta baked into the static HTML — a build-time
trace ID in prerendered markup would link every visitor to a
build trace. Native spans created while prerendering are dropped
rather than exported. The browser client still initialises
normally for real visitors; the initial navigation simply has no
linked server trace.

### Optional navigation helper and universal `traced()`

Browser navigation detection works with no extra wiring, using
normalized paths. For exact SvelteKit route patterns, wire the
optional helper once in the root layout, passing the
application's own navigation functions in (library code never
imports `$app/navigation` itself):

```svelte
<script>
  import { beforeNavigate, afterNavigate } from '$app/navigation';
  import { spectroNavigation } from '@auricvex/spectro/sveltekit/client';

  spectroNavigation(beforeNavigate, afterNavigate);
</script>
```

When wired, navigation events and fetch-span route attributes
use `to.route.id` patterns; when not, normalized paths are used.
Neither mode is required for correctness.

Universal `load` functions use `traced()` and `logger` from the
root entry, which dispatch to whichever instance is active — a
real span during SSR and a real span on client navigation, from
one import:

```ts
// src/routes/universal/+page.ts (universal load)
import { logger, traced } from '@auricvex/spectro';
import type { PageLoad } from './$types';

export const load: PageLoad = async () => {
  return traced('example.universal_load', async () => {
    logger.info('universal load ran', { 'example.load': 'universal' });
    return { message: 'universal load complete' };
  });
};
```

### Verified behaviour and honest limits

The e2e suite drives the example application in Chromium,
Firefox, and WebKit, and the matrix is green on all three.
Browser behaviour (full path, consent, redaction, errors, base
path, page-hide and tab-close flush, back-forward navigation)
runs on every browser; server-only assertions (native spans, RED
metrics, relay auth, the SvelteKit 2 smoke, and the
`e2e/readme-setup` test that extracts the Quick start three files
from this README and builds a real application around them) run
once on Chromium
and skip with a stated reason on Firefox and WebKit, so those
server claims are not per-browser claims. Final flush on real
tab close is tested in Chromium, Firefox, and WebKit (the
page-hide test dispatches that event synthetically; the real
tab-close test covers genuine teardown).

The honest limit: a back/forward-cache (`pageshow.persisted`)
restore is **not proven** in headless browsers. The e2e test
proves the back-forward navigation event is emitted and records
`persisted`, but headless browsers may not restore from bfcache,
so spectro does not claim bfcache coverage. The demo auth in the
examples is likewise not a pattern to copy: it exists only so
the e2e suite can exercise `relayAuth`, and must never be
deployed.

## Browser

One browser `init()` collects navigation, Core Web Vitals, errors,
minimal user actions, fetch spans (with `traceparent` propagation),
and logs, sending OTLP/JSON to the same-origin relay by default:

```ts
// Example service — browser entry point
import { init, logger, setEnabled, setUser } from '@auricvex/spectro/browser';

init({
  serviceName: 'example-service',
  // relayPath defaults to '/__spectro'; telemetry posts to
  // /__spectro/v1/traces and /__spectro/v1/logs on this origin.
  // Consent gate: nothing is collected before grant.
  enabled: () => document.cookie.includes('consent=granted'),
});

setUser({ id: 'example-user' }); // opaque ID only; no email/name fields exist
logger.info('checkout started');
// When the user changes their mind:
setEnabled(false); // removes instrumentations, purges queues, clears the user
```

The browser configuration type has no credential fields, by
construction — there is nowhere to put a token. Sampling is
session-based (default ratio `1.0`; set `sampling: { ratio: 0.1 }`
for high-traffic public sites); errors are force-kept in sampled-out
sessions under a rate cap, but consent beats force-keep always:
while consent is off, instrumentations are not installed and nothing
is collected or backfilled. Final flush on page hide uses
`sendBeacon` within a combined 56 KiB budget; delivery is
at-least-once, so backends must tolerate duplicate batches.
Sampled-out logs and events increment `logRecordsSampledOut` in
`diagnostics()`; `exportDropped` counts only export failures.

Generic mode posts directly to an OTLP endpoint instead of the
relay — for a same-origin proxy that injects credentials
server-side, or a collector with its own ingress controls:

```ts
init({ serviceName: 'example-service', endpoint: 'https://example.com/otel' });
```

`endpoint` and `relayPath` are mutually exclusive. A long-lived
token placed in browser code by hand is public credential
disclosure; the relay below is the recommended default.

## Relay

The relay holds upstream credentials server-side, validates and
limits what the browser sends, redacts again, stamps identity the
client cannot forge, and forwards canonical OTLP/JSON upstream.
Mount the standalone handler on your server at the browser
client's relay path:

```ts
// Example service — server route handling /__spectro/v1/*
import { createRelayHandler } from '@auricvex/spectro/relay';

const handler = createRelayHandler({
  serviceName: 'example-service',
  trustedOrigin: 'https://example.com', // exact origin; same-origin only
  // upstreamEndpoint + upstream credentials come from
  // OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_HEADERS.
  auth: async (request) => {
    const session = await getSession(request); // app code
    return session ? { subjectId: session.userId } : false;
  },
  getClientAddress: (request) => platformClientAddress(request), // app code
});

// In your framework's route handler:
export const POST = (request: Request) => handler(request);
```

The relay is fail-closed: without `auth` or an explicit
`allowAnonymous: true`, every request is rejected. It accepts
OTLP/JSON only (protobuf gets `415`), requires a matching `Origin`,
rate-limits before and after auth, caps wire/decompressed body size
and record counts, strips client-asserted identity (`user.id`,
`service.*`), and never forwards client `Authorization`/`Cookie`
headers or the original body. `handler.diagnostics()` exposes the
relay counters. A missing upstream endpoint (neither
`upstreamEndpoint` nor `OTEL_EXPORTER_OTLP_ENDPOINT`) throws at
handler creation, not on the first request.

## Security

Please report vulnerabilities privately — see
[SECURITY.md](SECURITY.md). Do not open a public issue for a security
report.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the repository layout,
toolchain, and verification gate.

## Licence

[MIT](LICENSE) © Ade M Ramdani
