# Examples

Workspace examples for development and CI. They are never published.

- `examples/node` — generic Node.js example (Phase 1).
- `examples/sveltekit` — sample SvelteKit 3 application (Phase 3):
  the three-file spectro wiring, routes for every e2e case, and a
  base-path build variant. See its README.
- `examples/sveltekit-kit2` — the identical app source (symlinked
  `src/`) built on SvelteKit 2.70.4, proving the peer-range lower
  bound (`^2.70.0 || ^3.0.0`, D37).

The Playwright suite that drives these apps lives in `e2e/` at the
repository root (it builds and spawns several variants, so it does
not belong to any single example). Run it with `pnpm test:e2e`.

Biome note: Biome has no `.svelte` support (D41), so `biome.json`
scopes `examples/**/*.svelte` and generated outputs
(`.svelte-kit/`, `build/`, `build-base/`, Playwright results) out of
lint/format. Library rules are unchanged; example TypeScript is
still Biome-checked, and components are checked by
`svelte-kit sync` + `tsc` (`pnpm --filter <example> check`).
