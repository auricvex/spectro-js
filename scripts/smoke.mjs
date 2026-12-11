// Clean-room smoke test: pack the tarball, install it into a fresh
// project outside the repo (no workspace links), import every exported
// subpath in Node, and exercise the universal helpers. This proves the
// package works for a consumer and catches phantom dependencies. The
// @opentelemetry/api peer is installed explicitly (the application and
// spectro share one API instance); the optional @sveltejs/kit peer is
// deliberately absent, proving the SvelteKit entries load without it.
// Importing ./browser and ./sveltekit/client here is import-only proof
// that they load without DOM access at module scope; it is not browser
// end-to-end coverage (that is the Playwright suite).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'spectro-smoke-'));

try {
  const packOutput = execFileSync('npm', ['pack', '--json', '--pack-destination', dir], {
    cwd: root,
    encoding: 'utf8',
  });
  // npm <= 11 prints an array; npm >= 12 prints an object keyed
  // by package name.
  const parsed = JSON.parse(packOutput);
  const pack = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  const tarball = join(dir, pack.filename);

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'smoke-consumer', private: true, type: 'module' }, null, 2),
  );
  execFileSync(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      tarball,
      '@opentelemetry/api@1.10.0',
    ],
    { cwd: dir, stdio: 'inherit' },
  );

  const smoke = `
import { logger, traced } from '${pkg.name}';
import { diagnostics } from '${pkg.name}/node';
import '${pkg.name}/browser';
import '${pkg.name}/sveltekit';
import '${pkg.name}/sveltekit/client';
import { createRelayHandler } from '${pkg.name}/relay';
import { resetSpectroForTests } from '${pkg.name}/testing';
import pkgJson from '${pkg.name}/package.json' with { type: 'json' };

logger.info('consumer smoke');
const value = await traced('consumer.operation', async () => 42);
if (value !== 42) throw new Error('traced returned wrong value');
if (diagnostics().spansStarted !== 0) throw new Error('diagnostics not zero');
const relay = createRelayHandler({
  serviceName: 'example-service',
  trustedOrigin: 'https://example.com',
  upstreamEndpoint: 'https://example.com',
  allowAnonymous: true,
});
if (typeof relay !== 'function') throw new Error('relay handler is not a function');
await resetSpectroForTests();
if (pkgJson.name !== '${pkg.name}') throw new Error('package.json subpath mismatch');
console.log('clean-room smoke OK on', process.version);
`;
  writeFileSync(join(dir, 'smoke.mjs'), smoke);
  execFileSync('node', ['smoke.mjs'], { cwd: dir, stdio: 'inherit' });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
