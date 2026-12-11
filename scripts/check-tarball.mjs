// Verify the published tarball contains exactly what the package.json
// `files` allowlist promises (spec sections 3.1, 12.2 case 13):
// every tarball path is covered by a `files` entry (a directory
// entry covers its subtree) or is package.json, which npm always
// includes; and every `files` entry plus every exports target
// (types and default) is actually present, so the allowlist cannot
// silently drift from the artifact in either direction.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
  cwd: root,
  encoding: 'utf8',
});
// npm <= 11 prints an array; npm >= 12 prints an object keyed
// by package name.
const parsed = JSON.parse(output);
const pack = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
const files = pack.files.map((file) => file.path).sort();

const allowlist = pkg.files ?? [];
const covered = (path) =>
  path === 'package.json' ||
  allowlist.some((entry) => path === entry || path.startsWith(`${entry}/`));
const unexpected = files.filter((path) => !covered(path));

const required = new Set(['package.json']);
for (const entry of allowlist) {
  // A directory entry (dist) is proven present by its exports
  // targets below; a file entry must appear verbatim.
  if (statSync(resolve(root, entry)).isDirectory()) continue;
  required.add(entry);
}
for (const target of Object.values(pkg.exports ?? {})) {
  if (typeof target === 'string') {
    required.add(target.replace(/^\.\//, ''));
  } else {
    for (const condition of Object.values(target)) {
      required.add(condition.replace(/^\.\//, ''));
    }
  }
}
const missing = [...required].filter((path) => !files.includes(path)).sort();

if (unexpected.length > 0 || missing.length > 0) {
  console.error('Tarball contents check failed.');
  if (unexpected.length > 0) console.error('Outside the files allowlist:', unexpected);
  if (missing.length > 0) console.error('Allowlisted/exported but missing:', missing);
  process.exit(1);
}

console.log(
  `Tarball contents OK (${files.length} files, files allowlist ${JSON.stringify(allowlist)}):`,
);
for (const path of files) console.log(`  ${path}`);
