# Example service (SvelteKit 2.70.x compatibility variant)

The same application as `examples/sveltekit` — `src/` is a symlink to
`../sveltekit/src`, so the three spectro files and every route are
byte-identical — built against SvelteKit 2.70.4 + adapter-node 5.5.8
to prove the peer-range lower bound (`^2.70.0 || ^3.0.0`, D37).

Only configuration differs, per major (spec section 10.2):

- Kit 3: `vite.config.ts` with
  `sveltekit({ adapter, tracing: { server: true } })`,
  `instrumentation.server.ts` auto-detected.
- Kit 2: `svelte.config.js` with the adapter, `paths.base`, and
  `kit.experimental.{tracing,instrumentation}.server = true`.

The e2e suite runs a build + smoke matrix against this variant
(home 200, relay interception, `handleError` shape); the full
three-browser matrix runs on Kit 3.
