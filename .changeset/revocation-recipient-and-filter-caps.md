---
"@enbox/dwn-sdk-js": patch
"@enbox/agent": patch
---

feat(dwn-sdk-js,agent): set and enforce revocation `recipient` matching the parent grant's grantee (`grant.grantee`), and cap `records-filter` array fields (`parentId`, `author`, `recipient`) at 100 items. Note: permission revocations now require `recipient: grant.grantee`; legacy recipientless revocations are rejected as invalid.
