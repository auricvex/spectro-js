import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { repoRoot } from './harness.js';

/**
 * Build the library and the example variants once before the
 * suite (scripts/build-e2e.mjs). Set E2E_SKIP_BUILD=1 when CI
 * (or a local loop) already built them.
 */
export default function globalSetup(): void {
  if (process.env.E2E_SKIP_BUILD === '1') {
    return;
  }
  execFileSync(process.execPath, [join(repoRoot, 'scripts/build-e2e.mjs')], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: process.env,
  });
}
