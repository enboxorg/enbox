---
"@enbox/dwn-sdk-js": minor
"@enbox/dwn-sql-store": minor
---

Add version-owned `ownerId` references and staged uploads (`staged: true` with `commit`/`abort` plus `associate()`) across `DataStore`, `DataStoreLevel`, `DataStoreSql`, `DataStoreS3`, `RecordsWriteHandler`, `StorageController`, and `PermissionsModule` (plus SQL migration `002-data-refs-owner`). Prevents delayed displaced-data deletes during A → B → A updates or failed-upload rollbacks from deleting an active record's stored bytes.
