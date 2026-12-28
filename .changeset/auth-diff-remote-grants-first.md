---
"@enbox/auth": patch
---

perf(auth): diff remote grants against local grants before checking revocations in `syncRemoteDelegateGrants()` so steady-state polls issue zero revocation queries
