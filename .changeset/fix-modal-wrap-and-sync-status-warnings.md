---
"@enbox/agent": patch
"@enbox/auth": patch
"@enbox/browser": patch
---

- `@enbox/browser`: Allow connect modal wallet tile names to wrap cleanly across up to two lines and size `.wallet-row` to its visible tiles so `"Enbox Dev"` does not truncate on 375px viewports.
- `@enbox/agent`: Report unestablished or `401` unregistered remotes as `'degraded'` with their failure detail instead of falling through to `'healthy'` with `connectivity: 'unknown'`.
- `@enbox/auth`: Emit a clear `console.warn` from `AuthManager.create()` when remote `dwnEndpoints` are configured for direct owner sync without `identitySyncModules`.
