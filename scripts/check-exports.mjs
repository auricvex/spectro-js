// The exports map in package.json and the entry list in tsdown.config.ts
// must agree, with types first in every subpath and pinned .js/.d.ts
// output extensions. Run before build (declaration check); publint and
// the tarball check verify the built files exist.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const config = readFileSync(resolve(root, 'tsdown.config.ts'), 'utf8');

const failures = [];

const entryMatch = config.match(/entry:\s*\[([^\]]*)\]/);
if (!entryMatch) {
  console.error('check-exports: no entry array found in tsdown.config.ts');
  process.exit(1);
}
const entries = [...entryMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
const expectedOutputs = new Set(
  entries.map((entry) => `./${entry.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js')}`),
);

const exportedOutputs = new Set();
for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
  if (subpath === './package.json') {
    if (target !== './package.json') {
      failures.push(
        `exports["./package.json"] must be "./package.json", got ${JSON.stringify(target)}`,
      );
    }
    continue;
  }
  if (typeof target !== 'object' || target === null) {
    failures.push(`exports["${subpath}"] must be a conditions object`);
    continue;
  }
  const conditions = Object.keys(target);
  if (conditions[0] !== 'types') {
    failures.push(`exports["${subpath}"]: "types" condition must come first`);
  }
  if (!target.types?.endsWith('.d.ts')) {
    failures.push(`exports["${subpath}"].types must end in .d.ts, got ${target.types}`);
  }
  if (!target.default?.endsWith('.js')) {
    failures.push(`exports["${subpath}"].default must end in .js, got ${target.default}`);
  }
  const expectedTypes = target.default?.replace(/\.js$/, '.d.ts');
  if (target.types !== expectedTypes) {
    failures.push(
      `exports["${subpath}"]: types ${target.types} does not mirror default ${target.default}`,
    );
  }
  exportedOutputs.add(target.default);
}

for (const output of expectedOutputs) {
  if (!exportedOutputs.has(output)) {
    failures.push(`tsdown entry builds ${output} but no exports subpath points at it`);
  }
}
for (const output of exportedOutputs) {
  if (!expectedOutputs.has(output)) {
    failures.push(`exports points at ${output} but tsdown has no entry building it`);
  }
}

if (failures.length > 0) {
  console.error('Exports check failed:');
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(`Exports check OK (${exportedOutputs.size} subpaths + ./package.json)`);
