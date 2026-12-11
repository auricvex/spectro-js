# E2E suite

Playwright end-to-end tests for the SvelteKit sample app (spec
section 12.1, `e2e/full-path` and friends). This directory lives at
the repository root rather than inside `examples/sveltekit` because
the harness builds and spawns several app variants (Kit 3, Kit 3
under `paths.base=/base`, Kit 2.70.x) and owns the Playwright
config, browser matrix, and CI workflow.

## How it works

- `global-setup.ts` builds the library and the example variants once
  (`E2E_SKIP_BUILD=1` skips; `E2E_BUILD_VARIANTS=kit3,base,kit2`
  selects a subset).
- `harness.ts` starts, per test, one example-app process
  (`node build`, adapter-node) and one fake OTLP upstream from the
  library's own `@auricvex/spectro/testing` entry (built dist,
  black-box OTLP/JSON decoding — no second capture implementation).
  The app is pointed at the upstream with
  `OTEL_EXPORTER_OTLP_ENDPOINT`, as a real deployment points at a
  collector. Per-test isolation keeps captures and relay rate
  limits from leaking between tests.
- `fixtures.ts` provides the default `example` fixture (Kit 3,
  anonymous relay). Variant tests call `startExample()` directly.

## Run

```sh
pnpm install
pnpm exec playwright install chromium firefox webkit
pnpm test:e2e                 # all three browsers
pnpm test:e2e:chromium        # Chromium only
```

Server-only assertions (native spans, RED metrics, relay auth,
Kit 2 smoke) run once on Chromium and skip with a stated reason on
Firefox/WebKit; browser behaviour (full path, consent, redaction,
errors, base path, pagehide/tab-close/bfcache) runs on all three.
`readme-setup.spec.ts` (spec 12.3 `e2e/readme-setup`) is likewise
Chromium-only: it extracts the three Quick start files and the
SvelteKit 3 `vite.config.ts` from the root README, scaffolds a
minimal application around them under
`examples/sveltekit/readme-verbatim/` (generated, gitignored),
typechecks and builds it, and proves browser telemetry reaches
the fake upstream through the relay those files configure.

Retries are zero on purpose: tab-close and bfcache results are
evidence per browser, and weakening a section 12.2 case requires a
decision record rather than a retry or a skip.
