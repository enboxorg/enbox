---
"@enbox/dwn-clients": patch
"@enbox/dwn-server": patch
---

Speed up proof-of-work solving in `DwnRegistrar.findQualifiedResponseNonce` using synchronous `@noble/hashes` SHA-256 with a reused buffer, random-seeded 64-hex-character counter, and time-based event-loop yielding; lower `@enbox/dwn-server`'s initial default PoW difficulty from 24 bits to 20 bits (`00000FFF…`) and expose `DWN_REGISTRATION_PROOF_OF_WORK_INITIAL_MAX_HASH` in `docker-compose.yaml` with empty-string coercion.
