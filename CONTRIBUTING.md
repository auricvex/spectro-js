# Contributing to spectro-js

spectro is a standalone public library. Examples and tests use generic
values only (`example.com`, "Example service"); no consumer project is
named in this repository.

## Repository layout

- The publishable package `@auricvex/spectro` lives at the repository
  root (`src/`, built to `dist/` by tsdown). One package, subpath
  exports: `.`, `./node`, `./browser`, `./sveltekit`,
  `./sveltekit/client`, `./relay`, `./testing`, `./package.json`.
- `examples/*` are pnpm workspace members for development and CI
  only. They are never published; the tarball contains exactly
  `dist/`, `README.md`, `LICENSE`, and `package.json`.
- `test/` holds the Vitest suites. `scripts/` holds package checks
  run in CI.

The package version is `0.0.0` until the first release, planned as
`0.1.0`. Nothing has been published to npm yet, and Phase 4 (docs and
release) is not done. Publishing uses npm Trusted Publishing (OIDC)
with provenance; there is no long-lived npm token. See "Releases"
below.

## Toolchain

- Node.js `>=22.15.0` (CI pins `22.15.0` and `24.24.0` exactly).
  Note: tsdown declares Node `^22.18.0 || ^24.11.0`; the `unrun`
  devDependency lets it load its TypeScript config on the `22.15.0`
  floor too, so the test suite (including the example smoke test,
  which builds first) and a clean-consumer install of the built
  tarball all verify the floor. Release packaging builds on the
  current LTS.
- pnpm, pinned by the `packageManager` field in `package.json`.
  Install that pnpm version locally (CI installs it via
  `pnpm/action-setup`, which reads the field; Corepack no longer
  ships with Node 25+, so do not rely on it), then
  `pnpm install --frozen-lockfile`.
- TypeScript strict mode (`strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`), target ES2022, ESM only.
- Vitest for tests; `CHANGELOG.md` plus git tags for versioning
  (see "Releases").

### Lint and format: Biome

One tool, chosen once: [Biome](https://biomejs.dev) for both linting
and formatting. Evidence for the choice (2026-12-11, Biome 2.6.10 vs
ESLint 10.16.0 + typescript-eslint 8.75.0 + Prettier 3.10.2):

- typescript-eslint 8.75.0 supports TypeScript `>=4.8.4 <6.1.0`, so
  the ESLint route would force this library off current TypeScript
  (7.0.2). Biome parses TypeScript itself and has no such coupling.
- Biome is a single pinned dev dependency; the ESLint route is four
  or more (eslint, @eslint/js, typescript-eslint,
  eslint-config-prettier) plus Prettier, with matching config glue.
- Speed on this codebase: format 5 ms, full check ~90 ms. The check
  is cheap enough to run on every save and in every CI job.
- Rule coverage: the recommended preset plus explicit strict rules
  (`noExplicitAny`, `noNonNullAssertion`, `useImportType`,
  `noParameterAssign`, unused imports/variables as errors), import
  organization, and Biome's type-aware `noFloatingPromises` as an
  error — floating promises are exactly how telemetry code would
  leak unhandled rejections into an application.
- Trade-off, stated honestly: Biome has no `.svelte` file support and
  a smaller rule catalogue than typescript-eslint's type-checked set.
  This library ships no `.svelte` files; the Phase 3 example app can
  carry its own tooling if it needs it. `tsc` strict mode covers the
  type-safety ground a linter cannot.

Rules are fixed, never disabled to hide errors. The three overrides
in `biome.json` only relax `noConsole`: off in `scripts/` (command-
line check scripts whose output is their interface), and
warn/error-only in `src/core/config.ts`,
`src/browser/instrument.ts`, and `test/browser/api.test.ts`.
Lint warnings fail CI (`--error-on-warnings`).

## Verification gate

Nothing is done until it is verified. Before pushing:

```sh
pnpm format        # format + organize imports
pnpm check         # format check, lint, typecheck, boundaries, exports, changelog
pnpm test:coverage # Vitest with the coverage thresholds in vitest.config.ts
pnpm package       # build, publint, are-the-types-wrong, tarball, bundle gate, smoke
pnpm check:licenses
pnpm audit --audit-level=moderate
```

CI (`.github/workflows/ci.yml`) runs check and test-with-coverage
on Node 22.15.0 and 24.24.0 (the licence check runs in the check
job on the current-LTS leg), the package gate, and a clean-consumer
install of the built tarball on Node 22.15.0, on every push and pull
request; the e2e workflow runs the SvelteKit examples in Chromium,
Firefox, and WebKit, and the dependency audit
(`--audit-level=moderate`) runs weekly. A red CI stops the next
batch of work.

## Dependency notes

- `@opentelemetry/api` is a peer dependency (`^1.10.0`) so the
  application and spectro share one API instance; development pins
  `1.10.0` exactly.
- `@sveltejs/kit` is an optional peer (`^2.70.0 || ^3.0.0`), needed
  only by the `/sveltekit` subpaths. The library itself does not
  install or import Kit: the SvelteKit entry uses minimal structural
  types (`src/sveltekit/types.ts`) so it builds and loads without the
  optional peer. The examples install Kit 3 and Kit 2.70.x as
  compatibility fixtures for both ends of the peer range.
- OpenTelemetry SDK packages use caret ranges within their generation
  (3.x stable, 0.302.x exporters); the lockfile pins CI.
- `web-vitals` is a production dependency pinned exactly (`6.2.3`),
  used by the browser entry for Core Web Vitals. It is a regular
  dependency, so Node-only installs carry it too; only the browser
  entry imports it.
- No dependency may be added to the browser entry without a
  bundle-size report (budget: 50 KB gzip for the browser entry).

## Changelog

Every user-visible change gets an entry under `[Unreleased]` in
`CHANGELOG.md` in the same pull request. Pre-1.0, minor versions may
break API and the changelog documents every break; patch versions
never break. Privacy defaults are treated as stable: weakening one is
a breaking change at any version.

## Releases

The maintainer checklist, including the one-time first-release
bootstrap in exact order, is in [RELEASING.md](RELEASING.md).

Maintainer-only, by changelog and tag. Bump `version` in
`package.json`, move the `[Unreleased]` entries under a dated
`## [X.Y.Z]` heading in the same pull request, merge, then push the
`vX.Y.Z` tag. The release workflow re-runs the full gate, publishes
to npm via Trusted Publishing (OIDC, with provenance; no npm token),
and creates the GitHub Release from that changelog section. Manual
dispatch of the release workflow is a dry-run rehearsal only and
never publishes.

The first-ever publish is the exception, because npm Trusted
Publishing can only be configured on a package that already exists.
It is a one-time, maintainer-manual step: dispatch `bootstrap.yml`
with a short-lived npm token stored only as the temporary
`NPM_BOOTSTRAP_TOKEN` repository secret (never as a workflow input),
which publishes the `0.0.0` placeholder under the `bootstrap` dist
tag. Immediately afterwards, configure the Trusted Publisher for
`@auricvex/spectro` on npmjs.com, delete the secret, and revoke the
token. Every later release goes through the tag flow above. Until
that bootstrap and the first tag happen, spectro remains
pre-release: Phase 4 preparation is done (see `RELEASING.md` for
the first-release checklist) and nothing is on npm yet.
