import { defineConfig } from 'tsdown';

// One entry per package.json subpath export. ESM only, declarations and
// source maps published (see CONTRIBUTING.md). Dependencies and peer
// dependencies stay external so the application shares one
// @opentelemetry/api instance with spectro. Output extensions are
// pinned explicitly so the exports map, tarball check, and bundle
// check point at real filenames (.js / .d.ts, never .mjs / .d.mts)
// regardless of tsdown defaults.
export default defineConfig({
  entry: [
    'src/index.ts',
    'src/node/index.ts',
    'src/browser/index.ts',
    'src/sveltekit/index.ts',
    'src/sveltekit/client.ts',
    'src/relay/index.ts',
    'src/testing/index.ts',
  ],
  format: ['esm'],
  target: 'es2022',
  platform: 'neutral',
  dts: true,
  sourcemap: true,
  treeshake: true,
  clean: true,
  outDir: 'dist',
  outExtensions: () => ({ js: '.js', dts: '.d.ts' }),
  // Node builtins stay external (the ./node and ./testing entries
  // import node: builtins); platform 'neutral' would otherwise warn
  // about unresolved imports.
  deps: { neverBundle: [/^node:/] },
});
