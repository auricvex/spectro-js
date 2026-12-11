# Releasing `@auricvex/spectro`

Maintainer-only. Releases are changelog plus tag: no release bot, no
Changesets, and no long-lived npm token. The normal flow is at the
bottom; the first release (`0.1.0`) needs the one-time bootstrap
first, because npm Trusted Publishing can only be configured on a
package that already exists on npm, so the very first publish cannot
use OIDC.

Status: steps 1-6 are done (2026-12-12) — the `0.0.0` placeholder is
published, the secret is deleted, and the Trusted Publisher is
configured. The bootstrap section below is kept as the historical
record of how the first publish worked; do not run it again. The
remaining first-release steps are 7-11.

Work through the first-release checklist in order. Steps marked
**manual** happen in the npm or GitHub web UI and cannot be done from
this repository. Never put an npm token in a workflow input, a file,
chat, or a commit: dispatch inputs are visible in the run UI and API.
The only place the bootstrap token may exist is the temporary
`NPM_BOOTSTRAP_TOKEN` repository secret, and only until step 5.

## Before you start

- [ ] This branch's work is merged to `main` and CI on `main` is
      green. `bootstrap.yml` refuses to run from any ref other than
      `main`, and `release.yml` refuses a tag whose commit is not an
      ancestor of `origin/main`.
- [ ] `package.json` version is still `0.0.0`. Bootstrap publishes
      the `0.0.0` placeholder and aborts on any other version. Do
      **not** bump to `0.1.0` yet.
- [ ] `CHANGELOG.md` carries the draft `## [0.1.0] - Unreleased`
      section. Dating it is part of step 7, not now.
- [ ] You control the `@auricvex` npm scope and can publish under
      it, with two-factor authentication enabled on the npm account.
      Confirm the name is still unclaimed (`npm view
      @auricvex/spectro` should 404), knowing that a 404 proves
      absence, not publishability: the bootstrap publish is the real
      test.
- [ ] The step 7 version-bump change is ready to merge immediately
      after bootstrap. Once the Trusted Publisher is configured in
      step 6, the real `0.1.0` OIDC publish must happen **within the
      2-day trust-validation window** or the configuration expires,
      so do not start bootstrap before a window in which you can
      finish steps 6-9.
- [ ] Optional but recommended rehearsal, publishes nothing:
      dispatch `bootstrap.yml` from `main` with `package_name` set
      to `@auricvex/spectro` and `dry_run` **checked** (the
      default). No secret is needed for a dry run. It runs the
      guards, the full gate, and `npm publish --dry-run`. A manual
      dispatch of `release.yml` is likewise dry-run only; at version
      `0.0.0` it rehearses with the `[Unreleased]` changelog
      section.

## First release: bootstrap, then `v0.1.0`

1. [ ] **Manual — create a granular npm token.** On npmjs.com, create
       a granular access token with read-write package access for
       the `@auricvex` scope, the shortest expiry offered, and
       bypass-2FA enabled (the workflow cannot answer a 2FA prompt).
       This token exists for exactly one publish.
2. [ ] **Manual — add the temporary secret.** In the GitHub
       repository `auricvex/spectro-js`, add a repository secret
       named exactly `NPM_BOOTSTRAP_TOKEN` containing that token.
       Repository secret, not an environment secret, and never a
       workflow input.
3. [ ] **Manual — dispatch the real bootstrap.** Run the
       `bootstrap.yml` workflow ("Bootstrap npm package") from
       `main` with `package_name` set to `@auricvex/spectro` and
       `dry_run` **unchecked**. Unchecking is the deliberate act
       that publishes. The workflow re-checks the name, the `0.0.0`
       version, the secret's presence, and that the package does not
       exist yet, runs the full gate, then publishes `0.0.0` with
       `--tag bootstrap` and without provenance.
4. [ ] **Verify the placeholder.** The run is green, and
       `npm view @auricvex/spectro@0.0.0 version` prints `0.0.0`.
       Check `npm view @auricvex/spectro dist-tags` and note where
       `bootstrap` and `latest` point; step 9 re-checks them after
       the real release.
5. [ ] **Manual — delete the secret and revoke the token, now.**
       Delete the `NPM_BOOTSTRAP_TOKEN` repository secret, then
       revoke the granular token on npmjs.com. Both, immediately,
       before configuring anything else. No long-lived npm token may
       survive bootstrap.
6. [ ] **Manual — configure the Trusted Publisher.** On npmjs.com,
       open `@auricvex/spectro` → Settings → Trusted Publisher →
       GitHub Actions, and enter exactly the values in the "Step 6
       values" table below, taken from
       `.github/workflows/release.yml`. The 2-day validation window
       starts now; steps 7-9 must complete inside it.
7. [ ] **Bump the version and date the changelog, then merge.** In
       one change: set `package.json` version to `0.1.0`, and change
       the changelog heading `## [0.1.0] - Unreleased` to
       `## [0.1.0] - YYYY-MM-DD` with the release date, deleting the
       draft note under it. Leave the `[Unreleased]` section in
       place above it. Merge to `main` and wait for CI green. The
       release workflow requires tag version, `package.json`
       version, and a non-empty changelog section for that version
       to agree, and the tagged commit to be on `origin/main`.
8. [ ] **Tag and push, inside the 2-day window.** Run the commands
       under "Step 8 commands" below. The tag push is the publish.
       `release.yml` runs the full gate in a read-only `verify` job,
       then the `publish` job publishes to npm via Trusted
       Publishing (OIDC, with provenance) and creates the GitHub
       Release `v0.1.0` from the changelog section. Dispatching
       `release.yml` by hand never publishes; it is a dry-run
       rehearsal only.
9. [ ] **Verify the OIDC publish and provenance.** The `Release`
       workflow run for the tag is green in both jobs.
       `npm view @auricvex/spectro@0.1.0 version` prints `0.1.0`,
       `npm view @auricvex/spectro dist-tags` shows `latest` on
       `0.1.0` (and `bootstrap` still on `0.0.0`), the npm package
       page shows the provenance attestation for `0.1.0`, and the
       GitHub Release `v0.1.0` exists with the changelog section as
       its notes.
10. [ ] **Verify a clean install from npm.** Run the commands under
        "Step 10 commands" below, in a fresh temporary directory
        outside this repository and its workspace. With no endpoint
        configured the sample runs console-only and says so
        explicitly; that is the expected output, not a failure. Also
        confirm the README install instructions match what you just
        ran.
11. [ ] **Manual — disallow tokens.** On npmjs.com, in the package
        settings for publishing access, require two-factor
        authentication and disallow tokens. From here on, Trusted
        Publishing is the only publish path. Confirm no
        `NPM_BOOTSTRAP_TOKEN` secret remains in the repository and
        that no `NPM_TOKEN` secret was ever created.

### Step 6 values

| Field                | Value                                  |
| -------------------- | -------------------------------------- |
| Organization or user | `auricvex`                             |
| Repository           | `spectro-js`                           |
| Workflow filename    | `release.yml` (filename only, no path) |
| Environment name     | leave **blank** (see below)            |
| Allowed actions      | allow `npm publish` (not stage-only)   |

The publish job in `release.yml` declares no environment, so naming
one in the Trusted Publisher would break OIDC matching. Leave the
environment field empty.

### Step 8 commands

```sh
git checkout main
git pull
git tag -a v0.1.0 -m "v0.1.0"
git push origin v0.1.0
```

### Step 10 commands

```sh
mkdir /tmp/spectro-clean && cd /tmp/spectro-clean
npm init -y
npm install @auricvex/spectro@0.1.0 @opentelemetry/api@^1.10.0
node --input-type=module -e "
  import { init, logger, traced } from '@auricvex/spectro/node';
  const guard = init({ serviceName: 'example-service' });
  await traced('example.operation', async () => {
    logger.info('operation complete');
  });
  await guard.shutdown();
  console.log('clean install OK');
"
```

## If something fails

- **Bootstrap guard or gate fails before publishing:** nothing was
  published. Fix the cause on `main`, then dispatch again. The
  secret and token may stay only while you are actively retrying;
  if you stop, do step 5 and start over with a fresh token later.
- **Bootstrap published but a later step stalls:** the `0.0.0`
  placeholder under the `bootstrap` tag is harmless. Still do step 5
  immediately. If the 2-day window after step 6 expires before the
  tag publish, reconfigure the Trusted Publisher and then tag; do
  not fall back to a token publish of `0.1.0`.
- **OIDC publish fails (Trusted Publisher mismatch):** re-check the
  step 6 values character for character, especially the blank
  environment and the bare workflow filename, fix them on npmjs.com,
  then re-run the failed `Release` workflow run for the tag. Do not
  create a token, and do not dispatch `release.yml` expecting a
  publish: dispatch is dry-run only.
- **Publish succeeded but the GitHub Release is missing:** re-run the
  `Release` workflow run for the tag. The publish job checks npm
  first and skips re-publishing an existing version, then creates
  the release if missing.
- **Tag pushed at the wrong commit or with a version mismatch:**
  if nothing has published, delete the tag locally and on the
  remote, fix, and re-tag. Once a version is on npm it is immutable
  and can never be reused or moved: never move a published tag.
- **A bad `0.1.0` reached npm:** do not unpublish as a first resort.
  Deprecate the version on npm with a pointer to the fix, land the
  fix, and release `0.1.1` through the normal flow below.
- **Token exposure at any point:** revoke the token on npmjs.com
  first, delete the secret, then audit the npm account and the
  repository before creating any replacement.

## Normal releases after `0.1.0`

1. Move the `[Unreleased]` changelog entries under a dated
   `## [X.Y.Z] - YYYY-MM-DD` heading and bump `package.json` to
   `X.Y.Z`, in the same change. Merge to `main`, CI green.
2. Tag `vX.Y.Z` on the merged commit and push the tag. That is the
   whole release: `release.yml` gates, publishes via Trusted
   Publishing with provenance, and creates the GitHub Release from
   the changelog section.
3. Verify as in steps 9-10 above. Pre-1.0, minor versions may break
   API with every break documented in the changelog; patch versions
   never break.
