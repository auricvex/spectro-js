import { execFileSync } from 'node:child_process';

import { repoRoot } from './harness.js';

/**
 * Build the library and the example variants once before the suite.
 * Set E2E_SKIP_BUILD=1 when CI (or a local loop) already built them;
 * E2E_BUILD_VARIANTS=kit3,base,kit2 selects a subset.
 */
export default function globalSetup(): void {
  if (process.env.E2E_SKIP_BUILD === '1') {
    return;
  }
  const variants = (process.env.E2E_BUILD_VARIANTS ?? 'kit3,base,kit2').split(',');
  const run = (args: string[], env: Record<string, string> = {}): void => {
    process.stdout.write(`e2e build: pnpm ${args.join(' ')}\n`);
    execFileSync('pnpm', args, {
      cwd: repoRoot,
      stdio: 'inherit',
      env: { ...process.env, ...env },
    });
  };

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
  if (variants.includes('kit2')) {
    run(['--filter', '@auricvex/spectro-example-sveltekit-kit2', 'build']);
  }
}
