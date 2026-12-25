---
"@enbox/dwn-sdk-js": patch
"@enbox/agent": patch
---

refactor(dwn-sdk-js): fold `records-write-signing.ts` and `records-write-query.ts` into `RecordsWrite` and extend `AbstractMessage`. Require `signer` on `RecordsWriteOptions`, `CreateFromOptions`, and `Permission{Grant,Request,Revocation}CreateOptions` (throwing `DwnErrorCode.RecordsWriteCreateMissingSigner` if `signer` is omitted at runtime), remove `InternalRecordsWriteMessage`, unsigned `RecordsWrite.create()`, `recordsWrite.sign()`, and the 3 unreachable unsigned-instance `DwnErrorCode` entries (`RecordsWriteMissingSigner`, `RecordsWriteSignAsOwnerUnknownAuthor`, `RecordsWriteSignAsOwnerDelegateUnknownAuthor`), and update `@enbox/agent` `DwnMessageParams[DwnInterface.RecordsWrite]` to `Omit<RecordsWriteOptions, 'signer'>`.
