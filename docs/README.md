# spectro documentation

spectro makes collecting observability simple: one call per
runtime, one required field, safe defaults — traces, logs, metrics,
and browser events over OTLP/HTTP, with redaction before export
and diagnostics that explain everything that was dropped.

Start with the guide for your runtime, then use the reference
pages for the details:

- [Node.js guide](guides/node.md) — server `init()`, logger,
  `traced()`, RED metrics, diagnostics, testing.
- [Browser guide](guides/browser.md) — relay mode, consent,
  sampling, fetch spans, direct-endpoint mode.
- [SvelteKit guide](guides/sveltekit.md) — the three files, native
  tracing, relay path and base path, `errorId`, prerendering.
- [Configuration reference](configuration.md) — every option for
  the root, Node, browser, relay, and SvelteKit entries, with
  defaults and environment precedence. Checked in CI against the
  option types in `src/`, so it cannot silently drift.
- [Privacy and defaults](privacy.md) — what is collected per
  signal, redaction, the consent state machine, `session.id`,
  `setUser`, and the honest limits.
- [Relay security](relay-security.md) — threat model, fail-closed
  auth and the anonymous-mode warning, staged limits, JSON-only
  canonicalization, identity stamping, CSRF/origin, and
  client-address trust.
- [Migration and upgrade notes](migration.md) — the 0.x semver
  policy, migrating from a manual OpenTelemetry SDK composition,
  and from the upstream browser packages.

Every TypeScript example on these pages is typechecked in CI
against the real entry points (`pnpm check:docs`). Runnable
example applications live in `examples/` in the repository and are
exercised by the test and e2e suites.

Honest limits, up front: no session replay, no source-map upload,
no offline persistence, no XHR instrumentation, and
back/forward-cache restore is not proven in headless browsers.
Edge runtimes, Bun, and Deno are not claimed as supported. For
SvelteKit in production, use >= 3.5.2 on the patched Kit 3 line;
the Kit 2 peer range is compatibility evidence only.
