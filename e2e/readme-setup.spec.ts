import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from './fixtures.js';
import {
  eventsNamed,
  isBrowserSpan,
  repoRoot,
  startBuiltApp,
  waitForTelemetry,
} from './harness.js';

// Spec 12.3 e2e/readme-setup (Phase 4): the README three-file
// SvelteKit setup works verbatim. The three files and the
// SvelteKit 3 vite.config.ts are extracted from README.md code
// blocks (exactly one block per file, identified by its first
// comment line) and written byte-for-byte into a minimal
// SvelteKit application scaffold; nothing from examples/sveltekit
// src/ is reused. The scaffold only supplies what any real
// application already has: app.html, one page, one API route, and
// the installed dependencies (resolved from the example workspace
// member, including @auricvex/spectro itself via the workspace
// link to the built dist). The extracted files are typechecked,
// the app is built with Vite and run under adapter-node against
// the fake OTLP upstream, and Chromium must deliver browser
// telemetry through the relay the verbatim files configure.
//
// Chromium only, with the same stated reason as the other
// server-only assertions: this proves README/build/relay wiring,
// not browser behaviour, which e2e/full-path already covers on
// Chromium, Firefox, and WebKit. Building a second application
// per browser would triple that cost for no new evidence, so
// Firefox/WebKit skip before any scaffold or build work.

const SCAFFOLD = join(repoRoot, 'examples/sveltekit/readme-verbatim');

const README_FILES = [
  { marker: '// src/instrumentation.server.ts', path: 'src/instrumentation.server.ts' },
  { marker: '// src/hooks.server.ts', path: 'src/hooks.server.ts' },
  { marker: '// src/hooks.client.ts', path: 'src/hooks.client.ts' },
  { marker: '// vite.config.ts (SvelteKit 3)', path: 'vite.config.ts' },
] as const;

function extractReadmeFiles(): Map<string, string> {
  const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  const blocks = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1] ?? '');
  const files = new Map<string, string>();
  for (const { marker, path } of README_FILES) {
    const matches = blocks.filter((block) => block.split('\n')[0] === marker);
    expect(matches, `README must contain exactly one ${marker} block`).toHaveLength(1);
    files.set(path, matches[0] ?? '');
  }
  return files;
}

/** Inherited OTEL_* / EXAMPLE_* must never leak into the build. */
function scrubbedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      !key.startsWith('OTEL_') &&
      !key.startsWith('EXAMPLE_') &&
      !key.startsWith('VITE_EXAMPLE_')
    ) {
      env[key] = value;
    }
  }
  return env;
}

function scaffoldApp(files: Map<string, string>): void {
  rmSync(SCAFFOLD, { recursive: true, force: true });
  const write = (path: string, content: string): void => {
    const target = join(SCAFFOLD, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  };

  write(
    'package.json',
    `${JSON.stringify(
      { name: 'readme-verbatim-example', private: true, type: 'module' },
      null,
      2,
    )}\n`,
  );
  for (const [path, content] of files) {
    write(path, content.endsWith('\n') ? content : `${content}\n`);
  }
  // Application scaffold: the parts a real SvelteKit app already
  // has. None of this is spectro wiring.
  write(
    'src/app.html',
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    %sveltekit.head%
  </head>
  <body data-sveltekit-preload-data="hover">
    <div style="display: contents">%sveltekit.body%</div>
  </body>
</html>
`,
  );
  write('src/app.d.ts', 'export {};\n');
  // The tsconfig a SvelteKit 3 application carries (extends the
  // $app/tsconfig that `svelte-kit sync` generates); strict flags
  // added so the extracted README files typecheck as written.
  write(
    'tsconfig.json',
    `${JSON.stringify(
      {
        extends: '$app/tsconfig',
        include: ['src', 'vite.config.ts'],
        exclude: ['src/service-worker', 'build'],
        compilerOptions: {
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          verbatimModuleSyntax: true,
          skipLibCheck: true,
          noEmit: true,
          types: ['$app/types', 'node'],
          moduleResolution: 'bundler',
        },
      },
      null,
      2,
    )}\n`,
  );
  write(
    'src/routes/+page.svelte',
    `<script lang="ts">
  import { logger } from '@auricvex/spectro/sveltekit/client';

  let fetchResult = $state('');

  async function callApi() {
    const response = await fetch('./api/ping');
    const body = (await response.json()) as { ok: boolean };
    fetchResult = body.ok ? 'pong' : 'failed';
    logger.info('api call completed', { 'example.endpoint': '/api/ping' });
  }
</script>

<h1>Example service</h1>
<button data-spectro-action="call-api" onclick={callApi}>Call API</button>
<p data-testid="fetch-result">{fetchResult}</p>
`,
  );
  write(
    'src/routes/api/ping/+server.ts',
    `import { logger } from '@auricvex/spectro/node';
import { json } from '@sveltejs/kit';

export const GET = async (): Promise<Response> => {
  logger.info('ping handled', { 'example.endpoint': '/api/ping' });
  return json({ ok: true });
};
`,
  );
}

test('README three-file setup verbatim delivers browser telemetry', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'README verbatim wiring is server/build evidence; browser behaviour is covered on all three browsers by e2e/full-path',
  );
  test.setTimeout(180_000);

  const files = extractReadmeFiles();
  scaffoldApp(files);

  // Generate $app types/tsconfig, as a real application's build
  // does (the example's build script is sync + vite build).
  execFileSync(join(repoRoot, 'examples/sveltekit/node_modules/.bin/svelte-kit'), ['sync'], {
    cwd: SCAFFOLD,
    stdio: 'inherit',
    env: scrubbedEnv(),
  });

  // The verbatim files must typecheck as written (an undefined
  // application helper in the README would fail here, not just at
  // runtime).
  execFileSync(
    process.execPath,
    [join(repoRoot, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'],
    { cwd: SCAFFOLD, stdio: 'inherit', env: scrubbedEnv() },
  );

  execFileSync(join(repoRoot, 'examples/sveltekit/node_modules/.bin/vite'), ['build'], {
    cwd: SCAFFOLD,
    stdio: 'inherit',
    env: scrubbedEnv(),
  });

  const app = await startBuiltApp(join(SCAFFOLD, 'build'));
  try {
    const response = await page.goto(`${app.baseURL}/`);
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Example service' })).toBeVisible();

    await page.getByRole('button', { name: /Call API/ }).click();
    await expect(page.getByTestId('fetch-result')).toHaveText('pong');

    const captured = await waitForTelemetry(
      app,
      (c) =>
        eventsNamed(c, 'spectro.browser.navigation').length >= 1 &&
        c.spans.some((s) => isBrowserSpan(s) && s.name === 'HTTP GET') &&
        c.logs.some((l) => l.message === 'ping handled') &&
        c.logs.some((l) => l.message === 'api call completed') &&
        c.spans.some((s) => !isBrowserSpan(s) && s.attributes['http.route'] === '/'),
      'navigation event and browser log via relay, browser fetch span, server log, SSR root span',
    );

    // The service name from the verbatim files reaches the wire.
    const navigation = eventsNamed(captured, 'spectro.browser.navigation')[0];
    expect(navigation?.resourceAttributes['service.name']).toBe('example-service');
  } finally {
    await app.dispose();
  }
});
