// npm metadata gate (spec sections 3.1, 14): the publishable
// package.json fields are part of the release contract, so assert
// them exactly instead of eyeballing them before a release. This
// runs in `pnpm check` (no build needed); publint/attw/tarball in
// `pnpm package` verify the built artifact those fields describe.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

const failures = [];
const expect = (label, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

expect('name', pkg.name, '@auricvex/spectro');
if (typeof pkg.description !== 'string' || pkg.description.length < 20) {
  failures.push('description: must be a substantive one-line summary');
}
for (const keyword of ['opentelemetry', 'observability', 'otlp', 'sveltekit']) {
  if (!Array.isArray(pkg.keywords) || !pkg.keywords.includes(keyword)) {
    failures.push(`keywords: missing ${JSON.stringify(keyword)}`);
  }
}
expect('homepage', pkg.homepage, 'https://github.com/auricvex/spectro-js#readme');
expect('repository', pkg.repository, {
  type: 'git',
  url: 'git+https://github.com/auricvex/spectro-js.git',
});
expect('bugs', pkg.bugs, { url: 'https://github.com/auricvex/spectro-js/issues' });
expect('license', pkg.license, 'MIT');
if (!existsSync(resolve(root, 'LICENSE'))) {
  failures.push('LICENSE file missing');
}
expect('type', pkg.type, 'module');
expect('sideEffects', pkg.sideEffects, false);
expect('engines', pkg.engines, { node: '>=22.15.0' });
expect('files', pkg.files, ['dist', 'README.md', 'LICENSE']);
expect('publishConfig', pkg.publishConfig, { access: 'public', provenance: true });

if (failures.length > 0) {
  console.error('Package metadata check failed.');
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log('Package metadata check OK (name, links, licence, engines, publishConfig)');
