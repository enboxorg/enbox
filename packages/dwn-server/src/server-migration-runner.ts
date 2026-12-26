import type { Kysely } from 'kysely';
import type { MigrationResultSet } from 'kysely/migration';
import type { Dialect, DwnMigrationFactory } from '@enbox/dwn-sql-store';

import { allServerMigrations } from './migrations/index.js';
import { DwnMigrationProvider } from '@enbox/dwn-sql-store';
import { Migrator } from 'kysely/migration';

/**
 * Runs all pending DWN server migrations against the given database.
 *
 * Uses Kysely's native {@link Migrator} with a separate migration table
 * (`dwn_server_migration`) to avoid collisions with the DWN store
 * migrations that use the default `kysely_migration` table.
 *
 * Call this once during server startup, before creating admin stores,
 * registration stores, or the TTL cache.
 *
 * @param db - An open Kysely instance connected to the target database.
 * @param dialect - The dialect for the target database. Passed to each
 *   migration factory so it can use dialect-specific DDL helpers.
 * @param migrations - Optional custom migration list; defaults to the
 *   built-in {@link allServerMigrations}.
 * @returns The names of newly applied migrations (empty if already up-to-date).
 * @throws If any migration fails.
 */
export async function runServerMigrations(
  db: Kysely<any>,
  dialect: Dialect,
  migrations?: ReadonlyArray<readonly [name: string, factory: DwnMigrationFactory]>,
): Promise<string[]> {
  const provider = new DwnMigrationProvider(dialect, migrations ?? allServerMigrations);
  const migrator = new Migrator({
    db,
    provider,
    migrationTableName     : 'dwn_server_migration',
    migrationLockTableName : 'dwn_server_migration_lock',
  });

  const resultSet: MigrationResultSet = await migrator.migrateToLatest();

  if (resultSet.error) {
    throw resultSet.error;
  }

  return (resultSet.results ?? [])
    .filter((r) => r.status === 'Success')
    .map((r) => r.migrationName);
}
