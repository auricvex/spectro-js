// Import-boundary gate. The shared tsconfig includes the DOM lib (the
// ./browser entry needs it), so `document` would typecheck in the core
// entry. This script is what actually keeps the entries honest:
//   - core (src/index.ts and its relative imports): no `node:` imports,
//     no bare package imports, no DOM globals. Type-only imports are
//     exempt: the shared types reference the @opentelemetry/api peer
//     in type position only, which emits no runtime import.
//   - ./browser, ./sveltekit/client, and ./relay entries: no `node:`
//     imports anywhere in their relative graphs. (The Vite bundle
//     gate additionally proves this on the built output, including
//     secret-handling code paths and the 50 KB gzip budget.)
//   - ./node, ./sveltekit (server), and ./testing entries:
//     unrestricted (they are the Node entries).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOM_GLOBALS =
  /\b(document|window|navigator|localStorage|sessionStorage|location|HTMLElement|customElements)\b/;
// Captures the whole statement so type-only forms can be classified:
// `import type ... from`, `export type ... from`, and type-position
// `import('...')` (preceded by `:` / `<` / `extends`) are not runtime
// imports. A mixed `import { type X, y } from 'pkg'` still counts.
const IMPORT_RE =
  /(import|export)(\s+type)?[^'"]*from\s*['"]([^'"]+)['"]|(:\s*|<\s*|extends\s+)?\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;

function importsOf(file) {
  const source = readFileSync(file, 'utf8');
  const specifiers = [];
  for (const match of source.matchAll(IMPORT_RE)) {
    if (match[3] !== undefined) {
      if (!match[2]) specifiers.push(match[3]);
    } else if (match[5] !== undefined) {
      if (!match[4]) specifiers.push(match[5]);
    } else if (match[6] !== undefined) {
      specifiers.push(match[6]);
    }
  }
  return { source, specifiers };
}

function resolveRelative(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [base.replace(/\.js$/, '.ts'), `${base}.ts`, resolve(base, 'index.ts')]) {
    try {
      readFileSync(candidate, 'utf8');
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

const failures = [];

function walk(entry, label, { core = false } = {}) {
  const seen = new Set();
  const queue = [resolve(root, entry)];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const { source, specifiers } = importsOf(file);
    for (const specifier of specifiers) {
      if (specifier.startsWith('node:')) {
        failures.push(`${file}: ${label} must not import '${specifier}'`);
      } else if (specifier.startsWith('.')) {
        const resolved = resolveRelative(file, specifier);
        if (resolved) queue.push(resolved);
        else if (core) failures.push(`${file}: cannot resolve relative import '${specifier}'`);
      } else if (core) {
        failures.push(`${file}: core must not import package '${specifier}'`);
      }
    }
    if (core) {
      // Strip comments and strings before the DOM-global scan so prose
      // like "touch DOM globals" or a message containing "window"
      // cannot trip it.
      const code = source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''")
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/`(?:[^`\\]|\\.)*`/g, '``');
      const dom = code.match(DOM_GLOBALS);
      if (dom) failures.push(`${file}: core must not reference DOM global '${dom[1]}'`);
    }
  }
  return seen.size;
}

const coreFiles = walk('src/index.ts', 'core', { core: true });
const browserFiles = walk('src/browser/index.ts', 'browser entry');
const clientFiles = walk('src/sveltekit/client.ts', 'sveltekit/client entry');
const relayFiles = walk('src/relay/index.ts', 'relay entry');

if (failures.length > 0) {
  console.error('Boundary check failed:');
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(
  `Boundary check OK (core files: ${coreFiles}, browser graph files: ${browserFiles}, ` +
    `sveltekit/client graph files: ${clientFiles}, relay graph files: ${relayFiles})`,
);
