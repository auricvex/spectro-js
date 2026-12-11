// Verify the published tarball contains exactly the allowlisted files:
// dist/**, README.md, LICENSE, and package.json (npm always includes
// package.json, README, and LICENSE regardless of the files field).
import { execFileSync } from 'node:child_process';

const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
  encoding: 'utf8',
});
// npm <= 11 prints an array; npm >= 12 prints an object keyed
// by package name.
const parsed = JSON.parse(output);
const pack = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
const files = pack.files.map((file) => file.path).sort();

const allowed = (path) =>
  path === 'package.json' || path === 'README.md' || path === 'LICENSE' || path.startsWith('dist/');

const unexpected = files.filter((path) => !allowed(path));
const required = ['package.json', 'README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts'];
const missing = required.filter((path) => !files.includes(path));

if (unexpected.length > 0 || missing.length > 0) {
  console.error('Tarball contents check failed.');
  if (unexpected.length > 0) console.error('Unexpected files:', unexpected);
  if (missing.length > 0) console.error('Missing files:', missing);
  process.exit(1);
}

console.log(`Tarball contents OK (${files.length} files):`);
for (const path of files) console.log(`  ${path}`);
