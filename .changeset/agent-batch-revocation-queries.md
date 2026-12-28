---
"@enbox/agent": patch
---

perf(agent): add `PermissionsApi.fetchRevokedGrantIds()` to batch revocation lookups via `RecordsQuery` (`parentId: string[]`) instead of N `RecordsRead` calls, and cancel unconsumed `RecordsRead` streams in `isGrantRevoked()`. Note: non-owner (`author !== target`) batch revocation queries require revocations carrying `recipient: grant.grantee`; legacy recipientless revocations are not returned to non-owner queries (use `isGrantRevoked()` for third-party lookups).
