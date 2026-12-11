import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// SvelteKit 3 has no svelte.config.js: the adapter, native tracing, and
// paths.base are configured here (spec section 10.2, D37).
// EXAMPLE_BASE_PATH=/base builds the base-path variant the e2e suite
// exercises; EXAMPLE_BUILD_DIR keeps variant builds side by side.
const base = process.env.EXAMPLE_BASE_PATH ?? '';

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({ out: process.env.EXAMPLE_BUILD_DIR ?? 'build' }),
      // EXAMPLE_NATIVE_TRACING=0 builds the fallback-span variant.
      tracing: { server: process.env.EXAMPLE_NATIVE_TRACING !== '0' },
      paths: { base: base as '' | '/base' },
    }),
  ],
});
