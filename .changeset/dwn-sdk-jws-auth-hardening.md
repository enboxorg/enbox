---
"@enbox/dwn-sdk-js": patch
---

fix(dwn-sdk-js): enforce strict JWS alg-crv binding, exact kid matching, per-call DID resolution, and required auth/JWS schema fields

`Jws.verifySignature` now validates the JWS protected header (`kid` and strict `alg`↔`crv` matching). Removing the process-wide `GeneralJwsVerifier` cache ensures every verification honors the supplied `didResolver` and relies on the resolver's own caching.
