# Relay security

The relay is the trust boundary between a browser — which anyone
can script — and your observability backend, which holds
credentials and accepts whatever it is sent. This page is the
threat model and the controls, in the order a request meets them.
Option names and defaults are in the
[configuration reference](configuration.md#relay-entry-auricvexspectrorelay);
this page explains why they are what they are.

## Threat model

Assume the client is hostile. Anyone can extract the relay path
from your page source and POST to it with a script, replaying or
forging any payload, from any network. The relay must therefore
guarantee, against an unauthenticated or authenticated-but-hostile
client:

- **No credential disclosure.** Upstream credentials exist only in
  server configuration/environment. They are never sent to the
  browser, never accepted from the client, and never reflected in
  responses. Client `Authorization` and `Cookie` headers are never
  forwarded; the upstream header set is built from scratch.
- **No identity forgery.** The client cannot assert which service,
  environment, release, or user its telemetry belongs to. Identity
  is stamped server-side from configuration and from your auth
  callback's return value.
- **No backend abuse.** The relay is not an open proxy, an
  amplification vector, or a free write path into your backend:
  origin, auth, rate, size, record-count, and schema limits all
  apply before anything is forwarded, and the original body is
  never forwarded byte-for-byte.
- **No stored payload attacks.** Telemetry lands in dashboards and
  log viewers. Payloads are schema-validated, canonicalized, and
  re-redacted server-side, with caps on every string, list, and
  nesting level, so a hostile client cannot smuggle oversized or
  deeply nested structures, duplicate keys, or secret-shaped values
  past the browser's own redaction by skipping the browser library
  entirely.
- **No CSRF.** A cross-site page must not be able to make a
  victim's browser POST telemetry with the victim's cookies.

What the relay does **not** protect against: an authenticated user
sending false-but-well-formed telemetry about their own session
(that is inherent to browser telemetry — treat browser data as
untrusted input in dashboards and alerts, and never make
authorization decisions from it), and volumetric attacks at the
network layer (that is your CDN/WAF/load balancer's job; the relay
limits make each request cheap to reject, they do not absorb a
flood).

## Fail-closed auth, and the anonymous warning

The relay is fail-closed by default. With neither an `auth`
callback (`sveltekit.relayAuth` in SvelteKit) nor an explicit
anonymous opt-in, every request is rejected with `403` and a
warning is logged at handler creation. There is no mode where
forgetting to configure auth silently opens the relay.

Your auth callback receives the raw `Request` — in SvelteKit, relay
requests bypass application hooks by design, so this callback is
the one and only auth point for relay traffic and your session hook
has not run before it. Validate the session properly (signature,
expiry, revocation); spectro never derives identity from cookies
itself. Return:

- `false` — reject with `401`.
- `true` — accept, no subject identity.
- `{ subjectId }` — accept and stamp the opaque subject ID
  server-side (below). It must be a non-empty string of at most 256
  characters without control characters.

Any other return shape, a throwing callback (`500`), or exceeding
`authTimeoutMs` (default 2000 ms, `503`) fails closed. Auth
failures consume no post-auth rate-limit budget.

> **Anonymous mode warning.** `allowAnonymous: true`
> (`sveltekit.allowAnonymousRelay: true`) is for genuinely public
> sites with no session to validate. It makes the relay a public,
> rate-limited write path into your observability backend: anyone
> on the internet can submit well-formed telemetry attributed to
> your service, bounded only by the origin check (which a
> non-browser client can satisfy by setting the header — origin
> validation is a CSRF control, not authentication), the staged
> rate limits, and the payload caps. Expect junk data and budget
> for it; keep the per-IP limits tight, and prefer auth whenever
> the application has any session concept at all. If both `auth`
> and anonymous mode are set, auth wins and anonymous mode is
> ignored (with a warning) — set exactly one, so the configuration
> says what it means.

## Staged limits

Checks run cheapest-first, so floods cost almost nothing and no
stage does work a later rejection would waste. Defaults are in the
[configuration reference](configuration.md#relaylimits); every
stage's rejection increments relay diagnostics.

1. **Method and path.** `POST` only (`405` otherwise), and the path
   must end in `/v1/traces` or `/v1/logs` (`404` otherwise; there
   is no metrics relay — browser vitals travel as log records).
   `OTEL_SDK_DISABLED=true` answers `503`.
2. **Pre-auth per-IP limit** (`preAuthPerIpPerMinute`, default
   120): before auth and before any body work. Over it: `429` with
   `Retry-After`.
3. **Origin validation** (CSRF control, below). Mismatch or
   missing: `403`.
4. **Content checks.** OTLP/JSON only: any other media type,
   including `application/x-protobuf`, gets `415`. Content
   encoding must be absent, `identity`, or `gzip` (`415`
   otherwise). The spectro client marker (`x-spectro-client: 1`,
   or the beacon marker for `sendBeacon`, which cannot set
   headers) must be present and correct (`400` otherwise) — this
   is a cheap filter for unrelated traffic, not a security
   control; origin validation is the CSRF control.
5. **Auth** (above). `401` / `403` / `500` / `503` on failure.
6. **Post-auth limits:** per-subject (`perSubjectPerMinute`,
   default 60; keyed by the auth subject, or the client address
   when anonymous or subjectless) and per-IP (`perIpPerMinute`,
   default 300), consumed together or not at all. Payload
   `session.id` values are untrusted and are never a primary
   rate-limit key — rotating them buys nothing.
7. **Wire cap** (`maxWireBytes`, default 256 KiB), enforced while
   streaming the body, before decompression. Over it: `413`,
   upstream untouched.
8. **Decompressed cap** (`maxDecompressedBytes`, default 1 MiB),
   enforced during gzip decompression, so a zip bomb is stopped at
   the cap rather than after expansion. Over it: `413`.
9. **Parse, schema-validate, canonicalize** (below), including the
   record cap (`maxRecordsPerRequest`, default 1000; over it:
   `413`) and a JSON nesting-depth cap of 32. Schema violations:
   `400`.
10. **Forward** the canonical re-encode, one attempt, bounded by
    `upstreamTimeoutMs` (default 10 s), redirects not followed (so
    upstream credentials cannot be bounced to another host), no
    relay-side retry (the browser client owns batch retry; a relay
    retry would only duplicate). Upstream 2xx answers the client
    `202`; an upstream partial-success rejected-record count is
    counted in `relayUpstreamRejectedRecords`, never reflected
    with the upstream body. Upstream `429` is passed through as
    `429` with a sanitized `Retry-After`; other upstream failures
    answer `502`. Upstream bodies and headers are never reflected
    to the client.

Rate limiters are in-memory token buckets in the relay process.
Behind multiple relay instances, each instance limits
independently — size the limits with your instance count in mind,
or enforce a global limit at your edge as well.

## JSON-only canonicalization

The relay accepts OTLP/JSON only and rejects protobuf with `415` —
no pass-through, no unsafe opt-in. Validating, redacting, and
identity-stamping a payload requires decoding it, and JSON is the
format the browser client sends. If your backend only accepts
protobuf, put a collector behind the relay; do not ask the relay
to forward what it cannot inspect.

The forwarded body is a canonical re-encode built field by field
from the validated payload. The original body is never forwarded,
so nothing unexamined — unknown fields, duplicate keys, exotic
encodings, oversized strings — reaches the backend:

- **Schema validation** of the OTLP structure: resource/scope
  entries, spans, log records, span events and links, timestamps,
  and attribute value shapes are checked and capped (for example
  at most 16 resource entries, 64 scope entries, 128 events and
  128 links per span, 128 attributes per list, 20000 attributes
  and 250000 value nodes per request). Duplicate attribute keys
  are a `400`.
- **String caps:** attribute string values at most 8192
  characters; names, log bodies, status and severity text at most
  4096. Over-cap values are truncated and counted, not forwarded
  whole.
- **Re-redaction:** the full built-in redaction runs again
  server-side (credential-shaped keys, bearer/JWT/card/email value
  rules, URL query/fragment stripping — see
  [Privacy and defaults](privacy.md#redaction)). The browser's
  redaction is a privacy default for honest clients; the relay's
  is the enforcement point for hostile ones. Note the relay always
  redacts email addresses, even if the browser config set
  `redactEmail: false` — the server does not take the client's
  word for its privacy settings.
- **Scope attributes are dropped**, not forwarded, and the scope
  name/version are stamped as spectro's own.

## Identity stamping

Client-asserted identity is stripped at every level — resource,
scope, span, log, event, link, and inside nested values:
`user.id`, the relay's own subject stamp key, and every
`service.*` key, including case and separator variants
(`User.Id`, `user_id`, `Service.Name`). Resource attributes
outside the browser allowlist (`browser.name`, `browser.version`,
`os.name`, `telemetry.sdk.*`, and the stamped identity keys) are
stripped as well.

What the backend receives is stamped by the server:
`service.name` from relay configuration, `service.version` /
`spectro.release` and `deployment.environment.name` when
configured, `telemetry.sdk.*` as spectro's own, and — when your
auth callback returned one — the subject ID as
`spectro.relay.subject_id`. That subject stamp is the only user
identity in relayed telemetry, and it is exactly as trustworthy as
your session validation. A client-supplied `session.id` survives
only if it is a well-formed UUID; malformed values are removed.

## CSRF and origin

Every relay request must carry an `Origin` header exactly equal to
the trusted origin — scheme, host, and port. Missing or mismatched
origins are rejected with `403` in every mode, including anonymous
mode, and there is no CORS mode: the relay is same-origin only.
Cross-site form posts, cross-site beacons, and cross-site fetches
against a cookie-authenticated relay are therefore all rejected
before auth runs, and a cross-site page cannot read responses in
any case. For the standalone handler the trusted origin is the
required `trustedOrigin` option; in SvelteKit it is the request's
own origin as SvelteKit reports it.

Cross-origin browser telemetry (a page on one origin reporting to
another) does not use the relay: it uses the browser's
direct-endpoint mode against a collector or proxy with its own
CORS and ingress controls, which are then that endpoint's
responsibility.

## Client-address trust

Rate-limit keys come from a client address the **host** supplies:
`getClientAddress` for the standalone handler, SvelteKit's
`event.getClientAddress()` in the SvelteKit integration. The relay
never parses `X-Forwarded-For` or similar headers itself, so a
spoofed forwarding header cannot change a client's rate-limit key
or evade a limit. The flip side is your responsibility: only
configure your platform/framework to trust forwarding headers when
a proxy you control sets them, because whatever
`getClientAddress` returns is what the relay believes. Without a
trusted address, all requests share one `unknown` bucket — safe,
but coarse: one abusive client can exhaust the shared budget, so
supply a real address source in production.

## Diagnostics

`handler.diagnostics()` (standalone) or the server guard's
`diagnostics()` (SvelteKit) expose `relayRequests`,
`relayRejected`, `relayRateLimited`, and
`relayUpstreamRejectedRecords`, incremented once per request at
its terminal decision. They contain no payload data, addresses, or
credentials, and are safe to expose on a health endpoint — a rising
`relayRejected` rate is your signal that someone is probing the
relay or a client is misconfigured.
