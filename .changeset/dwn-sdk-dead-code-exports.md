---
"@enbox/dwn-sdk-js": patch
---

Remove dead/unreachable code, move test-only helpers out of `src/`, and prune duplicate and internal-only exports from `@enbox/dwn-sdk-js` and `@enbox/dwn-sdk-js/stores/level`.

Removed public methods, options, and exports (with migrations where applicable):
- `EventSubscription` — use `MessageSubscription` (unified across `EventLog.subscribe()` and subscription replies).
- `PermissionsModule.parseRequest()` — use `PermissionRequest.parse()`.
- `Encryption.encryptStream()` — use `Encryption.encrypt()`.
- `Dwn.coreModules`, `DwnConfig.instrumentValidationStateReader`, `CoreModuleRegistry`, `CoreModule`, `CoreModuleStores`, `AllowAllTenantGate`, `StoreValidationStateReader`, `ValidationStateReader`, `RecordingValidationStateReader`, `RecordedValidationRead`.
- `Message.getOldestMessage()`, dead `SubscriptionReply` and redundant `QueryResultEntry` (use `GenericMessage`), unused `DwnErrorCode` entries (`AuthorizationNotGrantedToAuthor`, `MessagesGrantAuthorizationMismatchedModule`, `MessageGetInvalidCid`, `ModulesConfigureInvalidUsesAlias`), unsupported `ModuleTagSchema.pattern`, and internal-only constants/types (`validateModuleUpgrade`, `GeneralJwsVerifierPublicKeyFailure`, `MessageInterface`, `ModuleScope`, `ReplicationApplyResultContext`, `SupportedCurve`, internal encryption/permission constants, and internal grant-key scope helper types).
- Internal LevelDB plumbing exports from `@enbox/dwn-sdk-js/stores/level` (`BlockstoreLevel*`, `IndexLevel*`, `CompoundIndexDefinition`, `IndexedItem`, `LevelWrapper*`, `createLevelDatabase*`); public store classes (`DataStoreLevel`, `MessageStoreLevel`, `ResumableTaskStoreLevel`) and their config types remain exported.
