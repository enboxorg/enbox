---
"@enbox/dwn-sdk-js": patch
"@enbox/dwn-sql-store": patch
"@enbox/dwn-server": patch
---

refactor(dwn-sdk-js,dwn-sql-store,dwn-server): coordinate staged data publication and displaced cleanup inside MessageStore commit boundaries, share co-located SQL dialects in dwn-server, and remove version-owned dataRefs
