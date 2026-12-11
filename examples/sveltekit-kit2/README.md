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

## Security note: unpatched upstream advisories

This example is a compatibility-test fixture only — it is never
deployed, and the library ships no `@sveltejs/kit` (it is an optional
peer dependency). The pinned SvelteKit 2.70.4 carries upstream
advisories with no patched Kit 2 release; the fixes landed only on
the Kit 3 line:

- `GHSA-3r8g-jcqq-3p5j` (high): DoS while parsing form data from a
  remote-functions `form` (patched in Kit >=3.1.1).
- `GHSA-6cf5-gc4q-fm3x` (moderate): private `query.batch` functions
  could collide (patched in Kit >=3.1.1).
- `GHSA-27mw-82g8-phjj` (low): prerender XSS (patched on Kit 3).
- `GHSA-pfhg-q3qv-9q6r` (low): redirect (patched on Kit 3).
- `GHSA-pxg6-pf52-xh8x` (low): `cookie`, via the Kit 2 adapter chain.

This fixture uses neither remote functions nor `query.batch`, and
`pnpm-workspace.yaml` ignores exactly these five GHSAs in
`pnpm audit` for that reason. Do not deploy this example or copy its
Kit 2 pin into a real application: for production, use SvelteKit
3.5.2 or later on the patched Kit 3 line. The `^2.70.0 || ^3.0.0` peer
range is retained as compatibility evidence for existing Kit 2
applications, not as a recommendation to stay on Kit 2.
