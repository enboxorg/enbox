---
"@enbox/dwn-sql-store": patch
---

fix(dwn-sql-store): use immutable S3 object keys with durable delete outbox and per-file SQLite write serialization

- Add forward-only migration `003-s3-object-keys` (`dataRefs.objectKey` + `dataPendingDeletes` outbox) so `DataStoreS3` stores uploads directly under `${dataCid}/${uuid}` without `CopyObject` or locks across S3 I/O, commits SQL deletes before best-effort S3 deletion, and exposes lock-free `retryPendingDeletes()` (treating only explicit `NoSuchKey` as already deleted on `DeleteObject`).
- Serialize in-process SQLite writes per database file inside `SqliteDialect.createDriver()`, catch only MySQL `ER_DUP_ENTRY` instead of `INSERT IGNORE`, and scope MySQL (`DATABASE()`) and PostgreSQL (`pg_table_is_visible`) `hasTable()` to active/visible schemas.
- **Fresh S3 installation note:** SQL-only `DataStoreSql` deployments upgrade automatically via `003-s3-object-keys` (leaving `dataRefs.objectKey` as `NULL`). `DataStoreS3` requires a fresh S3 database and bucket and fails fast on `open()` if any `dataRefs` row has `objectKey IS NULL`.
