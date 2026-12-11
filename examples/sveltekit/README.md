# Example service (SvelteKit)

A real SvelteKit 3 application instrumented with `@auricvex/spectro`
using exactly the three files from the spec (section 10.2):

- `src/instrumentation.server.ts` — server `init()` from
  `@auricvex/spectro/node`, with a demo `relayAuth` session check.
  Setting `EXAMPLE_ALLOW_ANONYMOUS_RELAY=1` switches to the explicit
  anonymous-relay variant instead (auth and anonymous are never
  combined; auth would win).
- `src/hooks.server.ts` — `handle` + `handleError` from
  `@auricvex/spectro/sveltekit`.
- `src/hooks.client.ts` — client `init()` + `handleError` from
  `@auricvex/spectro/sveltekit/client`, with a consent-cookie demo.

Native SvelteKit tracing is enabled in `vite.config.ts`
(`sveltekit({ adapter, tracing: { server: true } })`, D37).

## Run

From the repository root:

```sh
pnpm install
pnpm build
pnpm --filter @auricvex/spectro-example-sveltekit build
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
  EXAMPLE_ALLOW_ANONYMOUS_RELAY=1 \
  pnpm --filter @auricvex/spectro-example-sveltekit start
```

Without `OTEL_EXPORTER_OTLP_ENDPOINT` spectro runs console-only and
says so. Upstream credentials belong in `OTEL_EXPORTER_OTLP_HEADERS`
(server environment only), never in code.

## Routes exercised by the e2e suite

`/` (user action, fetch to `+server`, client error), `/users/[id]`
(route-pattern metrics), `/form` (form action), `/api/ping`
(`+server` endpoint), `/boom` (unexpected error), `/missing`
(expected `error(404)`), `/api/stream` (streaming), `/api/slow`
(client abort), `/universal` (universal `traced()` from the root
entry), `/secret?token=...` (redaction demo).

## Base-path variant

```sh
EXAMPLE_BASE_PATH=/base VITE_EXAMPLE_BASE_PATH=/base \
  EXAMPLE_BUILD_DIR=build-base \
  pnpm --filter @auricvex/spectro-example-sveltekit build
EXAMPLE_BASE_PATH=/base PORT=4173 node examples/sveltekit/build-base
```

`sveltekit.basePath` strips the base before relay matching and the
client `relayPath` includes the base (spec section 10.3).

## SvelteKit 2 variant

`examples/sveltekit-kit2` shares this app's `src/` (symlink) and
differs only in config: SvelteKit 2.70.4, `svelte.config.js` with
`kit.experimental.{tracing,instrumentation}.server = true`, and
adapter-node 5.x. It proves the peer-range lower bound
(`^2.70.0 || ^3.0.0`, D37).
