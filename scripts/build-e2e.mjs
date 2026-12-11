/**
 * Build the library and example variants for the e2e suite.
 * Used by Playwright global setup and by CI (which then runs
 * Playwright with E2E_SKIP_BUILD=1). E2E_BUILD_VARIANTS selects
 * a subset: kit3,base,notracing,relaypath,kit2.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const variants = (process.env.E2E_BUILD_VARIANTS ?? 'kit3,base,notracing,relaypath,kit2').split(
  ',',
);

/** Inherited OTEL_* / EXAMPLE_* must never leak into a build. */
function scrubbedEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('OTEL_') && !key.startsWith('EXAMPLE_')) {
      env[key] = value;
    }
  }
  return { ...env, ...extra };
}

function run(args, env = {}) {
  process.stdout.write(`e2e build: pnpm ${args.join(' ')}\n`);
  execFileSync('pnpm', args, { cwd: repoRoot, stdio: 'inherit', env: scrubbedEnv(env) });
}

run(['build']);
if (variants.includes('kit3')) {
  run(['--filter', '@auricvex/spectro-example-sveltekit', 'build']);
}
if (variants.includes('base')) {
  run(['--filter', '@auricvex/spectro-example-sveltekit', 'build'], {
    EXAMPLE_BASE_PATH: '/base',
    VITE_EXAMPLE_BASE_PATH: '/base',
    EXAMPLE_BUILD_DIR: 'build-base',
  });
}
if (variants.includes('notracing')) {
  run(['--filter', '@auricvex/spectro-example-sveltekit', 'build'], {
    EXAMPLE_NATIVE_TRACING: '0',
    EXAMPLE_BUILD_DIR: 'build-notracing',
  });
}
if (variants.includes('relaypath')) {
  run(['--filter', '@auricvex/spectro-example-sveltekit', 'build'], {
    VITE_EXAMPLE_RELAY_PATH: '/telemetry',
    EXAMPLE_BUILD_DIR: 'build-relaypath',
  });
}
if (variants.includes('kit2')) {
  run(['--filter', '@auricvex/spectro-example-sveltekit-kit2', 'build']);
}
