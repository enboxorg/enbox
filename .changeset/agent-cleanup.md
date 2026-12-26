---
"@enbox/agent": patch
---

refactor(agent): remove dead code, deduplicate internal helpers, and prune internal root exports

- Removed unused helpers, methods, and types: `getPaginationCursor`, `getRecordMessageCid`, `isPortableIdentity`, `LocalDwnDiscovery.clearCache()`, `AgentStartParams`, `DwnDidService`, dead `'SHA-256'` registry entry in `LocalKeyManager`, `dataStreamFromBytes()`, and 11 unused `@enbox/dwn-sdk-js` type/value aliases (`DwnConstant`, `DwnContentEncryptionAlgorithm`, `DwnKeyAgreementAlgorithm`, `DwnKeyDerivationScheme`, `DwnMessageSubscription`, `DwnModuleMetadata`, `DwnModulePermissionScope`, `DwnPermissionGrantData`, `DwnPermissionRequestData`, `DwnSubscriptionListener`, `DwnSubscriptionMessage`).
- Pruned internal plumbing, type guards, ceremony helpers, and duplicate re-exports from `@enbox/agent` root exports (91 internal symbols removed; `createPermissionGrants` moved to `@enbox/agent/test`; downstream-used `DwnDateSort`, `areReplicationLinksCurrent`, `createGrantKeyRecordsForGrants`, `ensureDelegateX25519PrivateKey`, `AgentIdentityApi.getRetainedDwnEndpointStatus()`, and `AgentIdentityApi.connectedIdentity()` retained).
- Deduplicated internal crypto algorithm dispatch, sync dependency-closure fetching, LevelDB JSON store helpers, DWN read-through/encryption helpers, canonical JSON hashing, and common URL/object/error utilities.
