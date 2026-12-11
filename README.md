# spectro for JavaScript / TypeScript

**spectro makes collecting observability simple.**

One call per runtime, one required field, safe defaults: traces, logs,
and metrics over OTLP/HTTP, with redaction before export and
diagnostics that explain everything that was dropped. No
auto-instrumentation patching your libraries, no config file, no
build plugin, and no credentials anywhere near browser code.

> **Status: pre-release, Phase 1 in progress.** spectro is not yet
> published to npm and must not be used in production. The package
> scaffold, public types, and universal helpers are in place; the
> Node.js core is being built now, the browser entry and relay follow
> in Phase 2, and the SvelteKit integration in Phase 3. Unbuilt entry
> points throw a clear not-yet-implemented error — spectro never fakes
> telemetry collection. The table below states exactly what exists.

| Entry point                                                            | Status                                                                                 |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `@auricvex/spectro` (types, universal `traced()` / `logger`)           | Available in this repository; helpers are safe no-ops until a runtime `init()` lands   |
| `@auricvex/spectro/node`                                               | Phase 1 in progress — types and dispatch helpers present, `init()` not yet implemented |
| `@auricvex/spectro/testing`                                            | Phase 1 in progress — instance reset present, capture harness not yet implemented      |
| `@auricvex/spectro/browser`                                            | Coming in Phase 2                                                                      |
| `@auricvex/spectro/relay`                                              | Coming in Phase 2                                                                      |
| `@auricvex/spectro/sveltekit` and `@auricvex/spectro/sveltekit/client` | Coming in Phase 3                                                                      |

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
- **No silent loss.** Anything dropped — sampled out, queue full,
  consent off, export failed — increments a diagnostics counter.
- **Standard wire, standard names.** OTLP/HTTP only, OpenTelemetry
  semantic conventions wherever a convention exists. Any OTLP backend
  works; there is no vendor lock-in.
- **Secrets are unrepresentable where they must not go.** Upstream
  credentials exist only in server environment variables
  (`OTEL_EXPORTER_OTLP_HEADERS`). The browser configuration type has
  no credential fields at all.
- **Honest support claims.** A runtime or browser is "supported" only
  when CI tests it.

spectro is ESM-only: a dual ESM/CJS package risks two copies of the
library, one registering the telemetry providers while the other
creates spans into the void — silent data loss, the worst outcome for
an observability library. Node.js `>=22.15.0` is required.

## Node.js (Phase 1 in progress)

The intended server setup is one call. Endpoint and credentials come
from the environment, never from code:

```ts
// Example service — server entry point
import { init, logger, traced } from '@auricvex/spectro/node';

init({ serviceName: 'example-service' });
// OTEL_EXPORTER_OTLP_ENDPOINT=https://example.com/otel
// OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer <token>  (server env only)

await traced('example.operation', async () => {
  logger.info('operation complete', { 'example.outcome': 'ok' });
});
```

With no endpoint configured, spectro will run console-only and say so
explicitly; it never defaults to a localhost collector. This setup
does not collect telemetry yet — `init()` currently throws a
not-yet-implemented error while Phase 1 is built.

## SvelteKit (coming in Phase 3)

The finished integration is three files — `instrumentation.server.ts`,
`hooks.server.ts`, and `hooks.client.ts` — with the browser sending
telemetry to a same-origin relay intercepted by the server `handle`,
so upstream credentials never reach the browser. This is not built
yet; the `/sveltekit` entry points currently throw
not-yet-implemented errors.

## Browser and relay (coming in Phase 2)

One browser `init()` for navigation, Core Web Vitals, errors, user
actions, and fetch spans, with a consent gate that beats every
force-keep rule, and a same-origin relay that validates, redacts, and
stamps browser telemetry before forwarding it upstream. Not built yet.

## Security

Please report vulnerabilities privately — see
[SECURITY.md](SECURITY.md). Do not open a public issue for a security
report.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the repository layout,
toolchain, and verification gate.

## Licence

[MIT](LICENSE) © Ade M Ramdani
