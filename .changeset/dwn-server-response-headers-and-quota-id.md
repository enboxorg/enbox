---
"@enbox/dwn-server": patch
---

fix(dwn-server): echo incoming JSON-RPC request `id` on quota error responses, reject `id: null` requests as `InvalidRequest`, and ASCII-escape non-ASCII characters in `dwn-response` HTTP headers
