# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Nothing yet. Entries for the next release go here.

## [0.1.0] - Unreleased

First release. Draft section: the date replaces `Unreleased` in this
heading in the same change that bumps `package.json` from `0.0.0` to
`0.1.0`, immediately before the `v0.1.0` tag (see `RELEASING.md`).
Until that tag is pushed and the release workflow publishes, nothing
below is on npm.

### Added

- Core entry (`@auricvex/spectro`): shared types and universal
  `traced()` / `logger` helpers that are safe no-ops until a runtime
  `init()` runs, so library code can import them unconditionally.
- Node entry (`@auricvex/spectro/node`, Phase 1): one-call `init()`
  starting traces, logs, and metrics over OTLP/HTTP; configuration
  from explicit config or `OTEL_*` environment variables with
  synchronous validation; redaction before export (credential-shaped
  keys and values, email addresses by default); parent-based sampling
  with `forceKeep` rules; diagnostics counters for everything dropped
  or sampled out; console-only mode with one explicit log line when
  no endpoint is configured, never a default localhost collector.
- Testing entry (`@auricvex/spectro/testing`, Phase 1): a fake OTLP
  upstream that decodes what actually left the process, assertion
  helpers including a no-secret-in-captured-telemetry check, and the
  instance reset that permits a fresh `init()` in tests.
- Browser entry (`@auricvex/spectro/browser`, Phase 2): navigation,
  Core Web Vitals, errors, minimal user actions, fetch spans with
  traceparent propagation, session sampling with error force-keep,
  the consent state machine, and spectro-owned OTLP/JSON transport
  with a 56 KiB combined final-flush budget. Relay-mode sends carry
  `x-spectro-client: 1` (fetch/keepalive) and `?spectro-beacon=1`
  (sendBeacon).
- Relay entry (`@auricvex/spectro/relay`, Phase 2): standalone
  same-origin OTLP/JSON validation, staged rate limits,
  canonicalization with identity stripping and server-side
  re-redaction, and upstream forwarding with server-side credentials.
  Fail-closed without auth or explicit anonymous opt-in; a missing
  upstream endpoint throws at handler creation. The
  `logRecordsSampledOut` diagnostics counter keeps sampled-out
  browser logs/events from inflating `exportDropped`.
- SvelteKit entries (`@auricvex/spectro/sveltekit` and
  `@auricvex/spectro/sveltekit/client`, Phase 3): server `handle` /
  `handleError` that own the providers SvelteKit's native spans flow
  through without duplicating them, RED metrics keyed by route
  pattern, the same-origin relay, and a client `init()` /
  `handleError` defaulting to the relay. Verified against SvelteKit
  3.5.2 and 2.70.4 (optional peer `^2.70.0 || ^3.0.0`), with example
  apps for both majors and a three-browser (Chromium, Firefox,
  WebKit) Playwright e2e suite in CI.
- Package gates (Phase 4): npm metadata asserted in `pnpm check`;
  tarball contents derived from the `files` allowlist with every
  exports target required; a TypeScript consumer snippet compiled
  against the packed tarball with TypeScript 5.0.4 (the supported
  floor) and current TypeScript in `pnpm package`; the CI clean
  consumer runs on both exact Node pins (22.15.0 floor and current
  LTS) with a `process.version` assertion and a real
  init/run/shutdown cycle. The README Quick start now leads with
  install and the SvelteKit three files exactly as written, and
  `e2e/readme-setup` extracts them from the README, builds a real
  application around them, and proves browser telemetry reaches
  the upstream through the relay (Chromium; browser behaviour
  remains three-browser via `e2e/full-path`).
- Documentation (Phase 4): guides for Node.js, the browser, and
  SvelteKit (the three-file wiring), a configuration reference
  covering every option of every entry, a privacy/defaults page, a
  relay security page (threat model, staged limits, canonicalization,
  anonymous-mode warning), and migration/upgrade notes including the
  0.x semver policy, under `docs/`. A CI docs gate
  (`pnpm check:docs`, part of `pnpm check`) extracts option names
  from the `src/` types and fails if the configuration reference
  drifts from the code, typechecks every TypeScript example in the
  documentation, and resolves documentation links.
- Release tooling: changelog-and-tag releases (this file plus a
  `vX.Y.Z` tag; the release workflow publishes via npm Trusted
  Publishing with provenance and creates the GitHub Release from the
  changelog section), a one-time maintainer-manual npm bootstrap
  workflow for the first publish, and consolidated CI with a weekly
  dependency audit.

### Known limits

- ESM only, Node.js `>=22.15.0`, and `@opentelemetry/api` `^1.10.0`
  as a peer dependency. Edge, Bun, Deno, and Cloudflare Workers are
  not claimed or CI-tested in this release.
- SvelteKit is an optional peer (`^2.70.0 || ^3.0.0`), verified
  against SvelteKit 3.5.2 and 2.70.4 with `adapter-node`. For
  production use SvelteKit `>=3.5.2`: the Kit 2 line is unpatched
  upstream for known advisories, and the Kit 2 end of the range is
  compatibility evidence, not a recommendation to stay on Kit 2.
- The relay accepts OTLP/JSON only (protobuf is rejected with
  `415`), is same-origin only with no CORS mode, and browser
  configuration has no credential, token, or DPoP provider fields:
  browser telemetry goes through the same-origin relay, or to a
  direct endpoint that needs no client credential.
- No auto-instrumentation by default (browser `fetch` spans are the
  single exception), no XHR instrumentation, and console capture is
  opt-in only. There is no offline persistence: the browser queue is
  in-memory and bounded, final flush on page hide is capped at a
  combined 56 KiB budget, and delivery is at-least-once, so
  backends must tolerate duplicate batches.
- A back/forward-cache (`pageshow.persisted`) restore is not proven
  in headless browsers and is not claimed as covered; real tab-close
  flush is tested in Chromium, Firefox, and WebKit.
- Pre-1.0: minor versions may break API, with every break documented
  here; patch versions never break. Privacy defaults are treated as
  stable from this release: weakening one is a breaking change at
  any version.
