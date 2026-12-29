---
"@enbox/auth": patch
---

fix(auth): defer local vault initialization past wallet approval on delegated connects and omit the owner-vault default-password security warning for delegated sessions (while preserving the warning for owner/local vaults, explicit empty passwords, and provider failures)
