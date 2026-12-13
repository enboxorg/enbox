---
"@enbox/dwn-server": patch
---

feat(dwn-server): export `createServerDatabase` and server migrations, accept shared `serverDatabase`, `skipServerMigrations`, `eventBus`, and `registerProcessHandlers`, and await `eventBus.flush()` before HTTP responses
