# Contributing to spectro-js

spectro is a standalone public library. Examples and tests use generic
values only (`example.com`, "Example service"); no consumer project is
named in this repository.

## Repository layout

- The publishable package `@auricvex/spectro` lives at the repository
  root (`src/`, built to `dist/` by tsdown). One package, subpath
  exports: `.`, `./node`, `./browser`, `./sveltekit`,
  `./sveltekit/client`, `./relay`, `./testing`.
- `examples/*` are pnpm workspace members for development and CI
  only. They are never published; the tarball contains exactly
  `dist/`, `README.md`, and `LICENSE`.
- `test/` holds the Vitest suites. `scripts/` holds package checks
  run in CI.

The package version is `0.0.0` until the first release: the first
changeset (minor) takes it to `0.1.0`. Publishing uses npm trusted
publishing (OIDC) with provenance; there is no long-lived npm token.

## Toolchain

- Node.js `>=22.15.0` (CI pins `22.15.0` and `24.24.0` exactly).
  Note: tsdown declares Node `^22.18.0 || ^24.11.0`; the `unrun`
  devDependency lets it load its TypeScript config on the `22.15.0`
  floor too, so the test suite (including the example smoke test,
  which builds first) and a clean-consumer install of the built
  tarball all verify the floor. Release packaging builds on the
  current LTS.
- pnpm via Corepack (`packageManager` in `package.json`):
  `corepack enable`, then `pnpm install`.
- TypeScript strict mode (`strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`), target ES2022, ESM only.
- Vitest for tests, changesets for versioning.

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

Rules are fixed, never disabled to hide errors. The single override
in `biome.json` allows `console` in `scripts/` only, because those
are command-line check scripts whose output is their interface.
Lint warnings fail CI (`--error-on-warnings`).

## Verification gate

Nothing is done until it is verified. Before pushing:

```sh
pnpm format        # format + organize imports
pnpm check         # format check, lint, typecheck
pnpm test          # Vitest
pnpm package       # build, publint, are-the-types-wrong, tarball contents
pnpm check:licenses
pnpm audit
```

CI runs check, test (Node 22.15.0 and 24.24.0), package (including a
clean-consumer install on Node 22.15.0), and audit workflows on every
push and pull request. A red CI stops the next batch of work.

## Dependency notes

- `@opentelemetry/api` is a peer dependency (`^1.10.0`) so the
  application and spectro share one API instance; development pins
  `1.10.0` exactly.
- `@sveltejs/kit` is an optional peer (`^2.70.0 || ^3.0.0`), needed
  only by the `/sveltekit` subpaths. It is not installed for
  development yet; Phase 3 adds it when the SvelteKit entry switches
  from minimal structural types to the real Kit types.
- OpenTelemetry SDK packages use caret ranges within their generation
  (3.x stable, 0.302.x exporters); the lockfile pins CI.
- `web-vitals` is deliberately **not** declared yet: it belongs to
  the Phase 2 browser entry and will be added pinned exactly when
  that code lands, so Node-only installs do not carry it unused.
- No dependency may be added to the browser entry without a
  bundle-size report (budget: 50 KB gzip for the browser entry).

## Changesets

User-visible changes need a changeset: `pnpm changeset`. Pre-1.0,
minor versions may break API and changesets document every break;
patch versions never break. Privacy defaults are treated as stable:
weakening one is a breaking change at any version.
