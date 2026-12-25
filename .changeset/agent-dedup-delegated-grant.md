---
"@enbox/agent": patch
---

refactor(agent): remove redundant embedded authorDelegatedGrant envelope, initial-write, and data-integrity checks in `verifyEmbeddedAuthorDelegatedGrant` now guaranteed by `@enbox/dwn-sdk-js` `RecordsWrite.parse()` and `authenticate()`.
