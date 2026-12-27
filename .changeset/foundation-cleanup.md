---
"@enbox/common": patch
"@enbox/crypto": patch
"@enbox/dids": patch
"@enbox/connect": patch
"@enbox/agent": patch
---

Clean up foundation browser bundles, break remaining runtime ESM cycles, deduplicate helpers, and tighten root exports:

- **`@enbox/common`**: removed unused `isDefined` and `FixedLengthArray` exports and the unexported `build:browser` script (`dist/browser.mjs`).
- **`@enbox/crypto`**: removed `canonicalize` (use `canonicalJsonStringify` from `@enbox/common`), `isCipher`, and the `P256` alias (use `Secp256r1`); stopped exporting internal helpers `_resetWebCryptoAesKwDetection`, `isValidJweHeader`, `generateCek`, and `JweKeyManagement` from the package root; removed the unexported `build:browser` script (`dist/browser.mjs` / `dist/utils.js`); broke the `x25519` <-> `utils` ESM cycle.
- **`@enbox/dids`**: removed `build:browser`, `exports["."].browser` (`dist/browser.mjs`), and the unused `./utils` subpath (use the standard ESM entrypoint and root `utils` export); stopped re-exporting `DidKeyUtils` and 23 internal `did:dht` DNS/PKARR/BEP44 helpers from the root entrypoint while keeping `identityKeyToIdentifier` and public `did:dht` types exported.
- **`@enbox/connect`**: removed 5 internal root exports (`signJwt`, `verifyJwt`, `VerifyJwtResult`, `resolveDelegatePortableDid`, `CONNECT_RESPONSE_TTL_SECONDS`), broke the `envelope` <-> `owner-authentication` ESM cycle via `uri.ts`, and replaced local plain-object guards with `isPlainObject` from `@enbox/common`.
- **`@enbox/agent`**: updated `AgentDidApi.update()` to use `canonicalJsonStringify` from `@enbox/common`.
