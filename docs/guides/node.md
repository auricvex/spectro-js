# Node.js guide

One `init()` call starts traces, logs, and metrics over OTLP/HTTP.
This guide is the short path; every option is in the
[configuration reference](../configuration.md#node-entry-auricvexspectronode),
and the defaults are explained in
[Privacy and defaults](../privacy.md).

## Setup

Install spectro and the OpenTelemetry API peer:

```sh
pnpm add @auricvex/spectro @opentelemetry/api
```

Node.js `>=22.15.0` is required (the OpenTelemetry SDK 3 floor).
spectro is ESM-only: a CommonJS build would risk the dual-package
hazard, where one copy registers the providers and another creates
spans into the void.

```ts
// Example service — server entry point
import { captureException, init, logger, traced } from '@auricvex/spectro/node';

const guard = init({
  serviceName: 'example-service',
  environment: process.env.NODE_ENV ?? 'development',
  release: '1.2.3',
  // endpoint + credentials come from OTEL_EXPORTER_OTLP_* env vars.
});

await traced('example.operation', async () => {
  logger.info('operation complete', { 'example.outcome': 'ok' });
});

try {
  // application code
} catch (error) {
  captureException(error);
  throw error;
}

// On shutdown: flush within an overall timeout, then stop providers.
await guard.shutdown();
```

Endpoint and credentials come from the environment, never from
code:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://example.com/otel
OTEL_EXPORTER_OTLP_HEADERS=authorization=<redacted><token>  # server env only
```

With no endpoint configured anywhere, spectro exports nothing,
never defaults to a localhost collector, and logs exactly one line
at init saying telemetry is console-only and not being exported.
That is the development default, and it cannot be mistaken for
production export. An env-only `init()` (no argument) works when
`OTEL_SERVICE_NAME` and the endpoint variables are set.

## Day-to-day API

- `traced(name, fn, options?)` starts a span, runs `fn` inside its
  context, records the exception and error status if `fn` throws,
  always ends the span, and rethrows the original error unchanged.
- `logger` emits structured records correlated with the active
  trace; `logger.child(attributes)` merges attributes into every
  record. Console output (on by default) is the same redacted
  record that is exported, one JSON object per line.
- `captureException(error, attributes?)` records an error without
  throwing. Errors are force-kept as log records carrying the
  trace ID even when the span was sampled out.
- Helpers imported before `init()` (or after shutdown) are safe
  no-ops, so library code can import them unconditionally.
  Universal code shared with the browser imports `logger` /
  `traced` from the root entry `@auricvex/spectro` instead; they
  dispatch to whichever instance is active.
- `guard.flush(timeoutMs?)` and `guard.shutdown(timeoutMs?)`
  resolve even on export failure; the timeout is an overall budget
  across signals, and records still queued at expiry increment
  `shutdownDropped`. Flush on `SIGTERM`/`SIGINT` is wired by
  default (`shutdownSignals`), then the signal is re-raised.
- `guard.otel.tracer()` / `.meter()` / `.logger()` is the escape
  hatch to OpenTelemetry API objects. Anything created through it
  flows through spectro's processors, so redaction, caps, and
  sampling still apply. Providers are never exposed.

Sampling is parent-based and always-on at ratio `1.0` by default.
Turn volume down with `sampling: { ratio: 0.1 }`, and keep specific
spans with `sampling.forceKeep` rules — see the
[configuration reference](../configuration.md#samplingconfig-node).

## HTTP RED metrics without SvelteKit

The SvelteKit layer records RED metrics automatically. A generic
Node server uses the two helpers directly; `route` must be the
route **pattern**, never a concrete path, and method/`error.type`
are normalized inside:

```ts
import { httpServerRequestStarted, recordHttpServerRequest } from '@auricvex/spectro/node';

export async function handleExampleRequest(): Promise<void> {
  const startedAt = performance.now();
  const done = httpServerRequestStarted('GET');
  try {
    // application code; statusCode is whatever it produced
    recordHttpServerRequest({
      method: 'GET',
      route: '/users/[id]',
      statusCode: 200,
      durationSeconds: (performance.now() - startedAt) / 1000,
    });
  } finally {
    done(); // idempotent: decrements active_requests exactly once
  }
}
```

## Diagnostics

`guard.diagnostics()` returns monotonic counters for everything
spectro dropped, sampled out, redacted, or failed to export —
safe to expose on a health endpoint, with no attribute values,
URLs, or credentials:

```ts
import { diagnostics } from '@auricvex/spectro/node';

export function telemetryHealth(): { exportFailures: number; consentDropped: number } {
  const snapshot = diagnostics();
  return {
    exportFailures: snapshot.exportFailures,
    consentDropped: snapshot.consentDropped,
  };
}
```

"We sent nothing" is always explainable from these counters; the
honest limit is a process killed before flush, which no in-process
counter can report.

## Testing

`@auricvex/spectro/testing` is a black-box harness: a fake OTLP
upstream that decodes what actually left the process, assertion
helpers, and the instance reset that permits a fresh `init()` in
tests. Production code must never import it.

```ts
import { init, logger, traced } from '@auricvex/spectro/node';
import {
  expectLog,
  expectNoSecretInCapturedTelemetry,
  expectSpan,
  resetSpectroForTests,
  startFakeUpstream,
} from '@auricvex/spectro/testing';

const upstream = await startFakeUpstream();
const guard = init({ serviceName: 'example-service', endpoint: upstream.url });

await traced('example.operation', async () => {
  logger.info('operation complete', { apiKey: 'example-secret' });
});
await guard.flush();

expectSpan(upstream, 'example.operation');
expectLog(upstream, 'operation complete', {
  attributes: { apiKey: '[REDACTED]' },
});
expectNoSecretInCapturedTelemetry(upstream, 'example-secret');

await resetSpectroForTests(); // shutdown + clear registry + clear captures
await upstream.close();
```

A runnable version of the Node setup, verified against a fake
upstream with no collector needed, is in `examples/node` in the
repository:

```sh
pnpm --filter @auricvex/spectro-example-node start
```

## Limits

- No auto-instrumentation: spectro patches no libraries, so
  database/HTTP-client spans exist only where you call `traced()`
  (or the escape hatch), plus SvelteKit's native spans in that
  integration.
- OTLP/HTTP JSON only — no gRPC, no protobuf, no Prometheus
  endpoint.
- Edge runtimes, Bun, and Deno are not claimed as supported: the
  core and relay use fetch-standard APIs, but v1 tests Node and
  browsers only.
- Batch sizes, queue sizes, and export intervals are fixed
  defaults in v1, not configuration options.
