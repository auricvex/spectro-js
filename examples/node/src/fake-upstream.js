// Standalone fake OTLP upstream for manual experiments: point any
// OTLP/JSON exporter at it and watch decoded counts arrive.
//
//   pnpm --filter @auricvex/spectro-example-node fake-upstream
//   PORT=4318 pnpm --filter @auricvex/spectro-example-node fake-upstream
//
// Then run an application with
// OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
// Stop with Ctrl-C. Development only; production code must never
// import @auricvex/spectro/testing.
import { startFakeUpstream } from '@auricvex/spectro/testing';

const port = Number(process.env.PORT ?? 4318);

const upstream = await startFakeUpstream({
  port,
  onRequest: (request, captured) => {
    const parseNote = request.parseError === undefined ? '' : ` [${request.parseError}]`;
    process.stdout.write(
      `${request.method} ${request.path} (${request.bodyBytes} bytes) -> ` +
        `${captured.spans.length} span(s), ${captured.logs.length} log(s), ` +
        `${captured.metrics.length} metric(s), ${captured.events.length} event(s) total${parseNote}\n`,
    );
  },
});

process.stdout.write(
  `fake OTLP upstream listening at ${upstream.url} (POST /v1/traces, /v1/logs, /v1/metrics)\n`,
);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void upstream.close().then(() => {
      process.stdout.write('fake OTLP upstream stopped\n');
    });
  });
}
