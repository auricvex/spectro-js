import { type ChildProcess, spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  type CapturedLogRecord,
  type CapturedSpan,
  type CapturedTelemetry,
  type FakeUpstream,
  startFakeUpstream,
} from '@auricvex/spectro/testing';

/**
 * E2E harness: one example-app process + one fake OTLP upstream per
 * test, so captures never leak between tests and relay rate limits
 * (60/min per subject) never accumulate across a suite.
 *
 * The fake upstream is the library's own `/testing` harness reused
 * through the built dist (black-box OTLP/JSON decoding), not a second
 * capture implementation: assertions see exactly what left the app
 * process on the wire. The app is pointed at it with the standard
 * OTEL_EXPORTER_OTLP_ENDPOINT env var, exactly as a real deployment
 * points at a collector.
 */

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

export type ExampleVariant = 'kit3' | 'kit3-base' | 'kit3-notracing' | 'kit3-relaypath' | 'kit2';

const BUILD_DIRS: Record<ExampleVariant, string> = {
  kit3: join(repoRoot, 'examples/sveltekit/build'),
  'kit3-base': join(repoRoot, 'examples/sveltekit/build-base'),
  'kit3-notracing': join(repoRoot, 'examples/sveltekit/build-notracing'),
  'kit3-relaypath': join(repoRoot, 'examples/sveltekit/build-relaypath'),
  kit2: join(repoRoot, 'examples/sveltekit-kit2/build'),
};

/** Inherited OTEL_* / EXAMPLE_* must never leak into a test app. */
function scrubbedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('OTEL_') && !key.startsWith('EXAMPLE_')) {
      env[key] = value;
    }
  }
  return env;
}

export interface BuiltApp {
  /** Origin, e.g. http://127.0.0.1:4173 (no base path). */
  origin: string;
  /** origin + base path, no trailing slash. */
  baseURL: string;
  upstream: FakeUpstream;
  /** Captured app stdout/stderr, for failure diagnosis. */
  output(): string;
  /** Stop the app process (SIGTERM: spectro flushes on shutdown). */
  stop(): Promise<void>;
  /** Stop the app and close the upstream. */
  dispose(): Promise<void>;
}

export interface ExampleApp extends BuiltApp {
  variant: ExampleVariant;
  /** Base path prefix: '' or '/base'. */
  basePath: string;
}

export interface StartExampleOptions {
  variant?: ExampleVariant;
  /** Default true. False exercises the relayAuth demo instead. */
  allowAnonymousRelay?: boolean;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('could not allocate a port'));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

async function waitForTcp(port: number, child: ChildProcess, output: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`example app exited early (${child.exitCode}):\n${output()}`);
    }
    const connected = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (connected) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`example app did not start within 30s:\n${output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Start an already-built adapter-node app directory against a fresh
 * fake upstream. Used for the example variants and for the
 * README-verbatim app built by e2e/readme-setup.spec.ts.
 */
export async function startBuiltApp(
  buildDir: string,
  options: { basePath?: string; env?: Record<string, string> } = {},
): Promise<BuiltApp> {
  const basePath = options.basePath ?? '';
  const upstream = await startFakeUpstream();
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;

  let captured = '';
  const child = spawn(process.execPath, [buildDir], {
    cwd: repoRoot,
    env: {
      ...scrubbedEnv(),
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      // adapter-node derives event.url.origin from ORIGIN; the relay
      // trusted origin must match the browser origin exactly.
      ORIGIN: origin,
      OTEL_EXPORTER_OTLP_ENDPOINT: upstream.url,
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk: Buffer) => {
    captured += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    captured += chunk.toString();
  });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (child.exitCode !== null) {
      return;
    }
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGTERM');
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 15_000)),
    ]);
    if (timedOut) {
      child.kill('SIGKILL');
      await exited;
    }
  };

  try {
    await waitForTcp(port, child, () => captured);
  } catch (error) {
    await stop();
    await upstream.close();
    throw error;
  }

  return {
    origin,
    baseURL: `${origin}${basePath}`,
    upstream,
    output: () => captured,
    stop,
    dispose: async () => {
      await stop();
      await upstream.close();
    },
  };
}

export async function startExample(options: StartExampleOptions = {}): Promise<ExampleApp> {
  const variant = options.variant ?? 'kit3';
  const allowAnonymousRelay = options.allowAnonymousRelay ?? true;
  const basePath = variant === 'kit3-base' ? '/base' : '';
  const app = await startBuiltApp(BUILD_DIRS[variant], {
    basePath,
    env: {
      EXAMPLE_ALLOW_ANONYMOUS_RELAY: allowAnonymousRelay ? '1' : '0',
      EXAMPLE_BASE_PATH: basePath,
      ...(variant === 'kit3-notracing' ? { EXAMPLE_NATIVE_TRACING: '0' } : {}),
      ...(variant === 'kit3-relaypath' ? { EXAMPLE_RELAY_PATH: '/telemetry' } : {}),
    },
  });
  return { ...app, variant, basePath };
}

/** Wait until captured telemetry satisfies `check` (batch delay is 5s). */
export async function waitForTelemetry(
  app: BuiltApp,
  check: (captured: CapturedTelemetry) => boolean,
  description: string,
  timeoutMs = 30_000,
): Promise<CapturedTelemetry> {
  try {
    return await app.upstream.waitFor(check, { timeoutMs, description });
  } catch (error) {
    const captured = app.upstream.captured();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n` +
        `spans: ${captured.spans.map((s) => s.name).join(', ') || '(none)'}\n` +
        `logs: ${captured.logs.map((l) => l.message).join(' | ') || '(none)'}\n` +
        `events: ${captured.events.map((e) => e.eventName ?? '?').join(', ') || '(none)'}\n` +
        `metrics: ${captured.metrics.map((m) => m.name).join(', ') || '(none)'}\n` +
        `app output:\n${app.output()}`,
    );
  }
}

export function spansNamed(captured: CapturedTelemetry, name: string): CapturedSpan[] {
  return captured.spans.filter((span) => span.name === name);
}

/** Browser spans relayed from the client carry webjs resource identity. */
export function isBrowserSpan(span: CapturedSpan): boolean {
  return span.resourceAttributes['telemetry.sdk.language'] === 'webjs';
}

export function eventsNamed(captured: CapturedTelemetry, name: string): CapturedLogRecord[] {
  return captured.events.filter((event) => event.eventName === name);
}
