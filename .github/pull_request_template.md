## Summary

<!-- What changes and why. -->

## Checklist

- [ ] `pnpm check` passes (format, lint, typecheck, gates)
- [ ] `pnpm test:coverage` passes
- [ ] `pnpm package` passes (publint, attw, tarball, bundle, smoke)
- [ ] `CHANGELOG.md` entry added under `[Unreleased]`
- [ ] Core entry stays runtime-agnostic (no `node:` imports, no DOM globals)
- [ ] Browser/client bundle stays within budget and free of Node builtins
      and secret-handling code; e2e run if SvelteKit/browser behaviour changed
