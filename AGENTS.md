# AGENTS.md

Engineering notes for agents and maintainers working in this repo.

## What this is

spectro for JavaScript/TypeScript: simple observability collection for
Node.js, the browser, and SvelteKit over OTLP. A standalone public
library (`@auricvex/spectro`, ESM-only). One package at the repo root
with subpath exports: `.` (universal), `./node`, `./browser`,
`./sveltekit`, `./sveltekit/client`, `./relay`, `./testing`, plus
`./package.json`. `examples/*` are pnpm workspace members for
development and CI only and are never published. Examples and tests
use generic values only (`example.com`, "Example service"); no
consumer project is named in this repository.

## Stack

- pnpm (pinned via `packageManager`; CI uses `pnpm/action-setup` —
  Corepack no longer ships with Node 25+)
- TypeScript strict (`noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, …),
  `skipLibCheck: true`, target ES2022
- tsdown build: ESM, `.d.ts`, sourcemaps, output extensions pinned to
  `.js` / `.d.ts`, `node:` builtins external, dependencies and peers
  external so the application shares one `@opentelemetry/api` instance
- Biome format + lint (one tool; no ESLint/Prettier). Rules are fixed,
  never disabled to hide errors; lint warnings fail (`--error-on-warnings`)
- Vitest + v8 coverage on `src/`; thresholds are the measured
  baseline in `vitest.config.ts` (below the 90% template standard —
  ratchet up, never down)
- publint + attw (`--pack . --profile esm-only`) + tarball allowlist
  (derived from the `files` field, exports targets required) +
  browser bundle budget + clean-room pack-and-install smoke test +
  TypeScript consumer compile at the TS 5.0 floor and current TS +
  package-metadata gate + production licence allowlist
- Playwright e2e against the SvelteKit examples (separate workflow)

Runtime floor is Node `>=22.15.0`; build floor is higher (tsdown:
`^22.18.0 || ^24.11.0`, with the `unrun` devDependency letting it load
its TypeScript config on the floor too). `.nvmrc` pins the dev Node.
CI verifies the floor by installing the built tarball into a clean
consumer on Node 22.15.0. Do not lower the engines floor.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm check          # format, lint, typecheck, boundaries, exports, changelog
pnpm test:coverage
pnpm package        # build, publint, attw, tarball, bundle, smoke
pnpm check:licenses
pnpm test:e2e       # when SvelteKit/browser behaviour changed
just ci             # check + coverage + package
```

`pnpm check:bundle` assumes `dist/` is already built (`pnpm package`
builds first).

## Definition of done

`pnpm check`, `pnpm test:coverage`, and `pnpm package` all pass; CI
green on `main`; changelog entry under `[Unreleased]` for user-facing
changes. "It compiles" is not done — the package gate is the point.
Telemetry must never crash the application, and privacy defaults are
treated as stable: weakening one is a breaking change at any version.

## Boundaries (do not break)

- Core entry (`src/index.ts` + its imports): no Node builtin imports
  (`node:`-prefixed or bare), no DOM
  globals, no runtime package imports (type-only references to the
  `@opentelemetry/api` peer are exempt). Enforced by
  `scripts/check-boundaries.mjs` because the shared tsconfig includes
  the DOM lib. Platform code goes in `src/node/` / `src/browser/`.
- `./browser`, `./sveltekit/client`, and `./relay` graphs: no Node
  builtin imports (`node:`-prefixed or bare). The built browser and
  client bundles must stay within the 50 KB gzip budget, free of Node builtins and secret-handling code
  paths (`scripts/check-browser-bundle.mjs`). No dependency may be
  added to the browser entry without a bundle-size report. The budget
  may only be raised by an explicit decision, never silently.
- Browser configuration has no credential fields by construction;
  upstream credentials live server-side only (relay / Node env).
- `@opentelemetry/api` is a peer dependency so the application and
  spectro share one API instance; development pins it exactly.
  `@sveltejs/kit` is an optional peer, needed only by the
  `/sveltekit` subpaths; those entries must build, typecheck, and load
  without Kit installed. The Kit 2 example is a compatibility fixture
  for the peer-range lower bound, never deployed; its audit ignores in
  `pnpm-workspace.yaml` carry the justification and must stay until
  that example is dropped.
- `exports` map and tsdown entries must agree, `types` condition first,
  `./package.json` subpath present. Enforced by
  `scripts/check-exports.mjs`.
- Tarball contains only `dist/**`, `README.md`, `LICENSE`, and
  `package.json` (npm always includes the last three). Enforced by
  `scripts/check-tarball.mjs`.
- Every production dependency licence must be on the allowlist in
  `scripts/check-licenses.mjs`; adding one is a deliberate decision.
- No secrets in files, logs, or workflow inputs (dispatch inputs are
  not secret). Publishing is npm Trusted Publishing (OIDC) with
  provenance; the sole exception is the one-time bootstrap: a
  short-lived token in the `NPM_BOOTSTRAP_TOKEN` repository secret,
  used once to publish the `0.0.0` placeholder, then the secret is
  deleted and the token revoked. Never add a long-lived `NPM_TOKEN`.
- Dependency build scripts blocked unless allowlisted in `allowBuilds`
  with a reason. `minimumReleaseAge` (pnpm >= 11 default) refuses fresh
  versions; exclusions are commented and temporary.

## Releases

Hand-written changelog + tag (no Changesets, no release bot). Bump
`version` and date the changelog section in the same PR; merge; push
`vX.Y.Z`. The release workflow verifies agreement, runs the full gate,
creates the GitHub Release from the changelog section, and publishes
via OIDC with provenance. Pre-1.0, minor versions may break API and
the changelog documents every break; patch versions never break.
First-ever publish is the one-time bootstrap dispatch publishing the
`0.0.0` placeholder with the temporary `NPM_BOOTSTRAP_TOKEN` secret
(placeholder-first is mandatory; delete the secret and revoke the
token immediately after) — see CONTRIBUTING.md "Releases".
