// TypeScript consumer compatibility gate (spec sections 12.1,
// 14.1, 14.4: package/clean-consumer): compile a consumer snippet
// against the packed tarball's types with TypeScript 5.0 (the
// supported floor, pinned exactly at 5.0.4) and with the current
// TypeScript from this repo's devDependencies. The snippet imports
// every subpath and exercises the primary typed surface, with
// skipLibCheck off so the shipped declarations themselves are
// checked, not just the snippet. Runtime behaviour of the same
// tarball is covered by scripts/smoke.mjs and the CI clean-consumer
// job on the Node floor; this gate is types-only.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'spectro-ts-consumer-'));

const consumer = `
import { logger, traced, type Diagnostics, type SpectroGuard } from '${pkg.name}';
import { init as initNode, type NodeConfig } from '${pkg.name}/node';
import { init as initBrowser, setUser, type BrowserConfig } from '${pkg.name}/browser';
import { handle, handleError } from '${pkg.name}/sveltekit';
import { init as initClient, handleError as clientHandleError } from '${pkg.name}/sveltekit/client';
import { createRelayHandler, type RelayHandler } from '${pkg.name}/relay';
import { resetSpectroForTests, startFakeUpstream } from '${pkg.name}/testing';

const nodeConfig: NodeConfig = {
  serviceName: 'example-service',
  sampling: { ratio: 0.5, forceKeep: [{ route: '/users/[id]' }] },
  sveltekit: { allowAnonymousRelay: true },
};
const browserConfig: BrowserConfig = {
  serviceName: 'example-service',
  enabled: () => true,
  sampling: { ratio: 1 },
};

const guard: SpectroGuard = initNode(nodeConfig);
const diagnostics: Diagnostics = guard.diagnostics();
logger.info('consumer', { 'example.count': diagnostics.spansStarted });
const value: Promise<number> = traced('example.operation', async () => 42);
setUser({ id: 'example-user' });

const relay: RelayHandler = createRelayHandler({
  serviceName: 'example-service',
  trustedOrigin: 'https://example.com',
  upstreamEndpoint: 'https://example.com',
  allowAnonymous: true,
});

export const surface = {
  guard,
  value,
  relay,
  handle,
  handleError,
  clientHandleError,
  initBrowser,
  initClient,
  browserConfig,
  resetSpectroForTests,
  startFakeUpstream,
};
`;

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
    JSON.stringify({ name: 'ts-consumer', private: true, type: 'module' }, null, 2),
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
      'typescript@5.0.4',
    ],
    { cwd: dir, stdio: 'inherit' },
  );
  writeFileSync(join(dir, 'consumer.ts'), consumer);
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          verbatimModuleSyntax: true,
          skipLibCheck: false,
          noEmit: true,
          types: [],
        },
        include: ['consumer.ts'],
      },
      null,
      2,
    ),
  );

  const compilers = [
    {
      label: 'TypeScript 5.0 floor',
      tsc: join(dir, 'node_modules/typescript/bin/tsc'),
      expectedMajorMinor: '5.0.',
    },
    {
      label: 'current TypeScript (repo devDependency)',
      tsc: join(root, 'node_modules/typescript/bin/tsc'),
      expectedMajorMinor: null,
    },
  ];
  for (const compiler of compilers) {
    const version = execFileSync(process.execPath, [compiler.tsc, '--version'], {
      encoding: 'utf8',
    }).trim();
    if (
      compiler.expectedMajorMinor !== null &&
      !version.includes(`Version ${compiler.expectedMajorMinor}`)
    ) {
      console.error(`Expected TypeScript ${compiler.expectedMajorMinor}x, got: ${version}`);
      process.exit(1);
    }
    execFileSync(process.execPath, [compiler.tsc, '-p', 'tsconfig.json'], {
      cwd: dir,
      stdio: 'inherit',
    });
    console.log(`TS consumer OK with ${compiler.label}: ${version}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
