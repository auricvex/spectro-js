# Example service (Node.js)

A runnable generic Node.js example for `@auricvex/spectro/node`:
one `init()` call, a `traced()` operation, a correlated log line
whose secret and email attributes must arrive redacted, and a
captured exception. It is a workspace package for development and
CI only and is never published.

## Run it (no collector needed)

From the repository root, after `pnpm install`:

```sh
pnpm --filter @auricvex/spectro-example-node start
```

The `start` script builds the library first (`pnpm -w build`), then
runs `src/main.js`. With no endpoint in the environment, the example
starts the fake OTLP upstream from `@auricvex/spectro/testing`,
points spectro at it, flushes, and prints the received
span/log/metric/event counts plus a diagnostics summary. It exits
non-zero if the secret or email attribute arrives unredacted.

Expected output (counts may include runtime metrics):

```text
spectro example: received 1 span(s), 2 log(s), … metric(s), 0 event(s) at fake upstream http://127.0.0.1:…
spectro example: secret and email attributes arrived redacted
spectro example: diagnostics spansStarted=1 …
```

## Send to a real endpoint

Set the standard OpenTelemetry environment variables; the fake
upstream is then not started and received counts are unknown (the
example prints diagnostics instead):

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://example.com/otel \
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20<token> \
pnpm --filter @auricvex/spectro-example-node start
```

Upstream credentials belong in server environment variables only —
there is deliberately no headers field in spectro's config.

Per-signal endpoints (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`,
`OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`,
`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`) also select real mode and are
honoured as set — the fake upstream never silently overrides them.
Conversely, if header variables (`OTEL_EXPORTER_OTLP_HEADERS` or the
per-signal `…_HEADERS` forms) are set with no endpoint anywhere, the
example warns and ignores them in fake-upstream mode, so real
credentials are never sent to the local fake upstream.

With `OTEL_SDK_DISABLED=true` the example prints that the SDK is
disabled and exits cleanly without exporting anything; unset it to
run the example.

## Standalone fake upstream

For manual experiments with any OTLP/JSON exporter:

```sh
pnpm --filter @auricvex/spectro-example-node fake-upstream
# PORT=4318 overrides the default port
```

Point an application at it with
`OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` and watch
decoded counts arrive. Stop with Ctrl-C.
