import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// SvelteKit 2: adapter, paths.base, and the experimental
// tracing/instrumentation flags live in svelte.config.js (D37).
export default defineConfig({
  plugins: [sveltekit()],
});
