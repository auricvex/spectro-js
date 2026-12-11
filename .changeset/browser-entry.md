---
'@auricvex/spectro': minor
---

Implement the browser entry: navigation, Core Web Vitals, errors,
minimal user actions, fetch spans with traceparent propagation,
session sampling with error force-keep, the consent state machine,
and spectro-owned OTLP/JSON transport with a 56 KiB combined
final-flush budget. Relay-mode sends carry `x-spectro-client: 1`
(fetch/keepalive) and `?spectro-beacon=1` (sendBeacon).
