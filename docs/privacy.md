# Privacy and defaults

spectro's defaults are the privacy story: collection is minimal by
construction, redaction runs before anything is exported, and
consent — when the application wires it — gates collection itself,
not just sending. Weakening a privacy default is treated as a
breaking change at any version.

This page states what is collected per signal, what is never
collected, and where the honest limits are. It describes the
library's behaviour; whether a given deployment needs consent, and
for what, is the deploying application's legal call, not spectro's.

## What is collected, per signal

### Node (server)

- **Traces:** spans the application creates with `traced()`, spans
  from the OpenTelemetry escape hatch (`guard.otel`), and — in
  SvelteKit — SvelteKit's native spans, which flow through spectro's
  processors. spectro patches no libraries by default, so it
  creates no spans for your database, HTTP client, or framework
  beyond the SvelteKit layer.
- **Logs:** records the application emits through `logger`, plus
  captured exceptions. Severity, message body, attributes as given
  (redacted), and trace/span IDs when a span is active.
- **Metrics:** HTTP RED metrics (`http.server.request.duration`,
  `http.server.active_requests`) keyed by route **pattern**, never a
  concrete path, with normalized method and `error.type`; and Node
  runtime metrics (event-loop delay p95, heap used/total, GC
  duration) when `runtimeMetrics` is on (the default).
- **Resource attributes:** allowlist only — `service.name`,
  `service.version`, `deployment.environment.name`,
  `spectro.release`, `telemetry.sdk.*`, and
  `process.runtime.name`/`version`. Hostname, process ID, container
  ID, and cloud identity attributes never survive, even when an
  environment variable or detector supplies them.

### Browser

Browser events travel as OTLP log records; fetch and manual
instrumentation are spans. There is no browser metrics signal.

| Event / span                      | Default | What it carries                                                                                                                                                                                                                                                                                                                    |
| --------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spectro.browser.navigation`      | on      | Navigation type (`initial`, `spa`, `back-forward`, `reload`), normalized path, route pattern when the SvelteKit helper supplies one, duration when known, and — for the initial navigation — a link to the server trace when one was injected.                                                                                     |
| `spectro.browser.web_vital`       | on      | Metric name (CLS, INP, LCP, FCP, TTFB), value, rating, and route/path. No element attribution, no URLs beyond the normalized path.                                                                                                                                                                                                 |
| `spectro.browser.error`           | on      | Exception type, message, and stack trace (redacted, capped), a fingerprint, and a repeat count. Deduplicated per fingerprint and rate-capped per session (below).                                                                                                                                                                  |
| `spectro.browser.user_action`     | on      | Action type (`click`/`submit`), element tag name, role, input type, normalized route, and an explicit `data-spectro-action` label when the application put one there. **Never** text content, input values, `name` attributes, or element IDs. Password-field clicks record only the action type and route — not even the element. |
| fetch spans                       | on      | Method, normalized URL (origin + path, ID-like segments as `:id`), scheme, host, route pattern when known, response status, and normalized `error.type`. No request/response headers, no bodies, no query strings.                                                                                                                 |
| `spectro.browser.resource_timing` | **off** | Opt-in (`resourceTiming: true`): aggregate count and total duration per initiator type for the current route. No resource URLs.                                                                                                                                                                                                    |
| console capture                   | **off** | Opt-in (`consoleCapture: true`): `console.warn`/`console.error` messages as log records, redacted. Off by default because console output is where secrets leak.                                                                                                                                                                    |
| application logs / `traced()`     | —       | Whatever the application emits, redacted like everything else.                                                                                                                                                                                                                                                                     |

Browser resource attributes are allowlist-only too: `service.name`,
`service.version`, `deployment.environment.name`,
`spectro.release`, `telemetry.sdk.*`, and coarse `browser.name`,
`browser.version` (major version only), and `os.name` families.
Never the full user-agent string, and no device fingerprinting
signals (no canvas, fonts, screen geometry, hardware concurrency,
or similar).

### Never collected

- No session replay, no DOM snapshots, no screenshots, no keystrokes.
- No form values, input contents, or page text.
- No cookies, no `localStorage`/`IndexedDB` telemetry queue, no
  offline persistence. The queue is in-memory and bounded; closing
  the tab loses whatever the final flush could not send.
- No cross-site or cross-tab identifier. See `session.id` below.
- No credentials in browser configuration — the type has no fields
  for them, so there is nowhere to put a token.

## Redaction

Redaction runs before batching and export — on span attributes and
events, log attributes and bodies, metric attributes, exception
messages and stack traces, and Node console output — so downstream
never sees the original values. The relay redacts **again** on the
server, because browser input is untrusted (see
[Relay security](relay-security.md)).

Two layers:

1. **Key rules (tokenized, never substring).** A key is split into
   lowercase tokens on separators and camelCase boundaries, and
   adjacent tokens are joined, so `password`, `apiKey`, `x-api-key`,
   `api_key`, `authToken`, `authorization`, `cookie`,
   `private-key`, `clientsecret`, `otp`, and their kin are replaced
   with `[REDACTED]`, while lookalikes such as `author` and
   `authority` stay clean. Trailing digits are stripped, so
   `token1` and `apiKey2` are caught. The one exact-key exception
   is `session.id`, a random tab ID rather than a credential;
   `session.token` and `sessionToken` still redact.
2. **Value rules (any key, and free text).** Private-key (PEM/PGP)
   blocks, `Bearer`/`Basic` credentials, JWT-shaped strings,
   `key=value` secrets in free text, Luhn-valid card-like numbers,
   and **email addresses by default** (`redactEmail: true`; set it
   to `false` only if email addresses in telemetry are a deliberate,
   reviewed choice). URL query strings and fragments are stripped
   wherever URLs appear (below).

Caps bound everything else: at most 128 attributes per record,
4096 characters per string value, recursion depth 4, 64 array items
and 64 object keys per container, circular structures become
`[CIRCULAR]`. An attribute whose **key itself** carries data the
value rules would redact (an email address as a key, a
`token=...` key, a URL query) is dropped entirely — forwarding the
key while redacting the value would leak through the key. A custom
`redactor` runs after the built-ins and its output is re-checked,
so it can only remove more, never reintroduce a secret. Every
replacement increments `diagnostics().redactionsApplied`;
truncations increment `attributesTruncated`/`valuesTruncated`, so
redaction is never silent either.

Honest limits of redaction: it is pattern-based, not a proof. A
secret with an innocuous key and an unrecognizable shape (a random
string under `example.note`) will pass. An unquoted multi-word
value after `password:` in free text is redacted only up to its
first word, because prose after the colon is indistinguishable
from a passphrase. The defence in depth is: do not put secrets in
telemetry attributes in the first place, keep the key rules as the
backstop, and use a custom `redactor` for application-specific
shapes.

## URLs

Query strings and fragments never survive: they are where reset
tokens, session IDs, and search terms live. In recorded URL
attributes they are removed outright; in free text they become
`?[REDACTED]` / `#[REDACTED]`. Userinfo (`user:pass@host`) and
matrix parameters (`;jsessionid=...`) are stripped too. Paths are
kept, with opaque ID-like segments (UUIDs, pure numbers, long hex,
long mixed alphanumeric tokens) normalized to `:id` — for
cardinality and privacy. Slugs, usernames, and short IDs are
deliberately not normalized, so a path like `/users/alice` is
recorded as-is: if your routes put personal data in path segments,
that is visible in telemetry, and route patterns (SvelteKit
`http.route`, the navigation helper) are the fix where available.

## Consent

The browser `enabled` option is the consent gate: a boolean, or a
function evaluated exactly once at `init()` to read the application's
consent state at startup. Runtime changes go through
`setEnabled()`. The default is `true` — spectro cannot know your
consent model, so an application that needs consent must wire it;
the examples show the cookie-reading shape.

The state machine, exactly:

- **Consent off at init:** instrumentations are not installed, no
  session ID is created or persisted, `window.fetch` is not wrapped,
  and the injected server trace link is read and discarded, not
  retained. Pre-consent data does not exist, so there is nothing to
  leak or backfill. Helper calls (`logger`, `traced`,
  `captureException`) are counted as `consentDropped` and discarded.
- **Grant (`setEnabled(true)`):** instrumentations install then.
  Nothing from before the grant is backfilled — no initial
  navigation event, no buffered web vitals from before consent
  (cumulative CLS/INP are baselined at grant so only post-grant
  change is reported).
- **Revoke (`setEnabled(false)`):** instrumentations are removed
  (listeners detached, `fetch` and history wrappers restored or
  disabled in place if application code wrapped over them), queued
  telemetry is purged and counted in `consentDropped`, pending web
  vitals are discarded, error fingerprints are forgotten, and any
  stored user ID is cleared.
- **Force-keep never overrides consent.** Error force-keep in a
  sampled-out session (below) applies only while consent is on.
  While consent is off, errors are not captured at all.
- **Framed pages:** inside an iframe the browser instance starts
  disabled, so an embedded page does not double-collect alongside
  its host.

On the server, `enabled: false` is the equivalent master switch and
`OTEL_SDK_DISABLED=true` is stronger still (no providers at all).
Server telemetry is the operator's own process data; there is no
per-user consent concept server-side, and no global server
`setUser` — a multi-request process would leak identity across
users, so server identity is attached per-request by the
application if it wants it.

## Sampling, sessions, and error force-keep

Browser sampling is session-based: `sampling.ratio` (default `1.0`)
decides deterministically per tab session whether routine telemetry
(spans, logs, navigation, vitals, user actions) is kept. Sampled-out
records increment `logRecordsSampledOut` / `spansSampledOut`, so the
volume decision is visible in `diagnostics()`.

Errors are the exception: in a sampled-out session, browser errors
are still force-kept, because a sampled-out session that crashed is
exactly the one you need. Force-keep is bounded, not unlimited:
identical errors deduplicate by fingerprint (at most one event per
10 seconds per fingerprint, with a repeat count), and a session
caps at 20 distinct fingerprints and 100 error events; suppressions
increment `errorsDeduped` / `errorsRateCapped`. Consent beats
force-keep always, as above.

On the server, sampling is parent-based at ratio `1.0` by default,
with `sampling.forceKeep` rules for specific spans. A sampler
cannot know at span start whether a span will end in error, so
spectro does not claim "keep all errors" for spans: errors are
force-kept as log records carrying the trace ID even when the span
was sampled out. Force-keep does not override a sampled-out remote
parent — exporting the child would create an orphan span and
second-guess the upstream decision.

## `session.id` and `setUser`

`session.id` is a random UUID generated per browser tab, stored in
`sessionStorage` (memory-only when that is unavailable), and
attached to browser events, spans, and logs. It is not a cookie, is
not shared across tabs, does not survive the tab session, and is
never created while consent is off. It exists to correlate one
tab's telemetry, nothing more; it is the one key exempt from
key-based redaction, and the relay enforces its UUID shape and
drops malformed values.

`setUser({ id })` attaches `user.id` to subsequent browser
telemetry. The type has only an opaque `id` — no email, name, or
profile fields exist, so personal data cannot be attached through
this API; the application maps the opaque ID to a person itself,
server-side. `setUser(null)` clears it. While consent is off,
`setUser` is dropped, not retained: granting consent later does not
resurrect it, and the application must call `setUser` again after
grant. Revoking consent clears any previously set user.

Note the relay boundary: a client-asserted `user.id` is stripped by
the relay as an identity claim (see
[Relay security](relay-security.md)). In relay mode, the identity
that reaches the backend is the one your `relayAuth` callback
returns as `subjectId`, stamped server-side — `setUser` is for
direct-endpoint mode and for in-page correlation, not a way to
assert identity to the backend.

## Diagnostics contain no personal data

`diagnostics()` counters are monotonic numbers; they contain no
attribute values, no URLs with query strings, and no credentials,
and are safe to expose on a health endpoint. `lastExportError`,
when present, is sanitized to an error name plus HTTP status only.
