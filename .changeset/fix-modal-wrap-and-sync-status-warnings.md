---
"@enbox/agent": patch
"@enbox/auth": patch
"@enbox/browser": patch
---

- `@enbox/browser`: Allow connect modal wallet tile names to wrap cleanly across up to two lines and size `.wallet-row` to its visible tiles so `"Enbox Dev"` does not truncate on 375px viewports.
- `@enbox/agent`: Persist durable link recovery errors on `401` unregistered-tenant and live-subscription open failures so sync health and remote status report `'degraded'` with the error detail instead of `'healthy'`.
- `@enbox/auth`: Emit a clear `console.warn` from `AuthManager.create()` when remote `dwnEndpoints` are configured for direct owner sync without `identitySyncModules`.
