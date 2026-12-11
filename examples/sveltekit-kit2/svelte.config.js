import adapter from '@sveltejs/adapter-node';

// SvelteKit 2.70.x configuration (spec section 10.2, D37): native
// tracing and instrumentation.server.ts are experimental flags here,
// unlike Kit 3 where they are vite.config options / auto-detected.
const base = process.env.EXAMPLE_BASE_PATH ?? '';

/** @type {import('@sveltejs/kit').Config} */
const config = {
  kit: {
    adapter: adapter({ out: process.env.EXAMPLE_BUILD_DIR ?? 'build' }),
    paths: { base },
    experimental: {
      tracing: { server: true },
      instrumentation: { server: true },
    },
  },
};

export default config;
