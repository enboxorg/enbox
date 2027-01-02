import type { Dialect } from './dialect.js';
import type { KyselySqliteDatabase } from './bun-sqlite-adapter.js';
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
  SqlBool,
  SqliteDatabase,
  SqliteDialectConfig,
  Transaction,
  TransactionSettings } from 'kysely';

import { SQLITE_LOCK_KEY } from './bun-sqlite-adapter.js';
import {
  CompiledQuery,
  SqliteDialect as KyselySqliteDialect,
  sql,
  SqliteDriver,
} from 'kysely';

const READ_ONLY_SQL = /^\s*(SELECT|PRAGMA|EXPLAIN)\b/i;
const sqliteWriteQueues = new Map<string | object, Promise<void>>();

async function acquireSqliteWriteLock(lockKey: string | object): Promise<() => void> {
  const prev = sqliteWriteQueues.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then((): Promise<void> => next);
  sqliteWriteQueues.set(lockKey, tail);

  await prev;

  let released = false;
  return (): void => {
    if (released) {
      return;
    }
    released = true;
    release();
    if (sqliteWriteQueues.get(lockKey) === tail) {
      sqliteWriteQueues.delete(lockKey);
    }
  };
}

export class SqliteDialect extends KyselySqliteDialect implements Dialect {
  name = 'SQLite';
  readonly #config: SqliteDialectConfig;

  constructor(config: SqliteDialectConfig) {
    super(config);
    this.#config = config;
  }

  override createDriver(): Driver {
    let lockKey: string | object = this.#config;
    const baseDriver = new SqliteDriver({
      ...this.#config,
      database: async (): Promise<SqliteDatabase> => {
        const db = typeof this.#config.database === 'function'
          ? await this.#config.database()
          : this.#config.database;
        const tagged = (db as KyselySqliteDatabase)[SQLITE_LOCK_KEY];
        if (tagged !== undefined) {
          lockKey = tagged;
        }
        return db;
      },
    });

    const wrappedConnections = new WeakMap<DatabaseConnection, DatabaseConnection>();
    const txReleases = new WeakMap<DatabaseConnection, () => void>();
    const releaseTxLock = (connection: DatabaseConnection): void => {
      const release = txReleases.get(connection);
      if (release !== undefined) {
        txReleases.delete(connection);
        release();
      }
    };

    const wrapConnection = (raw: DatabaseConnection): DatabaseConnection => {
      const existing = wrappedConnections.get(raw);
      if (existing !== undefined) {
        return existing;
      }

      const wrapped: DatabaseConnection = {
        async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
          if (txReleases.has(wrapped) || READ_ONLY_SQL.test(compiledQuery.sql)) {
            return raw.executeQuery<R>(compiledQuery);
          }

          const release = await acquireSqliteWriteLock(lockKey);
          try {
            return await raw.executeQuery<R>(compiledQuery);
          } finally {
            release();
          }
        },
        streamQuery: raw.streamQuery.bind(raw),
      };
      wrappedConnections.set(raw, wrapped);
      return wrapped;
    };

    return {
      init(): Promise<void> {
        return baseDriver.init();
      },
      async acquireConnection(): Promise<DatabaseConnection> {
        return wrapConnection(await baseDriver.acquireConnection());
      },
      async beginTransaction(connection: DatabaseConnection, _settings: TransactionSettings): Promise<void> {
        const release = await acquireSqliteWriteLock(lockKey);
        txReleases.set(connection, release);
        try {
          // Acquire SQLite's RESERVED write lock up front so cross-process read-then-write
          // transactions honor PRAGMA busy_timeout instead of failing with SQLITE_BUSY_SNAPSHOT.
          await connection.executeQuery(CompiledQuery.raw('begin immediate'));
        } catch (error: unknown) {
          releaseTxLock(connection);
          throw error;
        }
      },
      async commitTransaction(connection: DatabaseConnection): Promise<void> {
        await baseDriver.commitTransaction(connection);
        releaseTxLock(connection);
      },
      async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
        try {
          await baseDriver.rollbackTransaction(connection);
        } finally {
          releaseTxLock(connection);
        }
      },
      async releaseConnection(connection: DatabaseConnection): Promise<void> {
        try {
          await baseDriver.releaseConnection();
        } finally {
          releaseTxLock(connection);
        }
      },
      savepoint(connection: DatabaseConnection, savepointName: string, compileQuery: any): Promise<void> {
        return baseDriver.savepoint(connection, savepointName, compileQuery);
      },
      rollbackToSavepoint(connection: DatabaseConnection, savepointName: string, compileQuery: any): Promise<void> {
        return baseDriver.rollbackToSavepoint(connection, savepointName, compileQuery);
      },
      releaseSavepoint(connection: DatabaseConnection, savepointName: string, compileQuery: any): Promise<void> {
        return baseDriver.releaseSavepoint(connection, savepointName, compileQuery);
      },
      destroy(): Promise<void> {
        return baseDriver.destroy();
      },
    };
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

  inListPredicate(columnReference: string, values: string[]): RawBuilder<SqlBool> | undefined {
    if (values.length === 0) {
      return undefined;
    }

    return sql<SqlBool>`${sql.ref(columnReference)} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
  }

}
