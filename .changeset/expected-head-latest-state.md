---
"@enbox/dwn-sdk-js": patch
"@enbox/dwn-sql-store": patch
---

Enforce optimistic expected-record-state concurrency checks in `MessageStore.commitLatestState()` and retry/re-evaluate conflicting transitions in `RecordsWriteHandler` and `StorageController.performRecordsDelete()` so concurrent updates or deletes can never leave multiple `isLatestBaseState = true` rows for the same record.
