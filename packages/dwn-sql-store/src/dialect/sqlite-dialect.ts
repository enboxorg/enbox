import type { Dialect } from './dialect.js';
import type {
  ColumnBuilderCallback,
  ColumnDataType,
  CreateTableBuilder,
  InsertObject,
  InsertQueryBuilder,
  Kysely,
  RawBuilder,
  SelectExpression,
  Selection,
  SqlBool,
  Transaction } from 'kysely';

import {
  SqliteDialect as KyselySqliteDialect,
  sql,
} from 'kysely';

const JSON_EACH_IN_LIST_THRESHOLD = 4;

export class SqliteDialect extends KyselySqliteDialect implements Dialect {
  name = 'SQLite';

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

  inListPredicate(columnReference: string, values: readonly (string | number)[]): RawBuilder<SqlBool> | undefined {
    // Fall back to native `IN (?, ...)` for small lists and whenever any number is outside JS's
    // safe integer range (or non-finite): `JSON.stringify` rounds large IEEE-754 floats (e.g.
    // `1e18 + 128` -> `"1000000000000000100"`), which SQLite's `json_each` parses as an exact
    // 64-bit integer that no longer matches the bound IEEE-754 value.
    if (
      values.length <= JSON_EACH_IN_LIST_THRESHOLD ||
      values.some((value) => typeof value === 'number' && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER))
    ) {
      return undefined;
    }

    return sql<SqlBool>`${sql.ref(columnReference)} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
  }

}
