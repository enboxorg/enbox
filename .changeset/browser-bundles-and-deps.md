---
"@enbox/dwn-sdk-js": patch
"@enbox/agent": patch
"@enbox/auth": patch
---

Trim browser bundle size and runtime dependencies across `@enbox/dwn-sdk-js`, `@enbox/agent`, and `@enbox/auth`:

- `@enbox/dwn-sdk-js`: decouple `MessageStoreLevel` and `Replication` from `core/message.ts`, `PermissionsModule`, and `EncryptionModule` so `@enbox/dwn-sdk-js/stores/level` no longer pulls precompiled JSON Schema validators into downstream bundles.
- `@enbox/agent`: externalize `@enbox/connect` in `dist/browser.mjs` (preserving single class identity across bundles), switch `Ed25519HdKey` SLIP-0010 derivation to WebCrypto HMAC-SHA512 and `@enbox/crypto` `Ed25519`, and remove `@noble/curves` and `@noble/hashes` runtime dependencies.
- `@enbox/auth`: externalize `@enbox/connect` in `dist/browser.mjs`, move `LevelStorage` from `@enbox/auth/browser` to the Node root `@enbox/auth` entrypoint (with browser-conditioned `types` pointing to `./dist/types/browser.d.ts`, eliminating `level` and `buffer` polyfills from the browser bundle), document and apply browser `createDefaultStorage()` using `BrowserStorage` (`localStorage`) with an ephemeral `MemoryStorage` fallback when `localStorage` is unavailable (e.g., worker contexts; pass a custom `StorageAdapter` if durable worker-side persistence is required), and move `@enbox/crypto` from `dependencies` to `devDependencies`.
