# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities **privately** through GitHub's
private vulnerability reporting for this repository:

<https://github.com/auricvex/spectro-js/security/advisories/new>

Do not open a public issue, pull request, or discussion for a
security report, and do not include real credentials, tokens, or
personal data in a report. A minimal reproduction with example values
(for example `example.com` endpoints and placeholder tokens) is ideal.

## What to expect

- Acknowledgement of the report as soon as the maintainer can
  reasonably respond.
- An assessment of impact and, where a fix is needed, a coordinated
  fix and disclosure through a GitHub security advisory.
- Credit in the advisory if you would like it.

## Supported versions

spectro is pre-release (no version has been published to npm yet).
Security fixes land on `main` until the first release; after that,
the latest published release line is supported.

## Scope notes

spectro is an observability library: its security surface includes
redaction before export, the browser relay's authentication and abuse
limits, and the guarantee that upstream credentials never reach
browser code. Reports that demonstrate a redaction bypass, a relay
authentication or origin-check bypass, credential leakage into
browser bundles or exported telemetry, or telemetry code throwing
into application code after `init()` are all in scope.
