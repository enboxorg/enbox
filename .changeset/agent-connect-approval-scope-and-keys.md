---
"@enbox/agent": patch
---

fix(agent): validate Connect grant scopes upfront before delegate or DWN mutations, pass key-injected installed module definitions from `prepareModule` into `createGrantKeyRecordsForGrants`, and deliver role-path grant keys for write-only `$role` requests.
