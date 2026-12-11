import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const exampleDir = new URL('../../examples/node/', import.meta.url);

function readExample(path: string): string {
  return readFileSync(new URL(path, exampleDir), 'utf8');
}

describe('testing/examples-node', () => {
  it('example sources are syntactically valid JavaScript', () => {
    for (const file of ['src/main.js', 'src/fake-upstream.js']) {
      const path = new URL(file, exampleDir).pathname;
      // Throws with the syntax error if node --check fails.
      execFileSync(process.execPath, ['--check', path], { encoding: 'utf8' });
    }
  });

  it('example is a private workspace package that builds the library first', () => {
    const manifest = JSON.parse(readExample('package.json')) as {
      name: string;
      private: boolean;
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
    };
    expect(manifest.name).toBe('@auricvex/spectro-example-node');
    expect(manifest.private).toBe(true);
    expect(manifest.dependencies['@auricvex/spectro']).toBe('workspace:*');
    expect(manifest.scripts['start']).toContain('pnpm -w build');
    expect(manifest.scripts['start']).toContain('node src/main.js');
  });

  it('example uses the Phase 1 Node API and the fake upstream', () => {
    const main = readExample('src/main.js');
    expect(main).toContain("import('@auricvex/spectro/node')");
    expect(main).toContain('init({');
    expect(main).toContain("serviceName: 'example-service'");
    expect(main).toContain('traced(');
    expect(main).toContain('logger.info(');
    expect(main).toContain('captureException(');
    expect(main).toContain('guard.flush()');
    expect(main).toContain('guard?.shutdown()');
    expect(main).toContain('OTEL_EXPORTER_OTLP_ENDPOINT');
    expect(main).toContain('@auricvex/spectro/testing');
  });

  it('example never sends real headers to the fake upstream or overrides per-signal env', () => {
    const main = readExample('src/main.js');
    // Per-signal endpoints select real mode (never silently
    // overridden by the fake upstream URL)…
    for (const name of [
      'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
      'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
    ]) {
      expect(main).toContain(name);
    }
    // …and header variables are stripped with a warning in fake
    // mode, so real credentials never reach the local fake upstream.
    expect(main).toContain('OTEL_EXPORTER_OTLP_HEADERS');
    expect(main).toContain('delete process.env[name]');
    expect(main).toContain('WARNING');
    expect(main).toContain('expectNoSecretInCapturedTelemetry');
  });

  it('example handles OTEL_SDK_DISABLED gracefully: clear message, clean exit', () => {
    const path = new URL('src/main.js', exampleDir).pathname;
    const output = execFileSync(process.execPath, [path], {
      encoding: 'utf8',
      env: {
        ...process.env,
        OTEL_SDK_DISABLED: 'true',
        OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer example-secret-value',
      },
    });
    expect(output).toContain('OTEL_SDK_DISABLED=true');
    expect(output).toContain('nothing');
    expect(output).not.toContain('example-secret-value');
  });

  it('example smoke against fake upstream: exit 0, telemetry received, redaction proven', () => {
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if (name.startsWith('OTEL_')) delete env[name];
    }
    const output = execFileSync('pnpm', ['--filter', '@auricvex/spectro-example-node', 'start'], {
      encoding: 'utf8',
      env,
      timeout: 55_000,
    });
    expect(output).toMatch(/received [1-9]\d* span\(s\), [1-9]\d* log\(s\)/);
    expect(output).toContain('secret and email attributes arrived redacted');
    expect(output).toContain('exportFailures=0');
    expect(output).not.toContain('example-secret-value');
  }, 60_000);
});
