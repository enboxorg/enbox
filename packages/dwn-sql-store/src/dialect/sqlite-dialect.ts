import type { Dialect } from './dialect.js';
import type {
  ColumnBuilderCallback,
  ColumnDataType,
  CreateTableBuilder,
  DatabaseConnection,
  Driver,
  InsertObject,
  InsertQueryBuilder,
  Kysely,
  QueryResult,
  RawBuilder,
  SelectExpression,
  Selection,
  Transaction,
  TransactionSettings } from 'kysely';

import { resolve as resolvePath } from 'node:path';
import {
  CompiledQuery,
  SqliteDialect as KyselySqliteDialect,
  sql,
} from 'kysely';

const PURE_READ_QUERY = /^\s*(SELECT|PRAGMA|EXPLAIN)\b/i;
const HAS_RETURNING = /\bRETURNING\b/i;
const sqliteFileWriteLocks = new Map<string, Promise<void>>();

async function acquireSqliteFileWriteLock(dbPath: string): Promise<() => void> {
  const prev = sqliteFileWriteLocks.get(dbPath) ?? Promise.resolve();
  let releaseNext!: () => void;
  const next = new Promise<void>((resolve) => { releaseNext = resolve; });
  const chain = prev.catch((): void => {}).then((): Promise<void> => next);
  sqliteFileWriteLocks.set(dbPath, chain);

  await prev.catch((): void => {});

  let released = false;
  return (): void => {
    if (released) {
      return;
    }
    released = true;
    releaseNext();
    if (sqliteFileWriteLocks.get(dbPath) === chain) {
      sqliteFileWriteLocks.delete(dbPath);
    }
  };
}

function isReadOnlySqliteQuery(sqlText: string): boolean {
  return PURE_READ_QUERY.test(sqlText) && !HAS_RETURNING.test(sqlText);
}

/**
 * Wraps Kysely's `SqliteDriver` to serialize file-backed SQLite write operations across
 * multiple in-process connections (for example, `MessageStoreSql`, `DataStoreS3`, and
 * `ResumableTaskStoreSql` sharing one `.sqlite` file). Without this async queue, a second
 * in-process `bun:sqlite` handle attempting a synchronous write while another handle yields
 * at `await` inside an open transaction blocks the single-threaded JS event loop inside C
 * `PRAGMA busy_timeout` until `SQLITE_BUSY` fires.
 *
 * Pure read queries (`SELECT` / `PRAGMA` / `EXPLAIN`) bypass the write queue so WAL readers
 * remain non-blocking and deadlock-free against external locks (e.g. `DataStoreS3` GC).
 */
function createSerializedSqliteDriver(inner: Driver): Driver {
  let dbPath: string | undefined;
  const activeTxReleases = new WeakMap<DatabaseConnection, () => void>();
  const wrappedConnections = new WeakMap<DatabaseConnection, DatabaseConnection>();

  const releaseTxLock = (connection: DatabaseConnection): void => {
    const release = activeTxReleases.get(connection);
    if (release !== undefined) {
      activeTxReleases.delete(connection);
      release();
    }
  };

  const wrapConnection = (connection: DatabaseConnection): DatabaseConnection => {
    const existing = wrappedConnections.get(connection);
    if (existing !== undefined) {
      return existing;
    }

    const wrapped: DatabaseConnection & { __inner?: DatabaseConnection } = {
      __inner: connection,
      async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        if (dbPath === undefined || activeTxReleases.has(connection) || isReadOnlySqliteQuery(compiledQuery.sql)) {
          return connection.executeQuery<R>(compiledQuery);
        }

        const release = await acquireSqliteFileWriteLock(dbPath);
        try {
          return await connection.executeQuery<R>(compiledQuery);
        } finally {
          release();
        }
      },
      streamQuery<R>(compiledQuery: CompiledQuery, chunkSize?: number): AsyncIterableIterator<QueryResult<R>> {
        return connection.streamQuery<R>(compiledQuery, chunkSize);
      },
    };
    wrappedConnections.set(connection, wrapped);
    return wrapped;
  };

  const unwrapConnection = (connection: DatabaseConnection): DatabaseConnection => {
    return (connection as DatabaseConnection & { __inner?: DatabaseConnection }).__inner ?? connection;
  };

  return {
    async init(): Promise<void> {
      await inner.init();
      try {
        const conn = await inner.acquireConnection();
        try {
          const res = await conn.executeQuery<{ name: string; file: string }>(CompiledQuery.raw('PRAGMA database_list'));
          const mainRow = res.rows.find((row): boolean => row.name === 'main');
          if (typeof mainRow?.file === 'string' && mainRow.file.length > 0) {
            dbPath = resolvePath(mainRow.file);
          }
        } finally {
          await inner.releaseConnection(conn);
        }
      } catch {
        dbPath = undefined;
      }
    },

    async acquireConnection(): Promise<DatabaseConnection> {
      const conn = await inner.acquireConnection();
      return wrapConnection(conn);
    },

    async beginTransaction(connection: DatabaseConnection, settings: TransactionSettings): Promise<void> {
      const raw = unwrapConnection(connection);
      if (dbPath !== undefined && !activeTxReleases.has(raw)) {
        const release = await acquireSqliteFileWriteLock(dbPath);
        activeTxReleases.set(raw, release);
        try {
          await inner.beginTransaction(raw, settings);
        } catch (error) {
          releaseTxLock(raw);
          throw error;
        }
        return;
      }
      await inner.beginTransaction(raw, settings);
    },

    async commitTransaction(connection: DatabaseConnection): Promise<void> {
      const raw = unwrapConnection(connection);
      try {
        await inner.commitTransaction(raw);
      } finally {
        releaseTxLock(raw);
      }
    },

    async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
      const raw = unwrapConnection(connection);
      try {
        await inner.rollbackTransaction(raw);
      } finally {
        releaseTxLock(raw);
      }
    },

    async releaseConnection(connection: DatabaseConnection): Promise<void> {
      const raw = unwrapConnection(connection);
      releaseTxLock(raw);
      await inner.releaseConnection(raw);
    },

    async destroy(): Promise<void> {
      await inner.destroy();
    },
  };
}

export class SqliteDialect extends KyselySqliteDialect implements Dialect {
  name = 'SQLite';
  isStreamingSupported = false;

  public override createDriver(): Driver {
    return createSerializedSqliteDriver(super.createDriver());
  }

  async hasTable(db: Kysely<any>, tableName: string): Promise<boolean> {
    const result = await db
      .selectFrom('sqlite_master')
      .select('name')
      .where('type', '=', 'table')
      .where('name', '=', tableName)
      .execute();

    return result.length > 0;
  }

  addAutoIncrementingColumn<TB extends string>(
    builder: CreateTableBuilder<TB>,
    columnName: string,
    callback?: ColumnBuilderCallback
  ): CreateTableBuilder<TB> {
    return builder.addColumn(columnName, 'integer', (col) => {
      col = col.autoIncrement();
      if (callback) {
        col = callback(col);
      }
      return col;
    });
  }

  addBlobColumn<TB extends string>(
    builder: CreateTableBuilder<TB>,
    columnName: string,
    callback?: ColumnBuilderCallback
  ): CreateTableBuilder<TB> {
    return builder.addColumn(columnName, 'blob', callback);
  }

  addReferencedColumn<TB extends string>(
    builder: CreateTableBuilder<TB & string>,
    _tableName: TB,
    columnName: string,
    columnType: ColumnDataType,
    referenceTable: string,
    referenceColumnName: string,
    onDeleteAction: 'cascade' | 'no action' | 'restrict' | 'set null' | 'set default',
  ): CreateTableBuilder<TB & string> {
    return builder.addColumn(
      columnName, columnType,
      (col) => col.notNull().references(`${referenceTable}.${referenceColumnName}`).onDelete(onDeleteAction),
    );
  }

  insertThenReturnId<DB, TB extends keyof DB = keyof DB, SE extends SelectExpression<DB, TB & string> = any>(
    db: Transaction<DB> | Kysely<DB>,
    table: TB & string,
    values: InsertObject<DB, TB & string>,
    returning: SE & `${string} as insertId`,
  ): InsertQueryBuilder<DB, TB & string, Selection<DB, TB & string, SE & `${string} as insertId`>> {
    return db.insertInto(table).values(values).returning(returning);
  }

  async lockReplicationCounter<DB>(tx: Transaction<DB>, tenant: string): Promise<void> {
    await sql`
      INSERT INTO ${sql.table('replicationCounters')} (tenant, seq)
      VALUES (${tenant}, 0)
      ON CONFLICT (tenant) DO UPDATE SET seq = seq
    `.execute(tx);
  }

  async incrementReplicationCounter<DB>(tx: Transaction<DB>, tenant: string): Promise<bigint> {
    const result = await sql<{ seq: string }>`
      UPDATE ${sql.table('replicationCounters')}
      SET seq = seq + 1
      WHERE tenant = ${tenant}
      RETURNING CAST(seq AS TEXT) AS seq
    `.execute(tx);

    return BigInt(String(result.rows[0].seq));
  }

  bigIntColumnAsText(columnReference: string): RawBuilder<string | null> {
    return sql<string | null>`CAST(${sql.ref(columnReference)} AS TEXT)`;
  }

  byteStableText(columnReference: string): RawBuilder<string | null> {
    return sql<string | null>`${sql.ref(columnReference)} COLLATE BINARY`;
  }

}
