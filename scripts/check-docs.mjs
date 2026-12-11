// Documentation drift gate (Phase 4): the configuration reference
// must document every option the code accepts, and every TypeScript
// example in docs/ must typecheck against the real entry points.
//
// 1. Option names are extracted from the public config interfaces in
//    src/ and must appear in docs/configuration.md. Adding an option
//    to the code without documenting it fails here; documenting an
//    option in a table that no longer exists in code also fails.
// 2. Every OTEL_*/NODE_ENV variable read in src/ must be documented
//    in docs/configuration.md (per-signal template names expanded).
// 3. Every ```ts fenced block under docs/ is extracted and
//    typechecked with the package's strict settings, with
//    @auricvex/spectro/* mapped to src/ and minimal ambient stubs
//    for the application-side modules snippets legitimately import
//    (@sveltejs/kit, $app/navigation, ...). Runnable behaviour is
//    covered by examples/ in the test and e2e suites.
// 4. Relative Markdown links under docs/ (and docs links from the
//    README) must resolve to a file, and #anchors to a heading.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];

function read(path) {
  return readFileSync(join(root, path), 'utf8');
}

function walk(dir, suffix) {
  const out = [];
  for (const entry of readdirSync(join(root, dir))) {
    const path = join(dir, entry);
    if (statSync(join(root, path)).isDirectory()) {
      out.push(...walk(path, suffix));
    } else if (entry.endsWith(suffix)) {
      out.push(path);
    }
  }
  return out.sort();
}

// ---- 1. Options extracted from src/ types --------------------------

const INTERFACES = [
  { file: 'src/types.ts', name: 'SamplingConfig', prefix: '' },
  { file: 'src/types.ts', name: 'SamplingRule', prefix: '' },
  { file: 'src/types.ts', name: 'TracedOptions', prefix: '' },
  { file: 'src/node/config-types.ts', name: 'NodeConfig', prefix: '' },
  { file: 'src/node/config-types.ts', name: 'SvelteKitServerOptions', prefix: 'sveltekit.' },
  { file: 'src/browser/config.ts', name: 'BrowserConfig', prefix: '' },
  { file: 'src/relay/handler.ts', name: 'RelayOptions', prefix: '' },
  { file: 'src/relay/handler.ts', name: 'RelayLimits', prefix: 'limits.' },
  { file: 'src/sveltekit/client.ts', name: 'ClientHandleErrorInput', prefix: '' },
];

/** Top-level member names of `export interface <name> { ... }`. */
function interfaceMembers(source, name) {
  const start = source.indexOf(`export interface ${name} {`);
  if (start === -1) {
    failures.push(`interface ${name} not found (renamed? update scripts/check-docs.mjs)`);
    return [];
  }
  let depth = 0;
  let end = start;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') depth -= 1;
    if (depth === 0) {
      end = i;
      break;
    }
  }
  const body = source
    .slice(source.indexOf('{', start) + 1, end)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  const members = [];
  let nested = 0;
  for (const line of body.split('\n')) {
    if (nested === 0) {
      const match = /^\s{2}(?:readonly\s+)?([A-Za-z][A-Za-z0-9]*)\??:/.exec(line);
      if (match) members.push(match[1]);
    }
    nested += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
  }
  return members;
}

const configDoc = read('docs/configuration.md');
const knownTokens = new Set(['_(no config field)_']);
let optionCount = 0;

for (const { file, name, prefix } of INTERFACES) {
  for (const member of interfaceMembers(read(file), name)) {
    optionCount += 1;
    // Browser sampling is an inline { ratio?: number }: document the
    // nested path, not the bare container name.
    const token =
      name === 'BrowserConfig' && member === 'sampling' ? 'sampling.ratio' : `${prefix}${member}`;
    knownTokens.add(token);
    knownTokens.add(member);
    if (prefix !== '') knownTokens.add(`${prefix}${member}`);
    if (!configDoc.includes(`\`${token}\``)) {
      failures.push(`docs/configuration.md does not document \`${token}\` (${name} in ${file})`);
    }
  }
}

// Reverse: first-cell tokens of configuration tables must be real
// options (or environment variables, checked below), so a removed
// option cannot linger in the reference.
const envVars = new Set();
for (const file of walk('src', '.ts')) {
  const source = read(file);
  for (const match of source.matchAll(/\b(OTEL_[A-Z_]+|NODE_ENV)\b/g)) {
    envVars.add(match[1]);
  }
  // Per-signal names built by template: OTEL_EXPORTER_OTLP_${signal}_ENDPOINT
  if (source.includes('OTEL_EXPORTER_OTLP_$' + '{signal.toUpperCase()}_ENDPOINT')) {
    for (const signal of ['TRACES', 'LOGS', 'METRICS']) {
      envVars.add(`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`);
    }
  }
}
// Template-literal prefixes (OTEL_EXPORTER_OTLP_${...}) are not variables.
for (const variable of [...envVars]) {
  if (variable.endsWith('_')) envVars.delete(variable);
}
for (const variable of envVars) {
  knownTokens.add(variable);
  if (!configDoc.includes(`\`${variable}\``)) {
    failures.push(`docs/configuration.md does not document environment variable ${variable}`);
  }
}

for (const line of configDoc.split('\n')) {
  const match = /^\|\s*`([^`]+)`\s*\|/.exec(line);
  if (match && !knownTokens.has(match[1])) {
    failures.push(
      `docs/configuration.md table documents \`${match[1]}\`, which is not an option in src/`,
    );
  }
}

// ---- 2. Typecheck every TypeScript example in docs/ ----------------

const docFiles = walk('docs', '.md');
// A fence the extractor below does not recognise (```typescript,
// ```ts with trailing spaces, ...) would silently escape the
// typecheck, so only the exact fence spellings in use are allowed.
for (const file of docFiles) {
  for (const line of read(file).split('\n')) {
    if (line.startsWith('```') && !/^```(ts|sh|text)?$/.test(line)) {
      failures.push(
        `${file} has unrecognised code fence ${JSON.stringify(line)}; ` +
          'use ```ts so the example is typechecked',
      );
    }
  }
}
const snippets = [];
for (const file of docFiles) {
  const source = read(file);
  for (const match of source.matchAll(/^```ts\n([\s\S]*?)^```$/gm)) {
    snippets.push({ file, code: match[1] });
  }
}
if (snippets.length === 0) {
  failures.push('no TypeScript examples found under docs/ (extraction broken?)');
}

const STUBS = `
// Ambient stubs for application-side modules documentation snippets
// legitimately import. spectro itself is mapped to src/ for real.
declare module '@sveltejs/kit/hooks' {
  export function sequence(
    ...handles: Array<(input: never) => Promise<Response> | Response>
  ): (input: never) => Promise<Response>;
}
declare module '@sveltejs/kit/vite' {
  export function sveltekit(options?: unknown): never;
}
declare module '@sveltejs/adapter-node' {
  const adapter: (options?: unknown) => unknown;
  export default adapter;
}
declare module '$app/navigation' {
  import type {
    SpectroAfterNavigate,
    SpectroBeforeNavigate,
  } from '@auricvex/spectro/sveltekit/client';
  export const beforeNavigate: SpectroBeforeNavigate;
  export const afterNavigate: SpectroAfterNavigate;
}
`;

const tmp = mkdtempSync(join(root, '.docs-check-'));
try {
  snippets.forEach((snippet, index) => {
    writeFileSync(join(tmp, `snippet-${index}.ts`), snippet.code);
  });
  writeFileSync(join(tmp, 'stubs.d.ts'), STUBS);
  writeFileSync(
    join(tmp, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        moduleDetection: 'force',
        types: ['node'],
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        verbatimModuleSyntax: true,
        skipLibCheck: true,
        noEmit: true,
        paths: {
          '@auricvex/spectro': ['../src/index.ts'],
          '@auricvex/spectro/node': ['../src/node/index.ts'],
          '@auricvex/spectro/browser': ['../src/browser/index.ts'],
          '@auricvex/spectro/sveltekit': ['../src/sveltekit/index.ts'],
          '@auricvex/spectro/sveltekit/client': ['../src/sveltekit/client.ts'],
          '@auricvex/spectro/relay': ['../src/relay/index.ts'],
          '@auricvex/spectro/testing': ['../src/testing/index.ts'],
        },
      },
      include: ['*.ts'],
    }),
  );
  try {
    execFileSync(
      process.execPath,
      [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(tmp, 'tsconfig.json')],
      { encoding: 'utf8' },
    );
  } catch (error) {
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}`.replaceAll(tmp, '<docs>');
    failures.push(`documentation examples do not typecheck:\n${output.trim()}`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ---- 3. Relative links and anchors ---------------------------------

function slug(heading) {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

const anchors = new Map();
function anchorsOf(file) {
  if (!anchors.has(file)) {
    const set = new Set();
    for (const match of read(file).matchAll(/^#{1,6}\s+(.+)$/gm)) {
      set.add(slug(match[1]));
    }
    anchors.set(file, set);
  }
  return anchors.get(file);
}

for (const file of [...docFiles, 'README.md']) {
  for (const match of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1];
    if (/^(https?:|mailto:)/.test(target)) continue;
    const [pathPart, anchor] = target.split('#');
    const resolved =
      pathPart === '' ? file : relative(root, resolve(root, dirname(file), pathPart));
    if (pathPart !== '' && !existsSync(join(root, resolved))) {
      failures.push(`${file} links to missing file ${target}`);
      continue;
    }
    if (anchor && resolved.endsWith('.md') && !anchorsOf(resolved).has(anchor)) {
      failures.push(`${file} links to missing anchor ${target}`);
    }
  }
}

if (failures.length > 0) {
  console.error('Docs check failed:');
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(
  `Docs check OK (${optionCount} options, ${envVars.size} environment variables, ` +
    `${snippets.length} TypeScript examples typechecked, links resolved)`,
);
