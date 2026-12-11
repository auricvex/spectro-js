// Print the CHANGELOG.md section for a version (or "Unreleased").
// Usage: node scripts/extract-changelog.mjs <version|Unreleased>
// Exits non-zero if the section is missing or empty. The release
// workflow uses this for GitHub Release notes and as a gate.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const target = process.argv[2];
if (!target) {
  console.error('usage: extract-changelog.mjs <version|Unreleased>');
  process.exit(2);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const changelog = readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8');
const escaped = target.replace(/[^a-zA-Z0-9]/g, (c) => '\\' + c);
const heading = new RegExp(`^## \\[${escaped}\\][^\\n]*$`, 'm');
const match = changelog.match(heading);
if (!match) {
  console.error(`CHANGELOG.md has no ## [${target}] section`);
  process.exit(1);
}
const rest = changelog.slice(match.index + match[0].length);
const next = rest.search(/^## \[/m);
const body = (next === -1 ? rest : rest.slice(0, next)).trim();
if (body.length === 0) {
  console.error(`CHANGELOG.md section [${target}] is empty`);
  process.exit(1);
}
console.log(body);
