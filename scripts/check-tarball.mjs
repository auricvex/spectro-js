// Verify the published tarball contains exactly the allowlisted files:
// dist/**, README.md, LICENSE, and package.json (always included by npm).
import { execFileSync } from 'node:child_process';

const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
  encoding: 'utf8',
});
const [pack] = JSON.parse(output);
const files = pack.files.map((file) => file.path).sort();

const allowed = (path) =>
  path === 'package.json' || path === 'README.md' || path === 'LICENSE' || path.startsWith('dist/');

const unexpected = files.filter((path) => !allowed(path));
const required = ['package.json', 'README.md', 'LICENSE'];
const missing = required.filter((path) => !files.includes(path));
const hasDistEntry = files.some((path) => path === 'dist/index.js');

if (unexpected.length > 0 || missing.length > 0 || !hasDistEntry) {
  console.error('Tarball contents check failed.');
  if (unexpected.length > 0) console.error('Unexpected files:', unexpected);
  if (missing.length > 0) console.error('Missing files:', missing);
  if (!hasDistEntry) console.error('Missing dist/index.js (was the package built?)');
  process.exit(1);
}

console.log(`Tarball contents OK (${files.length} files):`);
for (const path of files) console.log(`  ${path}`);
