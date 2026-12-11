# spectro for JavaScript / TypeScript

**spectro makes collecting observability simple.**

One call per runtime, one required field, safe defaults: traces, logs,
and metrics over OTLP/HTTP, with redaction before export and
diagnostics that explain everything that was dropped. No
auto-instrumentation patching your libraries, no config file, no
build plugin, and no credentials anywhere near browser code.

```ts
import { init, logger, traced } from '@auricvex/spectro/node';

init({ serviceName: 'example-service' });

await traced('example.operation', async () => {
  logger.info('operation complete', { 'example.outcome': 'ok' });
});
```

Endpoint and credentials come from the environment, never from code:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://example.com/otel
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20<token>  # server env only
```

> **Status: pre-release, Phase 2 (Node.js + browser + relay).**
> spectro is not yet published to npm and must not be used in
> production. The Node.js, browser, relay, and testing entries are
> built in this repository; the SvelteKit integration follows in
> Phase 3. Unbuilt entry points throw a clear not-yet-implemented
> error — spectro never fakes telemetry collection. The table below
> states exactly what exists.

| Entry point                                                            | Status                                                           |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `@auricvex/spectro` (types, universal `traced()` / `logger`)           | Available; helpers are safe no-ops until a runtime `init()`      |
| `@auricvex/spectro/node`                                               | Phase 1: `init()`, guard, logger, `traced()`, diagnostics        |
| `@auricvex/spectro/testing`                                            | Phase 1: fake OTLP upstream, captured telemetry, reset for tests |
| `@auricvex/spectro/browser`                                            | Phase 2: `init()`, navigation/vitals/errors/actions, fetch spans |
| `@auricvex/spectro/relay`                                              | Phase 2: standalone same-origin relay handler                    |
| `@auricvex/spectro/sveltekit` and `@auricvex/spectro/sveltekit/client` | Coming in Phase 3 — sketch below, not working yet                |

## Design contract

- **One call per runtime.** Server: one `init()`. Browser: one
  `init()`. SvelteKit: three small files, nothing else (Phase 3).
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

## Install

Not yet published to npm. The first release will be `0.1.0`; until
then, use the package from this repository's workspace (see
[`examples/node`](examples/node) for a runnable example). The
intended install, once published, is:

```sh
pnpm add @auricvex/spectro @opentelemetry/api
```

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

## SvelteKit (coming in Phase 3 — not working yet)

The finished integration will be three files, explicit wiring, no
Vite plugin. This sketch is the design target; the `/sveltekit`
entry points currently throw not-yet-implemented errors.

```ts
// src/instrumentation.server.ts
import { init } from '@auricvex/spectro/node';

init({
  serviceName: 'example-service',
  // endpoint + credentials come from OTEL_EXPORTER_OTLP_* env vars.
  sveltekit: {
    // Relay auth: validate the app session. Omit with
    // allowAnonymousRelay unset and the relay is fail-closed.
    relayAuth: async (request) => {
      const session = await getSession(request); // app code
      return session ? { subjectId: session.userId } : false;
    },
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

SvelteKit's native tracing must also be enabled in app config:
SvelteKit 3, in `vite.config.js`,
`sveltekit({ adapter: adapter(), tracing: { server: true } })`;
SvelteKit 2, in `svelte.config.js`,
`kit.experimental.{tracing,instrumentation}.server = true`.
spectro owns the providers SvelteKit's native spans flow through and
adds RED metrics and error handling around them; it never duplicates
the native spans.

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
