// CHANGELOG.md must always carry an [Unreleased] section, and once the
// package version leaves 0.0.0 the section for that version must exist
// and be non-empty. The release workflow re-checks against the tag.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const changelog = readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8');

const failures = [];
if (!/^## \[Unreleased\]/m.test(changelog)) {
  failures.push('CHANGELOG.md has no ## [Unreleased] section');
}

if (pkg.version !== '0.0.0') {
  const heading = new RegExp(`^## \\[${pkg.version.replaceAll('.', '\\.')}\\]`, 'm');
  const match = changelog.match(heading);
  if (!match) {
    failures.push(`CHANGELOG.md has no section for version ${pkg.version}`);
  } else {
    const rest = changelog.slice(match.index + match[0].length);
    const nextHeading = rest.search(/^## \[/m);
    const section = (nextHeading === -1 ? rest : rest.slice(0, nextHeading)).trim();
    // The heading line itself carries the date; require body content.
    const body = section.replace(/^[^\n]*\n?/, '').trim();
    if (body.length === 0) {
      failures.push(`CHANGELOG.md section for ${pkg.version} is empty`);
    }
  }
}

if (failures.length > 0) {
  console.error('Changelog check failed:');
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(`Changelog check OK (version ${pkg.version})`);
