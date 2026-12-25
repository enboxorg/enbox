---
"@enbox/dwn-sdk-js": patch
---

Eliminate redundant hot-path store queries, module-graph resolutions, definition clones, and message parses across record counts, visibility filters, encryption control records, permission requests, validation-state lookups, and compound-index counts, and ensure non-owner `PublishedAscending`/`PublishedDescending` visibility filters return only published records.
