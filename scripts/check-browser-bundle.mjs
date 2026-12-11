// Bundle-size CI gate (spec 3.3, package/bundle-gate): build a
// minimal fixture importing only the browser entry (and a second
// importing the SvelteKit client entry) with Vite, and fail if any
// Node builtin appears in the bundle graph or the gzipped size
// exceeds the 50 KB budget confirmed by Phase 0 measurements (D34).
// The budget may only be raised by an explicit decision, never by a
// routine dependency bump silently passing.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';

const BUDGET_BYTES = 50 * 1024;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const fixtures = [
  { name: '@auricvex/spectro/browser', entry: join(root, 'dist/browser/index.js') },
  { name: '@auricvex/spectro/sveltekit/client', entry: join(root, 'dist/sveltekit/client.js') },
];

let failed = false;
for (const fixture of fixtures) {
  const dir = mkdtempSync(join(tmpdir(), 'spectro-bundle-'));
  try {
    const input = join(dir, 'entry.js');
    // Retain every export so tree-shaking cannot hide real size.
    writeFileSync(
      input,
      `import * as spectro from ${JSON.stringify(fixture.entry)};\nglobalThis.__spectro = spectro;\n`,
    );
    const result = await build({
      root: dir,
      logLevel: 'warn',
      build: {
        write: false,
        minify: true,
        target: 'es2022',
        sourcemap: false,
        rollupOptions: { input },
      },
    });
    const outputs = Array.isArray(result) ? result.flatMap((entry) => entry.output) : result.output;
    const chunks = outputs.filter((output) => output.type === 'chunk');
    const code = chunks.map((chunk) => chunk.code).join('\n');
    const moduleIds = chunks.flatMap((chunk) => Object.keys(chunk.modules ?? {}));
    // Externalized imports (including side-effect `import 'node:fs'`,
    // which leaves no `from` in the code) surface in chunk.imports /
    // dynamicImports, so check those too, plus bare builtin names.
    const bareBuiltins = new Set([
      'assert',
      'buffer',
      'child_process',
      'cluster',
      'crypto',
      'dgram',
      'dns',
      'events',
      'fs',
      'http',
      'https',
      'net',
      'os',
      'path',
      'perf_hooks',
      'process',
      'stream',
      'tls',
      'url',
      'util',
      'vm',
      'worker_threads',
      'zlib',
    ]);
    const externalIds = chunks.flatMap((chunk) => [
      ...(chunk.imports ?? []),
      ...(chunk.dynamicImports ?? []),
    ]);
    const nodeBuiltins = [...moduleIds, ...externalIds].filter(
      (id) =>
        id.startsWith('node:') || bareBuiltins.has(id) || /(^|\/)node_modules\/node:/.test(id),
    );
    const nodeImports =
      code.match(/(?:from\s*|import\s*\(?\s*|require\s*\()\s*["']node:[^"']+["']/g) ?? [];
    // Secret-handling code paths (spec 5.4): header parsing or env
    // access. The variable name alone may appear in a config error
    // message telling browser users credentials belong on the server.
    const secretHandling =
      code.includes('every entry must be key=value') || code.includes('process.env');
    const gzipBytes = gzipSync(Buffer.from(code), { level: 9 }).length;
    const rawBytes = Buffer.byteLength(code);

    console.log(
      `${fixture.name}: ${rawBytes} B minified, ${gzipBytes} B gzip ` +
        `(budget ${BUDGET_BYTES} B), ${moduleIds.length} modules`,
    );
    if (nodeBuiltins.length > 0 || nodeImports.length > 0) {
      console.error(
        `  FAIL: Node builtins in bundle graph: ${[...nodeBuiltins, ...nodeImports].join(', ')}`,
      );
      failed = true;
    }
    if (secretHandling) {
      console.error('  FAIL: browser bundle contains secret-handling code paths');
      failed = true;
    }
    if (gzipBytes > BUDGET_BYTES) {
      console.error(`  FAIL: gzip size ${gzipBytes} B exceeds budget ${BUDGET_BYTES} B`);
      failed = true;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (failed) {
  process.exit(1);
}
console.log('Browser bundle gate OK.');
