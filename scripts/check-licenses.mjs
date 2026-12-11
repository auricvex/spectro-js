// Verify every production dependency uses an allowlisted licence.
// Unknown or unlisted licences fail the check; adding one is a
// deliberate decision, never a silent pass.
import { execFileSync } from 'node:child_process';

const ALLOWED = new Set([
  'MIT',
  'Apache-2.0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'Unlicense',
  'CC0-1.0',
  'MPL-2.0',
  'BlueOak-1.0.0',
]);

const output = execFileSync('pnpm', ['licenses', 'list', '--prod', '--json'], {
  encoding: 'utf8',
});
const byLicense = JSON.parse(output);

let failed = false;
for (const [license, packages] of Object.entries(byLicense)) {
  const names = packages.map((pkg) => `${pkg.name}@${pkg.versions.join(',')}`);
  // Handle simple SPDX expressions such as "(MIT OR Apache-2.0)".
  const parts = license
    .replace(/[()]/g, ' ')
    .split(/\s+(?:OR|AND)\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const ok = parts.length > 0 && parts.every((part) => ALLOWED.has(part));
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${license}: ${names.join(', ')}`);
  if (!ok) failed = true;
}

if (failed) {
  console.error('Licence check failed: unlisted licence in production dependencies.');
  process.exit(1);
}
console.log('Licence check OK.');
