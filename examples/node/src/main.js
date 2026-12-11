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
//   OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20<token> \
//   pnpm --filter @auricvex/spectro-example-node start
// Credentials belong in server environment variables only, never in
// code. With no endpoint anywhere, spectro would run console-only
// and say so; this example always configures an endpoint so the
// export path is exercised.
import { captureException, init, logger, traced } from '@auricvex/spectro/node';

function print(line) {
  process.stdout.write(`${line}\n`);
}

const envEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

// The testing entry is imported only for the local fake upstream.
// Production code must never import @auricvex/spectro/testing.
const upstream =
  envEndpoint === undefined || envEndpoint === ''
    ? await (await import('@auricvex/spectro/testing')).startFakeUpstream()
    : undefined;

let guard;
let failure;
try {
  guard = init({
    serviceName: 'example-service',
    environment: process.env.NODE_ENV ?? 'development',
    // With a real endpoint from the environment, spectro reads it (and
    // OTEL_EXPORTER_OTLP_HEADERS) itself; the explicit endpoint here is
    // only the fake upstream's URL.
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
    print(`spectro example: exported to ${envEndpoint} (received counts unknown)`);
  } else {
    const captured = await upstream.waitFor(
      (entry) => entry.spans.length >= 1 && entry.logs.length >= 1,
      { timeoutMs: 5000, description: 'example span and log' },
    );
    const serialized = JSON.stringify(captured);
    if (serialized.includes('example-secret-value')) {
      throw new Error('secret attribute was exported unredacted');
    }
    if (serialized.includes('person@example.com')) {
      throw new Error('email attribute was exported unredacted');
    }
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
