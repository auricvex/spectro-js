// Example service: one init() call, a traced operation, a correlated
// log line with a secret attribute (redacted before export), and a
// captured exception — verified end to end against a fake OTLP
// upstream, so no real collector is needed.
//
// Run from the repository root:
//   pnpm --filter @auricvex/spectro-example-node start
//
// To send to a real OTLP endpoint instead, set the standard
// environment variables and the fake upstream is not started:
//   OTEL_EXPORTER_OTLP_ENDPOINT=https://example.com/otel \
//   OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer<token> \
//   pnpm --filter @auricvex/spectro-example-node start
// Per-signal endpoints (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, …_LOGS_…,
// …_METRICS_…) also select real mode: they are honoured as set,
// never silently overridden by the fake upstream's URL.
// Credentials belong in server environment variables only, never in
// code. With no endpoint anywhere, spectro would run console-only
// and say so; this example always configures an endpoint so the
// export path is exercised.

function print(line) {
  process.stdout.write(`${line}\n`);
}

// OTEL_SDK_DISABLED is the strongest switch: no providers, nothing
// exported. Say so plainly and exit cleanly instead of timing out
// waiting for telemetry that will never arrive. This check runs
// before spectro is imported, so a disabled run needs no build.
if ((process.env.OTEL_SDK_DISABLED ?? '').trim().toLowerCase() === 'true') {
  print(
    'spectro example: OTEL_SDK_DISABLED=true — the SDK is disabled and nothing ' +
      'will be exported; unset it to run the example.',
  );
  process.exit(0);
}

const ENDPOINT_VARS = [
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
];
const HEADER_VARS = [
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
  'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
  'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
];

const isSet = (name) => {
  const value = process.env[name];
  return value !== undefined && value.trim() !== '';
};

// Any endpoint in the environment — generic or per-signal — means
// real mode. Only with no endpoint anywhere does the fake upstream
// start, so a per-signal endpoint is never silently overridden by
// an explicit config endpoint (explicit config would win over all
// of them).
const useFakeUpstream = !ENDPOINT_VARS.some(isSet);

if (useFakeUpstream) {
  // Real upstream credentials must never be sent to the local fake
  // upstream (it captures request headers, redacted, but the values
  // have no business leaving the environment at all). Strip the
  // header variables for this process and warn, naming the
  // variables only — never their values.
  const present = HEADER_VARS.filter(isSet);
  if (present.length > 0) {
    for (const name of present) {
      delete process.env[name];
    }
    print(
      `spectro example: WARNING ${present.join(', ')} set with no endpoint — ` +
        'ignoring upstream headers in fake-upstream mode so real credentials ' +
        'are not sent to the local fake upstream.',
    );
  }
}

const { captureException, init, logger, traced } = await import('@auricvex/spectro/node');

// The testing entry is imported only for the local fake upstream.
// Production code must never import @auricvex/spectro/testing.
const testing = useFakeUpstream ? await import('@auricvex/spectro/testing') : undefined;
const upstream = testing === undefined ? undefined : await testing.startFakeUpstream();

let guard;
let failure;
try {
  guard = init({
    serviceName: 'example-service',
    environment: process.env.NODE_ENV ?? 'development',
    // With a real endpoint from the environment (generic or
    // per-signal), spectro reads it — and OTEL_EXPORTER_OTLP_HEADERS
    // — itself; the explicit endpoint here is only the fake
    // upstream's URL.
    ...(upstream === undefined ? {} : { endpoint: upstream.url }),
  });

  await traced(
    'example.operation',
    async () => {
      logger.info('operation complete', {
        'example.outcome': 'ok',
        // Both of these must arrive redacted: a credential-shaped key
        // and an email address (redacted by default).
        apiKey: 'example-secret-value',
        'user.email': 'person@example.com',
      });
    },
    { attributes: { 'example.kind': 'demo' } },
  );

  captureException(new Error('example failure'), {
    'example.context': 'demo',
  });

  await guard.flush();

  if (upstream === undefined) {
    print('spectro example: exported to the configured OTLP endpoint(s) (received counts unknown)');
  } else {
    const captured = await upstream.waitFor(
      (entry) => entry.spans.length >= 1 && entry.logs.length >= 1,
      { timeoutMs: 5000, description: 'example span and log' },
    );
    // Recursive decoded-value check (headers included): a substring
    // search over serialized JSON would miss escaped values.
    testing.expectNoSecretInCapturedTelemetry(upstream, 'example-secret-value');
    testing.expectNoSecretInCapturedTelemetry(upstream, 'person@example.com');
    print(
      `spectro example: received ${captured.spans.length} span(s), ` +
        `${captured.logs.length} log(s), ${captured.metrics.length} metric(s), ` +
        `${captured.events.length} event(s) at fake upstream ${upstream.url}`,
    );
    print('spectro example: secret and email attributes arrived redacted');
  }

  const diagnostics = guard.diagnostics();
  print(
    `spectro example: diagnostics spansStarted=${diagnostics.spansStarted} ` +
      `logRecordsEmitted=${diagnostics.logRecordsEmitted} ` +
      `errorsCaptured=${diagnostics.errorsCaptured} ` +
      `exportFailures=${diagnostics.exportFailures} ` +
      `redactionsApplied=${diagnostics.redactionsApplied}`,
  );
} catch (error) {
  failure = error;
} finally {
  await guard?.shutdown();
  await upstream?.close();
}

if (failure !== undefined) {
  print(`spectro example: FAILED: ${failure.message ?? failure}`);
  process.exitCode = 1;
}
