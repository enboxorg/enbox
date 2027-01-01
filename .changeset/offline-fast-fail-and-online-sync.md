---
"@enbox/dwn-clients": patch
"@enbox/agent": patch
---

Fail fast on HTTP DWN RPC network retries when the browser reports offline (`navigator.onLine === false`), and wake orphaned live-sync targets immediately on the browser `online` event after an offline boot.
