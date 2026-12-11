# Task runner mirroring the package.json scripts (the contract).
# `just ci` is the full local gate.

default:
    @just --list

# Install with the frozen lockfile
install:
    pnpm install --frozen-lockfile

# Format, lint, typecheck, boundary/exports/changelog gates
check:
    pnpm check

# Format and organise imports in place
format:
    pnpm format

# Unit tests
test:
    pnpm test

# Tests with the coverage gate
coverage:
    pnpm test:coverage

# Build the package
build:
    pnpm build

# Build + publint + attw + tarball + bundle budget + clean-room smoke
# + TypeScript consumer (TS 5.0 floor and current TS)
package:
    pnpm package

# Production dependency licence allowlist (also in the CI check job)
licenses:
    pnpm check:licenses

# Playwright e2e across the browser matrix (separate CI workflow)
e2e:
    pnpm test:e2e

# Full local gate (CI additionally runs the clean-consumer job on the
# Node floor; e2e is a separate workflow)
ci: check licenses coverage package
