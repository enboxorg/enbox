---
"@enbox/dwn-sql-store": patch
---

perf(dwn-sql-store): use SQLite `json_each(?)` for `IN` filters with more than 4 values to stay under SQLite bound-parameter limits
