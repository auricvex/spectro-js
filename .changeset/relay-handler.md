---
'@auricvex/spectro': minor
---

Implement the standalone relay handler: same-origin OTLP/JSON
validation, staged rate limits, canonicalization with identity
stripping and server-side re-redaction, and upstream forwarding
with server-side credentials. Fail-closed without auth or explicit
anonymous opt-in; a missing upstream endpoint throws at handler
creation. Add the `logRecordsSampledOut` diagnostics counter so
sampled-out browser logs/events never inflate `exportDropped`.
