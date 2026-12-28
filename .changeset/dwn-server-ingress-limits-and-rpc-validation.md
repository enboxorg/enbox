---
"@enbox/dwn-clients": patch
"@enbox/dwn-server": patch
---

fix(dwn-server,dwn-clients): enforce `maxRecordDataSize` and declared-size stream capping on HTTP uploads, reject HTTP `rpc.subscribe.*` and `rpc.ack` unconditionally with `-32600`, and return structured `400` / JSON-RPC errors for malformed envelopes, params, and registration JSON
