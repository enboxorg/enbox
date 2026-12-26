---
"@enbox/auth": patch
"@enbox/api": patch
---

Clean up `@enbox/auth` exports, internal helpers, and subpaths:

- Remove the redundant `@enbox/auth/auth-manager` subpath export and import `AuthManager` directly from `@enbox/auth` in `@enbox/api`.
- Delete dead code and pre-release shims (`password-provider-browser.ts`, `discoverEjectedLocalDwnPairing()`, `AuthEventEmitter.removeAllListeners()`, test-only `retryOrphanedRevocations()`, and removed `protocols`/`identitySyncProtocols`/`protocol` rejection guards). **Migration note:** untyped JavaScript callers still passing only the removed `protocols` key to `AuthManager.connect()` will now fall through to the vault flow rather than throwing a rejection error; pass `modules` instead.
- Simplify local-node RPC authentication in `discovery.ts`: mutate a supplied RPC client directly only when it supports both `setDwnEndpointBearerToken` and `clearDwnEndpointBearerToken`; otherwise wrap it in a lightweight adapter that owns the paired-endpoint credential lifecycle across endpoint switches (routing both requests and `getServerInfo` for the paired endpoint without leaking stale tokens onto the underlying client).
- Consolidate duplicated delegate retirement, Phase-1 grant rollback, session-revocation scope predicates, and FIFO promise-tail mutex logic, and reuse `@enbox/common` utilities (`sleep`, `concatenateUrl`, `MAX_TIMER_DELAY_MS`, `isPlainObject`, `normalizeHttpEndpoint`, `isHttpUrl`).
- Prune 20 internal and duplicate exports from `@enbox/auth` and `@enbox/auth/browser` while keeping `normalizeModuleRequests`, `processConnectedGrants`, and the `ConnectAuthentication*` companion types exported.
