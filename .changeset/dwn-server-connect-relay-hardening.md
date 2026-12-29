---
"@enbox/dwn-server": patch
---

fix(dwn-server): make Connect relay single-use reads atomic via `SqlTtlCache.getAndDelete`, make `POST /connect/callback` idempotent/conflict-safe (`201`/`409`), and enforce payload validation, 256 KiB body limits, and `Cache-Control: no-store` on Connect relay routes.
