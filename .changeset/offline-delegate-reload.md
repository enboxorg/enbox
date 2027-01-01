---
"@enbox/api": patch
---

Allow delegated sessions to fall back to already-installed, verified local module configurations when the owner's remote DWN is unreachable due to network/offline unavailability, fixing offline reloads of connected apps without masking auth, revocation, or remote response verification errors.
