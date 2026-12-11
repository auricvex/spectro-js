# Browser guide

One browser `init()` collects navigation, Core Web Vitals, errors,
minimal user actions, fetch spans with `traceparent` propagation,
and logs, sending OTLP/JSON to the same-origin relay by default.
What is collected and what never is: [Privacy and
defaults](../privacy.md). Every option:
[configuration reference](../configuration.md#browser-entry-auricvexspectrobrowser).

## Setup (relay mode, recommended)

The browser posts to `{relayPath}/v1/traces` and
`{relayPath}/v1/logs` on its own origin; a server-side relay (the
SvelteKit `handle`, or the standalone handler from
`@auricvex/spectro/relay`) validates, re-redacts, stamps identity,
and forwards upstream with credentials the browser never sees.
See [Relay security](../relay-security.md) for why this is the
default shape.

```ts
// Example service — browser entry point
import { init, logger, setEnabled, setUser } from '@auricvex/spectro/browser';

init({
  serviceName: 'example-service',
  // relayPath defaults to '/__spectro'; telemetry posts to
  // /__spectro/v1/traces and /__spectro/v1/logs on this origin.
  // Consent gate: nothing is collected before grant.
  enabled: () => document.cookie.includes('consent=granted'),
});

setUser({ id: 'example-user' }); // opaque ID only; no email/name fields exist
logger.info('checkout started');
// When the user changes their mind:
setEnabled(false); // removes instrumentations, purges queues, clears the user
```

The browser configuration type has no credential fields, by
construction — there is nowhere to put a token, so a browser
config object is safe to commit and safe to bundle.

Consent: `enabled` as a function is evaluated exactly once at
`init()`; runtime changes go through `setEnabled()`. While consent
is off, instrumentations are not installed, no session ID exists,
and nothing is collected or backfilled on grant. Revoking removes
instrumentations, purges queues, and clears the stored user. If
your application does not need consent, omit `enabled` — the
default is on — but make that a deliberate, reviewed choice.

## Sampling and errors

Sampling is session-based at ratio `1.0` by default. For
high-traffic public sites, turn it down:

```ts
import { init } from '@auricvex/spectro/browser';

init({
  serviceName: 'example-service',
  sampling: { ratio: 0.1 },
});
```

Errors are force-kept in sampled-out sessions under a rate cap
(deduplicated by fingerprint; per-session caps on distinct
fingerprints and total error events), but consent beats force-keep
always. Sampled-out logs and events increment
`logRecordsSampledOut` in `diagnostics()`; `exportDropped` counts
only export failures, so the two are never confused.

## Fetch spans and trace propagation

With `fetchSpans` on (the default), spectro wraps `window.fetch` —
the single sanctioned platform patch — creating one client span
per call and injecting `traceparent` to same-origin targets, so
server spans become true children. Cross-origin targets receive
`traceparent` only when allowlisted:

```ts
import { init } from '@auricvex/spectro/browser';

init({
  serviceName: 'example-service',
  propagateTraceHeaderCorsUrls: ['https://api.example.com', /^https:\/\/[^/]+\.example\.com\//],
});
```

The wrapper preserves fetch semantics: rejection identity,
`Request` objects, abort signals, streaming bodies, and
credentials modes. It is removed on disable/shutdown (or disabled
in place if application code wrapped over it). XHR is not
instrumented in v1.

Label user actions explicitly where the tag/role is not enough —
the label is the only free-form value a user-action event can
carry, capped at 128 characters, and it is greppable in your
codebase:

```text
<button data-spectro-action="checkout-submit">Pay</button>
```

## Direct-endpoint mode

For non-SvelteKit hosting without a relay, the browser can post
directly to an OTLP endpoint — a same-origin proxy that injects
credentials server-side, or a collector with its own ingress
controls:

```ts
import { init } from '@auricvex/spectro/browser';

init({ serviceName: 'example-service', endpoint: 'https://example.com/otel' });
```

`endpoint` and `relayPath` are mutually exclusive, and a direct
endpoint must be HTTPS (HTTP only on localhost). There are no
credential fields in this mode either: a long-lived token placed
in browser code by hand is public credential disclosure. Generic
token/DPoP providers are deliberately deferred; if the endpoint
needs client credentials, put a proxy in front of it or use the
relay.

## Delivery behaviour

Telemetry is batched in a bounded in-memory queue. On page hide,
a final flush uses `sendBeacon` within a combined 56 KiB budget —
errors admitted before user actions, final web-vitals values
included. Delivery is at-least-once: backends must tolerate
duplicate batches. There is no offline persistence
(localStorage/IndexedDB queue) by design; a tab that closes before
flush, or a beacon the browser drops, loses that telemetry, and
`beaconFailures`/`exportDropped` in `diagnostics()` say so when
spectro can observe it.

## Limits

- No session replay, no source-map upload/symbolication, no
  offline persistence, no long-task instrumentation, no XHR
  instrumentation, no browser metrics signal (vitals travel as
  log-record events).
- Back/forward-cache (`pageshow.persisted`) restore is **not
  proven** in headless browsers: the e2e suite proves the
  back-forward navigation event is emitted, but headless browsers
  may not restore from bfcache, so spectro does not claim bfcache
  coverage.
- Supported browsers are current Chromium, Firefox, and
  Safari/WebKit as exercised by the Playwright e2e suite. Older
  browsers are best-effort, no polyfills ship, and missing APIs
  (for example `sendBeacon`) degrade to the fetch/keepalive path.
- Inside an iframe the browser instance starts disabled, so an
  embedded page does not double-collect alongside its host.
