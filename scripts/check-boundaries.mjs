// Import-boundary gate. The shared tsconfig includes the DOM lib (the
// ./browser entry needs it), so `document` would typecheck in the core
// entry. This script is what actually keeps the entries honest:
//   - core (src/index.ts and its relative imports): no Node builtin
//     imports (`node:`-prefixed or bare, e.g. `fs`), no bare package
//     imports, no DOM globals. Type-only imports are exempt: the
//     shared types reference the @opentelemetry/api peer in type
//     position only, which emits no runtime import.
//   - ./browser, ./sveltekit/client, and ./relay entries: no Node
//     builtin imports anywhere in their relative graphs. (The Vite
//     bundle gate additionally proves this on the built output,
//     including secret-handling code paths and the 50 KB gzip budget.)
//   - ./node, ./sveltekit (server), and ./testing entries:
//     unrestricted (they are the Node entries).
// Dynamic imports with a plain string or template-literal specifier
// count like static ones. A relative import that cannot be resolved
// fails for every entry: an unresolvable edge would silently drop
// that subgraph from the walk. Imports mentioned in comments do not
// count.
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOM_GLOBALS =
  /\b(document|window|navigator|localStorage|sessionStorage|location|HTMLElement|customElements)\b/;
// Bare builtin names (`fs`, `path`, ...) and their first segments, so
// subpaths (`fs/promises`, `path/posix`) count too. A package whose
// name merely starts with a builtin name (`path-to-regexp`) does not:
// only a whole first segment matches.
const BUILTIN_FIRST_SEGMENTS = new Set(
  builtinModules.filter((name) => !name.startsWith('node:')).map((name) => name.split('/')[0]),
);

function isBuiltin(specifier) {
  return (
    specifier.startsWith('node:') ||
    builtinModules.includes(specifier) ||
    BUILTIN_FIRST_SEGMENTS.has(specifier.split('/')[0])
  );
}

// Captures the whole statement so type-only forms can be classified:
// `import type ... from`, `export type ... from`, an inline
// all-type clause (`import { type X } from`, but a mixed
// `import { type X, y } from` still counts), and type-position
// `import('...')` (preceded by `:` / `<` / `extends`, or a
// `type Name =` alias) are not runtime
// imports. Template-literal dynamic specifiers count when they are
// plain literals (no `${...}` interpolation to resolve).
const IMPORT_RE =
  /\b(import|export)\b(\s+type)?\s*([^'";]*?)\s*\bfrom\s*['"]([^'"]+)['"]|(:\s*|<\s*|extends\s+|\btype\s+[A-Za-z_$][\w$]*\s*=\s*)?\bimport\s*\(\s*['"`]([^'"`$]+)['"`]\s*\)|\bimport\s*['"]([^'"]+)['"]/g;

// Remove // and /* */ comments while preserving string and template
// literals verbatim (so a `//` inside a URL string is not a comment
// start, and import specifiers survive). Newlines inside block
// comments are kept so line numbers stay meaningful.
function stripComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
    } else if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\') {
          if (i < source.length) {
            out += source[i];
            i += 1;
          }
        } else if (c === quote || (quote !== '`' && c === '\n')) {
          break;
        }
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

// True when the clause is a brace list whose every specifier is
// inline type-only: `{ type X, type Y as Z }`. A default or namespace
// binding, an empty list (a side-effect import), or any value
// specifier makes it a runtime import.
function isInlineTypeOnlyClause(clause) {
  const trimmed = clause.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  const specifiers = trimmed
    .slice(1, -1)
    .split(',')
    .map((specifier) => specifier.trim())
    .filter((specifier) => specifier.length > 0);
  return (
    specifiers.length > 0 && specifiers.every((specifier) => /^type\s+[A-Za-z_$]/.test(specifier))
  );
}

function importsOf(file) {
  const source = stripComments(readFileSync(file, 'utf8'));
  const specifiers = [];
  for (const match of source.matchAll(IMPORT_RE)) {
    if (match[4] !== undefined) {
      if (!match[2] && !isInlineTypeOnlyClause(match[3])) specifiers.push(match[4]);
    } else if (match[6] !== undefined) {
      if (!match[5]) specifiers.push(match[6]);
    } else if (match[7] !== undefined) {
      specifiers.push(match[7]);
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
      if (isBuiltin(specifier)) {
        failures.push(`${file}: ${label} must not import '${specifier}'`);
      } else if (specifier.startsWith('.')) {
        const resolved = resolveRelative(file, specifier);
        if (resolved) queue.push(resolved);
        else failures.push(`${file}: cannot resolve relative import '${specifier}'`);
      } else if (core) {
        failures.push(`${file}: core must not import package '${specifier}'`);
      }
    }
    if (core) {
      // Comments are already stripped; strip strings too so prose in
      // a message containing "window" cannot trip the DOM scan.
      const code = source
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
