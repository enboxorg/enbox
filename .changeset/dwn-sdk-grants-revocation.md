---
"@enbox/dwn-sdk-js": patch
---

fix(dwn-sdk-js): bind embedded delegated grants to signed descriptors and isolate permission grant and revocation lookups to PermissionsModule. `PermissionGrant.parse()` now strictly enforces `PermissionsModule` envelope invariants (including rejecting 2-hop nested `authorDelegatedGrant`s and non-`application/json` formats).
