import type { Kysely } from 'kysely';

import { sql } from 'kysely';

/**
 * Returns the open database instance, or throws if `open()` has not been called.
 */
export function requireOpenDb<T>(db: Kysely<T> | null, method: string): Kysely<T> {
  if (!db) {
    throw new Error(
      `Connection to database not open. Call \`open\` before using \`${method}\`.`
    );
  }
  return db;
}

/**
 * Verifies that all required tables exist by executing a zero-row SELECT.
 * Throws a clear error directing the caller to run migrations first.
 */
export async function assertTablesExist(
  db: Kysely<any>,
  storeName: string,
  tables: readonly string[],
): Promise<void> {
  for (const table of tables) {
    try {
      await sql`SELECT 1 FROM ${sql.table(table)} LIMIT 0`.execute(db);
    } catch {
      throw new Error(
        `${storeName}: table '${table}' does not exist. Run DWN store migrations before opening stores.`
      );
    }
  }
}
