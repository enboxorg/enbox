# SQL schema migrations

Reference for SQL schema changes in the Enbox monorepo. Read this when:

- You're adding, modifying, or reviewing files in `packages/dwn-sql-store/src/migrations/` or `packages/dwn-server/src/migrations/`.
- You're touching `packages/dwn-server/src/storage.ts` or any store `open()` / `initialize()` method.
- You're debugging a startup error like "table does not exist" or "migration lock not released".
- You need to understand the dialect-sharing rules (shared in-memory SQLite, Postgres pool caching).

All SQL schema changes use **Kysely's native `Migrator`**. DDL is never inline in store code — stores do a health check (`SELECT 1 FROM <table> LIMIT 0`) on `open()` and throw if the schema is missing.

## Two migration domains

The monorepo has two independent migration sets that may target the **same** database:

| Domain | Package | Tables | Tracking table | Runner |
|---|---|---|---|---|
| **DWN stores** | `@enbox/dwn-sql-store` | `messageStoreMessages`, `messageStoreRecordsTags`, `dataRefs`, `dataBlocks`, `dataPendingDeletes`, `resumableTasks`, `replicationCounters`, `replicationFingerprints`, `replicationMeta` | `kysely_migration` (default) | `runDwnStoreMigrations(db, dialect)` |
| **Server stores** | `@enbox/dwn-server` | `registeredTenants`, `tenantQuotas`, `adminAuditLog`, `adminWebhooks`, `adminPasskeys`, `cacheEntries` | `dwn_server_migration` (custom) | `runServerMigrations(db, dialect)` |

Server migrations use custom table names (`dwn_server_migration`, `dwn_server_migration_lock`) to avoid collisions when both domains share a database.

## Key files

| File | Purpose |
|---|---|
| `packages/dwn-sql-store/src/migration-provider.ts` | `DwnMigrationProvider` — Kysely `MigrationProvider` with closure pattern |
| `packages/dwn-sql-store/src/migration-runner.ts` | `runDwnStoreMigrations()` — convenience entry point |
| `packages/dwn-sql-store/src/migrations/index.ts` | `allDwnMigrations` — ordered `[name, factory]` tuple array |
| `packages/dwn-sql-store/src/migrations/*.ts` | Individual DWN migration files |
| `packages/dwn-server/src/server-migration-runner.ts` | `runServerMigrations()` — server migration entry point |
| `packages/dwn-server/src/migrations/index.ts` | `allServerMigrations` — ordered `[name, factory]` tuple array |
| `packages/dwn-server/src/migrations/*.ts` | Individual server migration files |
| `packages/dwn-server/src/storage.ts` | `runServerMigrationsIfNeeded()`, `runSqlMigrationsIfNeeded()`, `getDialectFromUrl()` |

## DWN store migrations (closure/factory pattern)

DWN migrations need dialect-specific DDL (e.g., `dialect.hasTable()`, blob column types). Each migration exports a `DwnMigrationFactory` — a function that receives the `Dialect` and returns a Kysely `Migration`:

```typescript
import type { DwnMigrationFactory } from '../migration-provider.js';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';

export const migration002MyChange: DwnMigrationFactory = (dialect): Migration => ({
  async up(db: Kysely<any>): Promise<void> {
    // Use `dialect` for dialect-specific DDL if needed
    await db.schema
      .alterTable('messageStoreMessages')
      .addColumn('newColumn', 'text')
      .execute();
  },
});
```

Register in `packages/dwn-sql-store/src/migrations/index.ts`:

```typescript
export const allDwnMigrations = [
  // ... existing migrations ...
  ['002-my-change', migration002MyChange],
] as const;
```

## Server migrations (factory pattern)

Server migrations also use the factory/closure pattern (receiving the `Dialect`) because tables like `adminAuditLog` need `dialect.addAutoIncrementingColumn()` for cross-database auto-increment support:

```typescript
import type { DwnMigrationFactory } from '@enbox/dwn-sql-store';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';

export const migration002MyServerChange: DwnMigrationFactory = (dialect): Migration => ({
  async up(db: Kysely<any>): Promise<void> {
    let table = db.schema
      .createTable('newTable')
      .ifNotExists()
      .addColumn('name', 'text', (col) => col.notNull());

    // Use dialect helper for portable auto-incrementing primary key
    table = dialect.addAutoIncrementingColumn(table, 'id', (col) => col.primaryKey());
    await table.execute();
  },
});
```

Register in `packages/dwn-server/src/migrations/index.ts`:

```typescript
export const allServerMigrations: ReadonlyArray<readonly [name: string, factory: DwnMigrationFactory]> = [
  ['001-initial-server-schema', migration001InitialServerSchema],
  ['002-my-server-change', migration002MyServerChange],
];
```

## Migration conventions

1. **Naming**: migration modules use `NNN-kebab-case-description.ts` (e.g., `001-initial-schema.ts`). This convention is scoped to migration files only; do not use numbered prefixes for ordinary source files.
2. **Stable names**: the filename stem is also the Kysely migration key stored in the migration tracking table. Never rename, renumber, reorder, or remove a released migration. Add the next sequential migration instead. (The pre-release DWN store migrations were reset to a single `001-initial-schema` baseline; databases created before that reset must be recreated rather than migrated.)
3. **Forward-only**: Migrations have `up()` only — no `down()`. Rollback is done by deploying a new forward migration.
4. **Idempotent DDL**: Use `ifNotExists()` for `createTable` and `createIndex`. Wrap `alterTable` in try/catch when the column might already exist.
5. **No data migrations**: Migration files are for DDL only. Data migrations belong in application code.
6. **No inline DDL in stores**: Store `open()` / `initialize()` methods must NOT create or alter tables. They perform a `SELECT 1 FROM <table> LIMIT 0` health check and throw if the table is missing.
7. **S3 object-key schema (`003-s3-object-keys`)**: Adds nullable `dataRefs.objectKey` + `index_dataRefs_objectKey` and creates `dataPendingDeletes(objectKey, createdAt)`. Existing SQL-only `DataStoreSql` deployments upgrade automatically via `003-s3-object-keys` (leaving `objectKey` as `NULL`). `DataStoreS3` uses immutable `${dataCid}/${uuid}` keys and requires a fresh S3 database and bucket (`open()` fails fast if any `dataRefs` row has `objectKey IS NULL`); see [`packages/dwn-sql-store/README.md`](../packages/dwn-sql-store/README.md#s3-data-store) for `retryPendingDeletes()` scheduling and abandoned-upload reclamation guidance.
8. **Run before stores**: Migrations must run before any store `open()` call. In `dwn-server`, `runServerMigrationsIfNeeded()` is called first in `DwnServer.#setupServer()`, before `RegistrationManager.create()` or any admin store creation.

## Startup order (`DwnServer`)

```
1. runServerMigrationsIfNeeded(config)  → returns serverDialect
2. RegistrationManager.create()         → health-checks registeredTenants
3. getDwnConfig(config)                 → runs DWN migrations, then opens stores
4. HttpApi.create(config, dwn, ...)     → creates ConnectServer with TTL cache
5. AdminApi / audit-log / webhooks      → all use serverDialect
```

## Dialect sharing

- **`getDialectFromUrl(url)`** — Public. Returns a `Dialect` for the given connection URL. Caches in-memory SQLite (`sqlite://`) in a process-level singleton with a non-closeable wrapper (so no individual consumer can destroy the shared database). File-based SQLite is NOT cached.
- **`getOrCreateDialect(url, config)`** — Private. For DWN stores. Delegates to `getDialectFromUrl` for non-Postgres; maintains a separate `postgresDialectCache` for Postgres with configurable pool sizing.
- **Shared in-memory SQLite**: The cached `sqlite://` dialect wraps `close()` as a no-op, so `DwnServer.stop()` → `Dwn.close()` → store `.close()` cannot destroy the shared database.

## Testing with migrations

**DWN store tests** (`dwn-sql-store`):
```typescript
const dialect = new SqliteDialect({ database: async () => createBunSqliteDatabase(':memory:') });
const db = new Kysely<any>({ dialect });
await runDwnStoreMigrations(db, dialect);
const store = new MessageStoreSql(dialect);
await store.open();
```

**Server store tests** (`dwn-server`):
```typescript
import { createMigratedInMemoryDialect, createMigratedFileDialect } from './utils.js';

// In-memory (fast, no cleanup):
const dialect = await createMigratedInMemoryDialect();

// File-based (isolated per test file):
const dialect = await createMigratedFileDialect(tmpDir, 'test.db');
```
