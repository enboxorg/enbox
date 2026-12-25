---
"@enbox/common": patch
"@enbox/dwn-sdk-js": patch
---

refactor: delegate signing primitives, HKDF, canonical JSON, and hex helpers in `@enbox/dwn-sdk-js` to `@enbox/crypto` and `@enbox/common`, removing the direct `@noble/curves` dependency, orphaned `MemoryCache`, `HdKey.deriveKeyUsingHkdf`, and duplicate `Secp256k1`/`Secp256r1` root exports; hoist `Convert.toHex()` lookup table to module scope in `@enbox/common`
