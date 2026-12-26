---
"@enbox/api": patch
---

refactor(api): break runtime ESM cycle, deduplicate internals, and prune internal exports

- Remove unused `@enbox/api/browser` subpath export (redundant with root `browser` condition).
- Remove dead `DwnApi.connectedDid` setter and unused `DidApi` `connectedDid` constructor option.
- Prune 14 internal and unused root exports (`StoredRecordData`, `StoredRecordDataSource`, `RecordDataAccess`, `RecordOptions`, `RuleSetPaths`, `ExactModuleCodecs`, `ExactModuleDependencies`, `ModulePathTypeNames`, `ModuleRecordCodecs`, `ModuleDependencies`, `ModuleDependency`, `AudienceDecryptError`, `AudienceDecryptFailureCause`, `ModuleMetadata`).
- Break the runtime ESM import cycle between `public-audience-view.ts` and `public-audience-initial-subscription.ts` and deduplicate delegated grant resolution, record serialization, key-agreement traversal, and error normalization.
