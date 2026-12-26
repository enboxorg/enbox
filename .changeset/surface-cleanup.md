---
"@enbox/connect": patch
"@enbox/browser": patch
"@enbox/cli": patch
"@enbox/module-codegen": patch
---

Share wallet well-known discovery and clean up public exports and dependencies across `@enbox/connect`, `@enbox/browser`, `@enbox/cli`, and `@enbox/module-codegen`:

- `@enbox/connect`: add `WALLET_WELL_KNOWN_PATH`, `WalletWellKnownDocument`, `FetchWalletWellKnownOptions`, and `fetchWalletWellKnown` with `http:`/`https:` URL scheme validation on `connectServerUrl`, re-exported by `@enbox/browser` (with `WALLET_WELL_KNOWN_PATH` also re-exported by `@enbox/cli`).
- `@enbox/browser`: replace the wildcard `web-features` re-export with explicit public exports (`activatePolyfills`, `clearDrlCache`, `deactivatePolyfills` and their public types) so internal DRL helpers are no longer exposed, and deduplicate HTTP URL, plain-object, and timer-limit helpers via `@enbox/common`.
- `@enbox/cli`: remove unused `@enbox/agent` runtime dependency and infer `ConnectHandler.requestAccess` parameters instead of importing `@enbox/dids` directly.
- `@enbox/module-codegen`: reuse `isPlainObject` from `@enbox/common`.
