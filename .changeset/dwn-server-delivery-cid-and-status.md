---
"@enbox/dwn-server": patch
---

fix(dwn-server): deduplicate `DeliveryService` by message CID, inspect HTTP 2xx JSON-RPC reply status, and sort `full` endpoints first for direct delivery
