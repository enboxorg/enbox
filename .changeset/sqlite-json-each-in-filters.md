---
"@enbox/dwn-sql-store": patch
---

perf(dwn-sql-store): use SQLite `json_each(?)` for string `IN` filters to stay under SQLite bound-parameter limits
