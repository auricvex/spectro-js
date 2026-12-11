# Migration and upgrade notes

## Versioning policy

spectro follows Semantic Versioning with the usual pre-1.0
reading, stated explicitly so upgrades are predictable:

- **Pre-1.0, minor versions may break API** (`0.1.0` → `0.2.0`).
  Every break is documented in the changelog section for that
  release; read it before upgrading. **Patch versions never
  break.**
- The simplicity contract (one call per runtime, one required
  field, safe defaults) and the privacy defaults are treated as
  stable from `0.1.0`: weakening a privacy default is a breaking
  change at any version, including pre-1.0 minors, and will be
  called out as one.
- Wire-visible names are API: `spectro.*` event and attribute
  names, metric names, and the relay paths. Renaming one is a
  breaking change, because dashboards and alerts key on them.
- OpenTelemetry SDK major upgrades, SvelteKit peer-range changes,
  and unpinning the browser `web-vitals` dependency are explicit,
  changelogged decisions, never silent dependency bumps.
- Releases are changelog-and-tag: the GitHub release notes are the
  changelog section for the tag, and publishing is npm Trusted
  Publishing (OIDC) with provenance. There is no long-lived npm
  token to rotate or leak.

Upgrading within a minor line: bump the dependency, run your test
suite, and check `diagnostics()` after deploy — a configuration
spectro no longer accepts throws at `init()` in development rather
than failing silently in production, and unknown keys from a newer
config warn once instead of crashing an older spectro, so a
rolling deploy with mixed versions does not take the app down.

## Migrating from a manual OpenTelemetry SDK composition

If you currently compose the OpenTelemetry JS SDK yourself —
tracer/meter/logger providers, batch processors, OTLP exporters,
resource detectors, propagators, context manager — spectro
replaces that composition, not the wire format. Your backend,
dashboards, and `OTEL_*` environment variables keep working;
spectro speaks OTLP/HTTP JSON with standard semantic conventions.

What maps to what:

| Manual composition                                                             | spectro                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NodeTracerProvider` / `MeterProvider` / `LoggerProvider` registration         | One `init()` from `@auricvex/spectro/node`. Providers are registered exactly once; duplicate `init()` with the same config is idempotent.                                                                                                                                                                                                                                                                                                                                |
| Batch span/log processors + OTLP exporters                                     | Built in, with spectro's own bounded queues so drops are counted exactly in `diagnostics()`. Batch sizes and delays are not configurable in v1 — if you tuned them, check the defaults are acceptable (queue 2048, batch 512, 5 s delay; metrics every 60 s).                                                                                                                                                                                                            |
| `OTEL_EXPORTER_OTLP_ENDPOINT` / `_HEADERS`                                     | Honoured as-is, including per-signal endpoint overrides. Credentials stay in the environment; there is no headers config field to move them into.                                                                                                                                                                                                                                                                                                                        |
| Sampler env (`OTEL_TRACES_SAMPLER`, `_ARG`)                                    | Honoured when config `sampling` is unset; `sampling.ratio` + `sampling.forceKeep` replace it when set.                                                                                                                                                                                                                                                                                                                                                                   |
| Resource detectors / `OTEL_RESOURCE_ATTRIBUTES`                                | Merged, then allowlist-filtered. Hostname/PID/container/cloud attributes you may currently export will **stop** being exported — this is deliberate; see [Privacy and defaults](privacy.md). If a dashboard keys on them, it needs rework.                                                                                                                                                                                                                               |
| Manual spans via `trace.getTracer(...)`                                        | `traced(name, fn, options)` for the common case; the escape hatch `guard.otel.tracer()` / `.meter()` / `.logger()` returns OpenTelemetry API objects for everything else. Escape-hatch telemetry flows through spectro's processors, so redaction, caps, and sampling still apply. Providers themselves are never exposed, so custom processors cannot be registered — if you depend on a custom span processor, that is a blocker to raise before migrating, not after. |
| `@opentelemetry/api` version                                                   | spectro takes it as a peer dependency (`^1.10.0`) so the application and spectro share exactly one API instance. Keep your direct dependency; it must satisfy the peer range.                                                                                                                                                                                                                                                                                            |
| Auto-instrumentation (`@opentelemetry/auto-instrumentations-node`, `sdk-node`) | **Not replaced.** spectro patches no libraries by default. If you rely on automatic HTTP/database spans, either keep that instrumentation registered alongside spectro (it will flow through spectro's providers if spectro initializes first — verify in your own tests, this combination is not CI-tested by spectro) or add `traced()` around the operations you care about. Do not register two tracer providers and expect both to receive spans.                   |
| Shutdown/flush plumbing                                                        | `guard.flush()` / `guard.shutdown(timeoutMs)` with an overall timeout budget; signal handling (`SIGTERM`/`SIGINT` flush, then re-raise) is on by default (`shutdownSignals`).                                                                                                                                                                                                                                                                                            |
| gRPC OTLP or protobuf exporters                                                | Not supported. spectro exports OTLP/HTTP JSON only; point it at a collector that accepts `http/json` (most do) or keep a collector hop that translates.                                                                                                                                                                                                                                                                                                                  |

Migration order that keeps you safe: add spectro alongside the
existing setup in a branch, point both at the same backend with
different `serviceName`s, compare trace/log/metric shapes and
volume, move dashboards, then remove the manual composition.
Redaction will change attribute values you may currently see
(credential-shaped keys, emails, URL queries) — that is the point,
but expect dashboard queries matching on those values to need
updating.

## Migrating from upstream browser packages

The OpenTelemetry Browser SIG packages
(`@opentelemetry/browser-api`, `@opentelemetry/browser-instrumentation`,
`@opentelemetry/browser-sdk`) are experimental, and the classic
browser instrumentations are deprecated or heading there. spectro
ships its own minimal browser instrumentations instead — measured
bundle size, privacy-safe defaults, and consent gating are the
reasons — so migration is a replacement, not a wrapper:

- **Remove the upstream browser packages and their
  instrumentations before enabling spectro's.** Classic and new
  instrumentations for the same API record every call twice, and
  spectro's fetch wrapper plus another fetch instrumentation does
  the same. One collector per signal.
- **Events, not just spans:** navigation, web vitals, errors, and
  user actions arrive as OTLP log records with `spectro.browser.*`
  event names (see [Privacy and defaults](privacy.md)); fetch and
  manual instrumentation remain spans. Dashboards built on
  upstream event names need remapping.
- **No credentials in the browser, ever.** If your current browser
  setup sends an API key header to a vendor endpoint, that key is
  public — rotate it, and move to the same-origin relay (the
  default) or a credential-injecting proxy. spectro's browser
  config has no field to put the key in, by construction.
- **Consent and sampling semantics differ:** spectro collects
  nothing before consent grant and backfills nothing; sampling is
  per-tab-session with error force-keep under a cap. If your
  current setup buffers pre-consent events, that behaviour ends.
- **What you lose:** XHR instrumentation (fetch only in v1),
  long-task events, and any upstream instrumentation spectro does
  not ship. Session replay, source-map upload, and offline
  persistence are explicit non-goals, not roadmap promises — if
  you depend on them, spectro is not yet a replacement for that
  part of your stack.

## SvelteKit version notes

`@sveltejs/kit` is an optional peer (`^2.70.0 || ^3.0.0`), verified
against SvelteKit 3.5.2 and 2.70.4 with `adapter-node`. The Kit 2
line is unpatched upstream for known advisories (including a
high-severity remote-functions form DoS, `GHSA-3r8g-jcqq-3p5j`,
patched only in Kit >= 3.1.1), so **for production use SvelteKit

> = 3.5.2** on the patched Kit 3 line. The Kit 2 end of the peer
> range is compatibility evidence for existing Kit 2 applications,
> not a recommendation to stay on Kit 2. Native-tracing configuration
> syntax differs per major; the
> [SvelteKit guide](guides/sveltekit.md) shows both.
