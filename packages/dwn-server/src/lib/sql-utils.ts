import type { Dialect } from '@enbox/dwn-sql-store';

import { Kysely, sql } from 'kysely';

/**
 * Verifies that all required server tables exist by executing a zero-row SELECT.
 * Throws a clear error directing the caller to run server migrations first.
 */
export async function assertServerTablesExist(
  db: Kysely<any>,
  storeName: string,
  tables: readonly string[],
): Promise<void> {
  for (const table of tables) {
    try {
      await sql`SELECT 1 FROM ${sql.table(table)} LIMIT 0`.execute(db);
    } catch {
      throw new Error(
        `${storeName}: table '${table}' does not exist. Run server migrations before starting.`
      );
    }
  }
}

/**
 * Escapes SQL LIKE wildcard characters (`%`, `_`, `\`) in user-supplied input
 * so that they are treated as literal characters rather than pattern operators.
 */
export function escapeLikeWildcards(input: string): string {
  return input.replace(/[%_\\]/g, String.raw`\$&`);
}

/**
 * Classifies an input that may be either a SQL {@link Dialect} factory or a
 * borrowed {@link Kysely} database instance without relying on `instanceof
 * Kysely` (which breaks across CJS/ESM dual-loading or multiple installed
 * copies of `kysely`).
 *
 * When a `Dialect` is supplied (detected via its `createDriver` method), a
 * store-owned `Kysely` instance is created (`ownsDb: true`). Otherwise the
 * caller's `Kysely` instance is borrowed directly (`ownsDb: false`).
 */
export function resolveSqlDatabase<TDatabase>(
  dialectOrDb: Dialect | Kysely<any>,
): { db: Kysely<TDatabase>; ownsDb: boolean } {
  if (typeof (dialectOrDb as Partial<Dialect>).createDriver === 'function') {
    return {
      db     : new Kysely<TDatabase>({ dialect: dialectOrDb as Dialect }),
      ownsDb : true,
    };
  }
  return {
    db     : dialectOrDb as Kysely<TDatabase>,
    ownsDb : false,
  };
}
