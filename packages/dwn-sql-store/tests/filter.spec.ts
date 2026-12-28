import type { Filter } from '@enbox/dwn-sdk-js';
import type { DwnDatabaseType, KeyValues } from '../src/types.js';

import { createBunSqliteDatabase } from '../src/dialect/bun-sqlite-adapter.js';
import { filterSelectQuery } from '../src/utils/filter.js';
import { Kysely } from 'kysely';
import { Message } from '@enbox/dwn-sdk-js';
import { MessageStoreSql } from '../src/message-store-sql.js';
import { MysqlDialect } from '../src/dialect/mysql-dialect.js';
import { PostgresDialect } from '../src/dialect/postgres-dialect.js';
import { runDwnStoreMigrations } from '../src/migration-runner.js';
import { SqliteDialect } from '../src/dialect/sqlite-dialect.js';
import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

describe('filterSelectQuery', () => {
  const dialect = new SqliteDialect({
    database: async (): Promise<ReturnType<typeof createBunSqliteDatabase>> =>
      createBunSqliteDatabase(':memory:', { create: true }),
  });

  let db: Kysely<DwnDatabaseType>;

  beforeAll(async () => {
    db = new Kysely<DwnDatabaseType>({ dialect });

    // Create a test table that has the messageStoreMessages schema plus tag table for join.
    await db.schema
      .createTable('messageStoreMessages')
      .ifNotExists()
      .addColumn('id', 'integer', (col) => col.primaryKey().autoIncrement())
      .addColumn('tenant', 'varchar(255)', (col) => col.notNull())
      .addColumn('messageCid', 'varchar(60)', (col) => col.notNull())
      .addColumn('seq', 'bigint', (col) => col.notNull())
      .addColumn('fingerprintScopes', 'text', (col) => col.notNull())
      .addColumn('encodedMessageBytes', 'blob', (col) => col.notNull())
      .addColumn('encodedData', 'text')
      .addColumn('interface', 'varchar(20)')
      .addColumn('method', 'varchar(20)')
      .addColumn('recordId', 'varchar(60)')
      .addColumn('parentId', 'varchar(60)')
      .addColumn('module', 'varchar(200)')
      .addColumn('modulePath', 'varchar(200)')
      .addColumn('schema', 'varchar(200)')
      .addColumn('author', 'varchar(255)')
      .addColumn('recipient', 'varchar(255)')
      .addColumn('published', 'boolean')
      .addColumn('messageTimestamp', 'varchar(30)')
      .addColumn('dateCreated', 'varchar(30)')
      .addColumn('dataFormat', 'varchar(30)')
      .addColumn('dataSize', 'integer')
      .addColumn('contextId', 'varchar(600)')
      .execute();

    await db.schema
      .createTable('messageStoreRecordsTags')
      .ifNotExists()
      .addColumn('id', 'integer', (col) => col.primaryKey().autoIncrement())
      .addColumn('tag', 'varchar(30)', (col) => col.notNull())
      .addColumn('valueString', 'varchar(200)')
      .addColumn('valueNumber', 'decimal')
      .addColumn('messageInsertId', 'integer', (col) =>
        col.notNull().references('messageStoreMessages.id').onDelete('cascade')
      )
      .execute();
  });

  beforeEach(async () => {
    await db.deleteFrom('messageStoreMessages').execute();
  });

  afterAll(async () => {
    await db.destroy();
  });

  let nextSeq = 0;

  /**
   * Helper: insert a message row and return its auto-generated id.
   */
  async function insertMessage(values: {
    tenant: string;
    messageCid: string;
    interface?: string;
    method?: string;
    parentId?: string;
    module?: string;
    schema?: string;
    author?: string;
    recipient?: string;
    published?: boolean;
    dataFormat?: string;
    dataSize?: number;
    messageTimestamp?: string;
    dateCreated?: string;
    contextId?: string;
  }): Promise<number> {
    nextSeq += 1;
    const result = await db
      .insertInto('messageStoreMessages')
      .values({
        tenant              : values.tenant,
        messageCid          : values.messageCid,
        seq                 : String(nextSeq),
        fingerprintScopes   : '[]',
        encodedMessageBytes : Buffer.from('test'),
        encodedData         : null,
        interface           : values.interface ?? null,
        method              : values.method ?? null,
        parentId            : values.parentId ?? null,
        module              : values.module ?? null,
        schema              : values.schema ?? null,
        author              : values.author ?? null,
        recipient           : values.recipient ?? null,
        published           : values.published === undefined ? null : (values.published ? 1 : 0) as unknown as boolean,
        dataFormat          : values.dataFormat ?? null,
        dataSize            : values.dataSize ?? null,
        messageTimestamp    : values.messageTimestamp ?? null,
        dateCreated         : values.dateCreated ?? null,
        contextId           : values.contextId ?? null,
      })
      .returning('id as insertId')
      .executeTakeFirstOrThrow();

    return (result as any).insertId;
  }

  /**
   * Helper: insert a tag row.
   */
  async function insertTag(messageInsertId: number, tag: string, valueString?: string, valueNumber?: number): Promise<void> {
    await db
      .insertInto('messageStoreRecordsTags')
      .values({
        messageInsertId,
        tag,
        valueString : valueString ?? null,
        valueNumber : valueNumber ?? null,
      })
      .execute();
  }

  // ─── EqualFilter ──────────────────────────────────────────────────────

  describe('EqualFilter', () => {
    it('should filter by exact string match', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-1', module: 'module-a' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-2', module: 'module-b' });

      const filters: Filter[] = [{ module: 'module-a' }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(1);
      expect(results[0].messageCid).toBe('cid-1');
    });
  });

  // ─── OneOfFilter ──────────────────────────────────────────────────────

  describe('OneOfFilter', () => {
    it('should filter by array of values (IN clause)', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-1', method: 'Write' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-2', method: 'Read' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-3', method: 'Delete' });

      const filters: Filter[] = [{ method: ['Write', 'Delete'] }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(2);
      const cids = results.map((r) => r.messageCid).sort();
      expect(cids).toEqual(['cid-1', 'cid-3']);
    });

    it('should keep native IN (?, ...) for small lists (<= 4 items) when dialect supports inListPredicate', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-1', parentId: 'p-1' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-2', parentId: 'p-2' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-4', parentId: 'p-4' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-5', parentId: 'p-5' });

      const filters: Filter[] = [{ parentId: ['p-1', 'p-2', 'p-3', 'p-4'] }];
      const query = filterSelectQuery(
        filters,
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );

      const compiled = query.compile();
      expect(compiled.sql).toContain('"parentId" in (?, ?, ?, ?)');
      expect(compiled.sql).not.toContain('json_each');
      expect(compiled.parameters).toEqual(['t1', 'p-1', 'p-2', 'p-3', 'p-4']);

      const results = await query.execute();
      expect(results.map((r) => r.messageCid).sort()).toEqual(['cid-1', 'cid-2', 'cid-4']);
    });

    it('should use json_each(?) for lists with > 4 items on SqliteDialect, exclude NULL rows, and fall back to native IN without dialect', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-1', parentId: 'p-1' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-5', parentId: 'p-5' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-6', parentId: 'p-6' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-null' });

      const parentIds = ['p-1', 'p-2', 'p-3', 'p-4', 'p-5'];
      const withDialect = filterSelectQuery(
        [{ parentId: parentIds }],
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );

      const compiledWithDialect = withDialect.compile();
      expect(compiledWithDialect.sql).toContain('"parentId" IN (SELECT value FROM json_each(?))');
      expect(compiledWithDialect.parameters).toEqual(['t1', JSON.stringify(parentIds)]);

      const results = await withDialect.execute();
      expect(results.map((r) => r.messageCid).sort()).toEqual(['cid-1', 'cid-5']);

      const withoutDialect = filterSelectQuery(
        [{ parentId: parentIds }],
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
      );
      const compiledWithoutDialect = withoutDialect.compile();
      expect(compiledWithoutDialect.sql).toContain('"parentId" in (?, ?, ?, ?, ?)');
      expect(compiledWithoutDialect.sql).not.toContain('json_each');
    });

    it('should fall back to native IN when a non-SQLite dialect (PostgresDialect or MysqlDialect) is passed', () => {
      const pgDialect = new PostgresDialect({
        pool: async (): Promise<never> => {
          throw new Error('compile-only dialect');
        },
      });
      const mysqlDialect = new MysqlDialect({
        pool: async (): Promise<never> => {
          throw new Error('compile-only dialect');
        },
      });

      const parentIds = ['p-1', 'p-2', 'p-3', 'p-4', 'p-5'];
      const tagStrings = ['s-1', 's-2', 's-3', 's-4', 's-5'];
      const tagNumbers = [1, 2, 3, 4, 5];
      const filters: Filter[] = [{ parentId: parentIds, 'tag.label': tagStrings, 'tag.rank': tagNumbers }];

      const pgDb = new Kysely<DwnDatabaseType>({ dialect: pgDialect });
      const pgCompiled = filterSelectQuery(
        filters,
        pgDb.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        pgDialect,
      ).compile();

      expect(pgCompiled.sql).not.toContain('json_each');
      expect(pgCompiled.sql).toContain('"parentId" in ($2, $3, $4, $5, $6)');
      expect(pgCompiled.sql).toContain('"messageStoreRecordsTags"."valueString" in ($8, $9, $10, $11, $12)');
      expect(pgCompiled.sql).toContain('"messageStoreRecordsTags"."valueNumber" in ($14, $15, $16, $17, $18)');
      expect(pgCompiled.parameters).toEqual(['t1', ...parentIds, 'label', ...tagStrings, 'rank', ...tagNumbers]);

      const mysqlDb = new Kysely<DwnDatabaseType>({ dialect: mysqlDialect });
      const mysqlCompiled = filterSelectQuery(
        filters,
        mysqlDb.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        mysqlDialect,
      ).compile();

      expect(mysqlCompiled.sql).not.toContain('json_each');
      expect(mysqlCompiled.sql).toContain('`parentId` in (?, ?, ?, ?, ?)');
      expect(mysqlCompiled.sql).toContain('`messageStoreRecordsTags`.`valueString` in (?, ?, ?, ?, ?)');
      expect(mysqlCompiled.sql).toContain('`messageStoreRecordsTags`.`valueNumber` in (?, ?, ?, ?, ?)');
      expect(mysqlCompiled.parameters).toEqual(['t1', ...parentIds, 'label', ...tagStrings, 'rank', ...tagNumbers]);
    });

    it('should keep bound parameters well under 100 for 100 parentId values across 3 OR-ed filters', async () => {
      const parentIds = Array.from({ length: 100 }, (_, i) => `parent-${i}`);

      await insertMessage({ tenant: 't1', messageCid: 'cid-pub', parentId: parentIds[0], published: true, author: 'did:example:other' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-author', parentId: parentIds[49], published: false, author: 'did:example:viewer' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-recip', parentId: parentIds[99], published: false, recipient: 'did:example:viewer' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-hidden', parentId: parentIds[10], published: false, author: 'did:example:other' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-wrong-parent', parentId: 'parent-outside', published: true });

      const filters: Filter[] = [
        { published: true, parentId: parentIds },
        { author: 'did:example:viewer', parentId: parentIds },
        { recipient: 'did:example:viewer', parentId: parentIds },
      ];

      const query = filterSelectQuery(
        filters,
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );

      const compiled = query.compile();
      expect(compiled.sql).toContain('"parentId" IN (SELECT value FROM json_each(?))');
      expect(compiled.sql.match(/json_each\(\?\)/g)).toHaveLength(3);
      expect(compiled.parameters.length).toBeLessThan(100);

      const results = await query.execute();
      expect(results.map((r) => r.messageCid).sort()).toEqual(['cid-author', 'cid-pub', 'cid-recip']);
    });

    it('should accurately match strings with quotes, backslashes, and unicode via json_each', async () => {
      const specialValues = [
        `O'Reilly's "quoted" book`,
        'path\\to\\file\\with\\slashes',
        '日本語テスト',
        'emoji 🚀 café',
        'line1\nline2\t["json",1]',
      ];

      await insertMessage({ tenant: 't1', messageCid: 'cid-quote', schema: specialValues[0] });
      await insertMessage({ tenant: 't1', messageCid: 'cid-slash', schema: specialValues[1] });
      await insertMessage({ tenant: 't1', messageCid: 'cid-jp', schema: specialValues[2] });
      await insertMessage({ tenant: 't1', messageCid: 'cid-emoji', schema: specialValues[3] });
      await insertMessage({ tenant: 't1', messageCid: 'cid-json', schema: specialValues[4] });
      await insertMessage({ tenant: 't1', messageCid: 'cid-other', schema: 'plain-unmatched' });

      const query = filterSelectQuery(
        [{ schema: specialValues }],
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );

      const compiled = query.compile();
      expect(compiled.sql).toContain('"schema" IN (SELECT value FROM json_each(?))');
      expect(compiled.parameters).toEqual(['t1', JSON.stringify(specialValues)]);

      const results = await query.execute();
      expect(results.map((r) => r.messageCid).sort()).toEqual([
        'cid-emoji',
        'cid-jp',
        'cid-json',
        'cid-quote',
        'cid-slash',
      ]);
    });

    it('should sanitize boolean OneOfFilter values in processFilter and exclude NULL rows', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-true', published: true });
      await insertMessage({ tenant: 't1', messageCid: 'cid-false', published: false });
      await insertMessage({ tenant: 't1', messageCid: 'cid-null' });

      const trueOnlyQuery = filterSelectQuery(
        [{ published: [true] }],
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );
      expect(trueOnlyQuery.compile().parameters).toEqual(['t1', 1]);
      expect((await trueOnlyQuery.execute()).map((r) => r.messageCid)).toEqual(['cid-true']);

      const bothBooleansQuery = filterSelectQuery(
        [{ published: [true, false] }],
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );
      expect(bothBooleansQuery.compile().parameters).toEqual(['t1', 1, 0]);
      expect((await bothBooleansQuery.execute()).map((r) => r.messageCid).sort()).toEqual(['cid-false', 'cid-true']);
    });

    it('should preserve json_each at +/-MAX_SAFE_INTEGER and fall back to native IN for unsafe or non-finite numbers', () => {
      expect(dialect.inListPredicate('col', [1, 2, 3, 4, Number.MAX_SAFE_INTEGER])).toBeDefined();
      expect(dialect.inListPredicate('col', [1, 2, 3, 4, -Number.MAX_SAFE_INTEGER])).toBeDefined();
      expect(dialect.inListPredicate('col', [1, 2, 3, 4, 1.5])).toBeDefined();

      expect(dialect.inListPredicate('col', [1, 2, 3, 4, Number.MAX_SAFE_INTEGER + 1])).toBeUndefined();
      expect(dialect.inListPredicate('col', [1, 2, 3, 4, -(1e18 + 128)])).toBeUndefined();
      expect(dialect.inListPredicate('col', [1, 2, 3, 4, Number.POSITIVE_INFINITY])).toBeUndefined();
      expect(dialect.inListPredicate('col', [1, 2, 3, 4, Number.NEGATIVE_INFINITY])).toBeUndefined();
      expect(dialect.inListPredicate('col', [1, 2, 3, 4, Number.NaN])).toBeUndefined();
    });
  });

  // ─── RangeFilter ──────────────────────────────────────────────────────

  describe('RangeFilter', () => {
    it('should filter with gt (greater than)', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-1', dateCreated: '2024-01-01' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-2', dateCreated: '2024-06-01' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-3', dateCreated: '2024-12-01' });

      const filters: Filter[] = [{ dateCreated: { gt: '2024-06-01' } }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(1);
      expect(results[0].messageCid).toBe('cid-3');
    });

    it('should filter with gte (greater than or equal)', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-1', dateCreated: '2024-01-01' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-2', dateCreated: '2024-06-01' });

      const filters: Filter[] = [{ dateCreated: { gte: '2024-06-01' } }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(1);
      expect(results[0].messageCid).toBe('cid-2');
    });

    it('should filter with lt (less than)', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-1', dateCreated: '2024-01-01' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-2', dateCreated: '2024-12-01' });

      const filters: Filter[] = [{ dateCreated: { lt: '2024-06-01' } }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(1);
      expect(results[0].messageCid).toBe('cid-1');
    });

    it('should filter with lte (less than or equal)', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-1', dateCreated: '2024-01-01' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-2', dateCreated: '2024-06-01' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-3', dateCreated: '2024-12-01' });

      const filters: Filter[] = [{ dateCreated: { lte: '2024-06-01' } }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(2);
      const cids = results.map((r) => r.messageCid).sort();
      expect(cids).toEqual(['cid-1', 'cid-2']);
    });

    it('should preserve 0 and empty-string bounds while excluding NULL rows and handling empty ranges safely', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-null' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-zero', dataSize: 0, schema: '' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-ten', dataSize: 10, schema: 'https://schema.org/Item' });

      const runFilter = async (filter: Filter): Promise<string[]> => {
        const query = filterSelectQuery(
          [filter],
          db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        );
        const rows = await query.execute();
        return rows.map((row) => row.messageCid).sort();
      };

      expect(await runFilter({ dataSize: { gte: 0, lte: 0 } })).toEqual(['cid-zero']);
      expect(await runFilter({ dataSize: { gt: 0 } })).toEqual(['cid-ten']);
      expect(await runFilter({ dataSize: { lt: 0 } })).toEqual([]);
      expect(await runFilter({ schema: { gte: '', lte: '' } })).toEqual(['cid-zero']);
      expect(await runFilter({ schema: { gt: '' } })).toEqual(['cid-ten']);
      expect(await runFilter({ schema: { gte: '', lt: '\uffff' } })).toEqual(['cid-ten', 'cid-zero']);
      expect(await runFilter({ dataSize: {} } as unknown as Filter)).toEqual(['cid-null', 'cid-ten', 'cid-zero']);
      expect(await runFilter({ dataSize: { gt: undefined } } as unknown as Filter)).toEqual(['cid-null', 'cid-ten', 'cid-zero']);
    });
  });

  // ─── SubtreeFilter ────────────────────────────────────────────────────

  describe('SubtreeFilter', () => {
    it('should compile exact and descendant ranges without wrapping the indexed column', () => {
      let query = db
        .selectFrom('messageStoreMessages')
        .select('messageCid')
        .where('tenant', '=', 't1');

      query = filterSelectQuery([{ contextId: { subtree: 'root' } }], query);
      const compiled = query.compile();

      expect(compiled.sql).toContain('"contextId" = ?');
      expect(compiled.sql).toContain('"contextId" >= ?');
      expect(compiled.sql).toContain('"contextId" < ?');
      expect(compiled.sql.toLowerCase()).not.toContain('cast(');
      expect(compiled.sql.toLowerCase()).not.toContain('instr(');
      expect(compiled.parameters).toEqual(['t1', 'root', 'root0', 'root', 'root/']);
    });

    it('should match the exact path and slash-delimited descendants without matching prefix siblings', async () => {
      const rootContextId = 'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const childContextId1 = rootContextId + '/bafkreibbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const childContextId2 = rootContextId + '/bafkreicccccccccccccccccccccccccccccccccccccccccccccccccc';
      const grandchildContextId = childContextId1 + '/bafkreiffffffffffffffffffffffffffffffffffffffffffffffffff';
      const caseVariantContextId = rootContextId.toUpperCase() + '/child';
      const punctuationSiblingContextId = rootContextId + '-sibling/child';
      const alphanumericSiblingContextId = rootContextId + 'sibling/child';
      const unrelatedContextId = 'bafkreidddddddddddddddddddddddddddddddddddddddddddddddddd/bafkreieeee';

      await insertMessage({ tenant: 't1', messageCid: 'cid-root', contextId: rootContextId });
      await insertMessage({ tenant: 't1', messageCid: 'cid-child-1', contextId: childContextId1 });
      await insertMessage({ tenant: 't1', messageCid: 'cid-child-2', contextId: childContextId2 });
      await insertMessage({ tenant: 't1', messageCid: 'cid-grandchild', contextId: grandchildContextId });
      await insertMessage({ tenant: 't1', messageCid: 'cid-case-variant', contextId: caseVariantContextId });
      await insertMessage({ tenant: 't1', messageCid: 'cid-punctuation-sibling', contextId: punctuationSiblingContextId });
      await insertMessage({ tenant: 't1', messageCid: 'cid-alphanumeric-sibling', contextId: alphanumericSiblingContextId });
      await insertMessage({ tenant: 't1', messageCid: 'cid-unrelated', contextId: unrelatedContextId });

      const filters: Filter[] = [{ contextId: { subtree: rootContextId } }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      const cids = results.map((r) => r.messageCid).sort();
      expect(cids).toEqual(['cid-child-1', 'cid-child-2', 'cid-grandchild', 'cid-root']);
    });

    it('should treat SQL wildcard metacharacters in subtree paths literally', async () => {
      const rootContextId = 'ctx%_\\root';
      const childContextId = rootContextId + '/child';
      const wildcardLookalike = 'ctxAAroot/child';

      await insertMessage({ tenant: 't1', messageCid: 'cid-root', contextId: rootContextId });
      await insertMessage({ tenant: 't1', messageCid: 'cid-child', contextId: childContextId });
      await insertMessage({ tenant: 't1', messageCid: 'cid-lookalike', contextId: wildcardLookalike });

      const filters: Filter[] = [{ contextId: { subtree: rootContextId } }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      const cids = results.map((r) => r.messageCid).sort();
      expect(cids).toEqual(['cid-child', 'cid-root']);
    });
  });

  describe('prefix-encoded RangeFilter', () => {

    it('should NOT convert a range filter that does not use the \\uffff sentinel', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-1', dateCreated: '2024-01-01' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-2', dateCreated: '2024-06-01' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-3', dateCreated: '2024-12-01' });

      // Normal range filter (not a prefix filter) — should still work as gte + lt
      const filters: Filter[] = [{ dateCreated: { gte: '2024-01-01', lt: '2024-12-01' } }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(2);
      const cids = results.map((r) => r.messageCid).sort();
      expect(cids).toEqual(['cid-1', 'cid-2']);
    });
  });

  // ─── Multiple filters (OR combination) ────────────────────────────────

  describe('multiple filters (OR)', () => {
    it('should combine multiple filters as OR', async () => {
      await insertMessage({ tenant: 't1', messageCid: 'cid-1', module: 'module-a', method: 'Write' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-2', module: 'module-b', method: 'Read' });
      await insertMessage({ tenant: 't1', messageCid: 'cid-3', module: 'module-c', method: 'Delete' });

      // Filter 1: module = module-a, Filter 2: method = Delete => OR => cid-1 and cid-3
      const filters: Filter[] = [
        { module: 'module-a' },
        { method: 'Delete' },
      ];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(2);
      const cids = results.map((r) => r.messageCid).sort();
      expect(cids).toEqual(['cid-1', 'cid-3']);
    });
  });

  // ─── processTags — number vs string ───────────────────────────────────

  describe('processTags', () => {
    it('should filter tags with string values', async () => {
      const id1 = await insertMessage({ tenant: 't1', messageCid: 'cid-1' });
      const id2 = await insertMessage({ tenant: 't1', messageCid: 'cid-2' });

      await insertTag(id1, 'color', 'red');
      await insertTag(id2, 'color', 'blue');

      const filters: Filter[] = [{ 'tag.color': 'red' }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(1);
      expect(results[0].messageCid).toBe('cid-1');
    });

    it('should filter tags with number values', async () => {
      const id1 = await insertMessage({ tenant: 't1', messageCid: 'cid-1' });
      const id2 = await insertMessage({ tenant: 't1', messageCid: 'cid-2' });

      await insertTag(id1, 'priority', undefined, 10);
      await insertTag(id2, 'priority', undefined, 20);

      const filters: Filter[] = [{ 'tag.priority': 10 }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(1);
      expect(results[0].messageCid).toBe('cid-1');
    });

    it('should require all tag predicates to match the same message', async () => {
      const id1 = await insertMessage({ tenant: 't1', messageCid: 'cid-1' });
      const id2 = await insertMessage({ tenant: 't1', messageCid: 'cid-2' });
      const id3 = await insertMessage({ tenant: 't1', messageCid: 'cid-3' });

      await insertTag(id1, 'module', 'https://example.com/chat');
      await insertTag(id1, 'contextId', 'thread1');
      await insertTag(id1, 'role', 'thread/participant');
      await insertTag(id1, 'epoch', undefined, 1);
      await insertTag(id1, 'keyId', 'key1');

      await insertTag(id2, 'module', 'https://example.com/chat');
      await insertTag(id2, 'contextId', 'thread1');
      await insertTag(id2, 'role', 'thread/moderator');
      await insertTag(id2, 'epoch', undefined, 1);
      await insertTag(id2, 'keyId', 'key1');

      await insertTag(id3, 'module', 'https://example.com/chat');
      await insertTag(id3, 'contextId', 'thread2');
      await insertTag(id3, 'role', 'thread/participant');
      await insertTag(id3, 'epoch', undefined, 1);
      await insertTag(id3, 'keyId', 'key1');

      const filters: Filter[] = [{
        'tag.contextId' : 'thread1',
        'tag.epoch'     : 1,
        'tag.keyId'     : 'key1',
        'tag.module'    : 'https://example.com/chat',
        'tag.role'      : 'thread/participant',
      }];

      let query = db
        .selectFrom('messageStoreMessages')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toEqual([{ messageCid: 'cid-1' }]);
    });

    it('should filter tags with range operators on numbers', async () => {
      const id1 = await insertMessage({ tenant: 't1', messageCid: 'cid-1' });
      const id2 = await insertMessage({ tenant: 't1', messageCid: 'cid-2' });
      const id3 = await insertMessage({ tenant: 't1', messageCid: 'cid-3' });

      await insertTag(id1, 'score', undefined, 5);
      await insertTag(id2, 'score', undefined, 15);
      await insertTag(id3, 'score', undefined, 25);

      const filters: Filter[] = [{ 'tag.score': { gt: 10, lte: 25 } }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(2);
      const cids = results.map((r) => r.messageCid).sort();
      expect(cids).toEqual(['cid-2', 'cid-3']);
    });

    it('should filter tags with range operators on strings', async () => {
      const id1 = await insertMessage({ tenant: 't1', messageCid: 'cid-1' });
      const id2 = await insertMessage({ tenant: 't1', messageCid: 'cid-2' });
      const id3 = await insertMessage({ tenant: 't1', messageCid: 'cid-3' });

      await insertTag(id1, 'version', 'v1.0');
      await insertTag(id2, 'version', 'v2.0');
      await insertTag(id3, 'version', 'v3.0');

      const filters: Filter[] = [{ 'tag.version': { gte: 'v2.0', lt: 'v3.0' } }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(1);
      expect(results[0].messageCid).toBe('cid-2');
    });

    it('should filter tag prefix ranges with literal LIKE metacharacters', async () => {
      const id1 = await insertMessage({ tenant: 't1', messageCid: 'cid-1' });
      const id2 = await insertMessage({ tenant: 't1', messageCid: 'cid-2' });
      const id3 = await insertMessage({ tenant: 't1', messageCid: 'cid-3' });

      await insertTag(id1, 'keyId', 'kid%_root');
      await insertTag(id2, 'keyId', 'kid%_root/child');
      await insertTag(id3, 'keyId', 'kidAAroot/child');

      const filters: Filter[] = [{ 'tag.keyId': { gte: 'kid%_root', lt: 'kid%_root' + '\uffff' } }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      const cids = results.map((r) => r.messageCid).sort();
      expect(cids).toEqual(['cid-1', 'cid-2']);
    });

    it('should filter tags with OneOfFilter containing numbers', async () => {
      const id1 = await insertMessage({ tenant: 't1', messageCid: 'cid-1' });
      const id2 = await insertMessage({ tenant: 't1', messageCid: 'cid-2' });
      const id3 = await insertMessage({ tenant: 't1', messageCid: 'cid-3' });

      await insertTag(id1, 'level', undefined, 1);
      await insertTag(id2, 'level', undefined, 2);
      await insertTag(id3, 'level', undefined, 3);

      const filters: Filter[] = [{ 'tag.level': [1, 3] }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(2);
      const cids = results.map((r) => r.messageCid).sort();
      expect(cids).toEqual(['cid-1', 'cid-3']);
    });

    it('should filter tags with OneOfFilter containing strings', async () => {
      const id1 = await insertMessage({ tenant: 't1', messageCid: 'cid-1' });
      const id2 = await insertMessage({ tenant: 't1', messageCid: 'cid-2' });
      const id3 = await insertMessage({ tenant: 't1', messageCid: 'cid-3' });

      await insertTag(id1, 'status', 'active');
      await insertTag(id2, 'status', 'inactive');
      await insertTag(id3, 'status', 'pending');

      const filters: Filter[] = [{ 'tag.status': ['active', 'pending'] }];

      let query = db
        .selectFrom('messageStoreMessages')
        .leftJoin('messageStoreRecordsTags', 'messageStoreRecordsTags.messageInsertId', 'messageStoreMessages.id')
        .select('messageCid')
        .distinct()
        .where('tenant', '=', 't1');

      query = filterSelectQuery(filters, query);
      const results = await query.execute();

      expect(results).toHaveLength(2);
      const cids = results.map((r) => r.messageCid).sort();
      expect(cids).toEqual(['cid-1', 'cid-3']);
    });

    it('should keep native IN (?, ...) for small tag OneOf lists (<= 4 items) with SqliteDialect', async () => {
      const id1 = await insertMessage({ tenant: 't1', messageCid: 'cid-1' });
      const id2 = await insertMessage({ tenant: 't1', messageCid: 'cid-2' });
      await insertTag(id1, 'status', 's-1');
      await insertTag(id1, 'rank', undefined, 1);
      await insertTag(id2, 'status', 's-5');
      await insertTag(id2, 'rank', undefined, 5);

      const query = filterSelectQuery(
        [{ 'tag.status': ['s-1', 's-2', 's-3', 's-4'], 'tag.rank': [1, 2, 3, 4] }],
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );

      const compiled = query.compile();
      expect(compiled.sql).not.toContain('json_each');
      expect(compiled.sql).toContain('"messageStoreRecordsTags"."valueString" in (?, ?, ?, ?)');
      expect(compiled.sql).toContain('"messageStoreRecordsTags"."valueNumber" in (?, ?, ?, ?)');

      const results = await query.execute();
      expect(results).toEqual([{ messageCid: 'cid-1' }]);
    });

    it('should use json_each(?) for tag OneOf lists (> 4 strings, > 4 numbers, and mixed types)', async () => {
      const labels = ['alpha', 'beta', 'gamma', 'delta', '42'];
      const numbers = [-5, 0, 1.5, 42, 100];

      const idStr1 = await insertMessage({ tenant: 't1', messageCid: 'cid-str-alpha' });
      const idStr2 = await insertMessage({ tenant: 't1', messageCid: 'cid-str-42' });
      const idNum1 = await insertMessage({ tenant: 't1', messageCid: 'cid-num-zero' });
      const idNum2 = await insertMessage({ tenant: 't1', messageCid: 'cid-num-float' });
      const idNum3 = await insertMessage({ tenant: 't1', messageCid: 'cid-num-42' });
      const idMixedStr = await insertMessage({ tenant: 't1', messageCid: 'cid-mixed-str' });
      const idMixedNum = await insertMessage({ tenant: 't1', messageCid: 'cid-mixed-num' });
      const idUnmatched = await insertMessage({ tenant: 't1', messageCid: 'cid-unmatched' });

      await insertTag(idStr1, 'label', labels[0]);
      await insertTag(idStr2, 'label', labels[4]);
      await insertTag(idNum1, 'score', undefined, 0);
      await insertTag(idNum2, 'score', undefined, 1.5);
      await insertTag(idNum3, 'score', undefined, 42);
      await insertTag(idMixedStr, 'mixed', labels[2]);
      await insertTag(idMixedNum, 'mixed', undefined, -5);
      await insertTag(idUnmatched, 'label', 'not-in-list');
      await insertTag(idUnmatched, 'score', undefined, 999);
      await insertTag(idUnmatched, 'mixed', 'nope');

      const stringQuery = filterSelectQuery(
        [{ 'tag.label': labels }],
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );
      const compiledStrings = stringQuery.compile();
      expect(compiledStrings.sql).toContain('"messageStoreRecordsTags"."valueString" IN (SELECT value FROM json_each(?))');
      expect((await stringQuery.execute()).map((r) => r.messageCid).sort()).toEqual([
        'cid-str-42',
        'cid-str-alpha',
      ]);

      const numberQuery = filterSelectQuery(
        [{ 'tag.score': numbers }],
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );
      const compiledNumbers = numberQuery.compile();
      expect(compiledNumbers.sql).toContain('"messageStoreRecordsTags"."valueNumber" IN (SELECT value FROM json_each(?))');
      expect((await numberQuery.execute()).map((r) => r.messageCid).sort()).toEqual([
        'cid-num-42',
        'cid-num-float',
        'cid-num-zero',
      ]);

      // Mixed string + number OneOf where both subsets exceed 4 values
      const mixedQuery = filterSelectQuery(
        [{ 'tag.mixed': [...labels, ...numbers] }],
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );
      const compiledMixed = mixedQuery.compile();
      expect(compiledMixed.sql).toContain('"messageStoreRecordsTags"."valueNumber" IN (SELECT value FROM json_each(?))');
      expect(compiledMixed.sql).toContain('"messageStoreRecordsTags"."valueString" IN (SELECT value FROM json_each(?))');
      expect((await mixedQuery.execute()).map((r) => r.messageCid).sort()).toEqual([
        'cid-mixed-num',
        'cid-mixed-str',
      ]);
    });

    it('should apply the json_each threshold independently in asymmetric mixed tag OneOf (5 strings + 2 numbers)', async () => {
      const idStr = await insertMessage({ tenant: 't1', messageCid: 'cid-asym-str' });
      const idNum = await insertMessage({ tenant: 't1', messageCid: 'cid-asym-num' });
      const idOther = await insertMessage({ tenant: 't1', messageCid: 'cid-asym-other' });

      await insertTag(idStr, 'mixed', 's-5');
      await insertTag(idNum, 'mixed', undefined, 20);
      await insertTag(idOther, 'mixed', 's-9');
      await insertTag(idOther, 'mixed', undefined, 99);

      const query = filterSelectQuery(
        [{ 'tag.mixed': ['s-1', 's-2', 's-3', 's-4', 's-5', 10, 20] }],
        db.selectFrom('messageStoreMessages').select('messageCid').where('tenant', '=', 't1'),
        dialect,
      );

      const compiled = query.compile();
      expect(compiled.sql).toContain('"messageStoreRecordsTags"."valueString" IN (SELECT value FROM json_each(?))');
      expect(compiled.sql).toContain('"messageStoreRecordsTags"."valueNumber" in (?, ?)');
      expect(compiled.sql.match(/json_each\(\?\)/g)).toHaveLength(1);
      expect((await query.execute()).map((r) => r.messageCid).sort()).toEqual([
        'cid-asym-num',
        'cid-asym-str',
      ]);
    });
  });
});

describe('MessageStoreSql SQLite json_each IN filters', () => {
  type RecordedStatement = { sql: string; parameters: ReadonlyArray<unknown> };

  let rawDb: ReturnType<typeof createBunSqliteDatabase>;
  let recordedStatements: RecordedStatement[];
  let migrationDb: Kysely<DwnDatabaseType>;
  let messageStore: MessageStoreSql;

  beforeAll(async () => {
    rawDb = createBunSqliteDatabase(':memory:', { create: true });
    recordedStatements = [];

    const recordingDb: ReturnType<typeof createBunSqliteDatabase> = {
      close(): void {
        // Keep the shared in-memory handle alive until afterAll().
      },
      prepare(sqlText: string): ReturnType<typeof rawDb.prepare> {
        const stmt = rawDb.prepare(sqlText);
        return {
          get reader(): boolean {
            return stmt.reader;
          },
          all(parameters: ReadonlyArray<unknown>): unknown[] {
            recordedStatements.push({ sql: sqlText, parameters: [...parameters] });
            return stmt.all(parameters);
          },
          run(parameters: ReadonlyArray<unknown>): { changes: number | bigint; lastInsertRowid: number | bigint } {
            recordedStatements.push({ sql: sqlText, parameters: [...parameters] });
            return stmt.run(parameters);
          },
          iterate(parameters: ReadonlyArray<unknown>): IterableIterator<unknown> {
            recordedStatements.push({ sql: sqlText, parameters: [...parameters] });
            return stmt.iterate(parameters);
          },
        };
      },
    };

    const recordingDialect = new SqliteDialect({
      database: async (): Promise<ReturnType<typeof createBunSqliteDatabase>> => recordingDb,
    });

    migrationDb = new Kysely<DwnDatabaseType>({ dialect: recordingDialect });
    await runDwnStoreMigrations(migrationDb, recordingDialect);

    messageStore = new MessageStoreSql(recordingDialect);
    await messageStore.open();
  });

  beforeEach(async () => {
    await messageStore.clear();
    recordedStatements.length = 0;
  });

  afterAll(async () => {
    await messageStore.close();
    await migrationDb.destroy();
    rawDb.close();
  });

  async function putRecord(tenant: string, overrides: {
    parentId?: string;
    module?: string;
    modulePath?: string;
    dateCreated?: string;
    author?: string;
    recipient?: string;
    published?: boolean;
    tags?: Record<string, string | number>;
  }): Promise<string> {
    const { message } = await TestDataGenerator.generateRecordsWrite();
    const messageCid = await Message.getCid(message);
    const indexes: KeyValues = {
      interface         : 'Records',
      method            : 'Write',
      messageTimestamp  : message.descriptor.messageTimestamp,
      dateCreated       : overrides.dateCreated ?? message.descriptor.dateCreated,
      isLatestBaseState : true,
      recordId          : message.recordId,
      ...(overrides.parentId !== undefined && { parentId: overrides.parentId }),
      ...(overrides.module !== undefined && { module: overrides.module }),
      ...(overrides.modulePath !== undefined && { modulePath: overrides.modulePath }),
      ...(overrides.author !== undefined && { author: overrides.author }),
      ...(overrides.recipient !== undefined && { recipient: overrides.recipient }),
      ...(overrides.published !== undefined && { published: overrides.published }),
    };

    if (overrides.tags !== undefined) {
      for (const [key, value] of Object.entries(overrides.tags)) {
        indexes[`tag.${key}`] = value;
      }
    }

    await messageStore.put(tenant, message, indexes);
    return messageCid;
  }

  it('should execute query() and count() with 100 parentId values across 3 OR-ed filters using json_each and < 100 params', async () => {
    const tenant = 'did:example:tenant';
    const viewer = 'did:example:viewer';
    const other = 'did:example:other';
    const parentIds = Array.from({ length: 100 }, (_, i) => `parent-${i.toString().padStart(3, '0')}`);

    const cidPublished = await putRecord(tenant, { parentId: parentIds[0], published: true, author: other, recipient: other });
    const cidAuthored = await putRecord(tenant, { parentId: parentIds[50], published: false, author: viewer, recipient: other });
    const cidRecipient = await putRecord(tenant, { parentId: parentIds[99], published: false, author: other, recipient: viewer });
    // Non-matching records: hidden under matching parent, wrong parent, NULL parent, wrong tenant
    await putRecord(tenant, { parentId: parentIds[25], published: false, author: other, recipient: other });
    await putRecord(tenant, { parentId: 'parent-unmatched', published: true, author: viewer, recipient: viewer });
    await putRecord(tenant, { published: true, author: viewer, recipient: viewer });
    await putRecord('did:example:other-tenant', { parentId: parentIds[0], published: true, author: viewer, recipient: viewer });

    const filters: Filter[] = [
      { interface: 'Records', method: 'Write', isLatestBaseState: true, published: true, parentId: parentIds },
      { interface: 'Records', method: 'Write', isLatestBaseState: true, author: viewer, parentId: parentIds },
      { interface: 'Records', method: 'Write', isLatestBaseState: true, recipient: viewer, parentId: parentIds },
    ];

    recordedStatements.length = 0;
    const { messages } = await messageStore.query(tenant, filters);
    const queryStatements = [...recordedStatements];

    const returnedCids = await Promise.all(messages.map((m) => Message.getCid(m)));
    expect(returnedCids.sort()).toEqual([cidAuthored, cidPublished, cidRecipient].sort());

    expect(queryStatements).toHaveLength(1);
    expect(queryStatements[0].sql).toContain('"parentId" IN (SELECT value FROM json_each(?))');
    expect(queryStatements[0].sql.match(/json_each\(\?\)/g)).toHaveLength(3);
    expect(queryStatements[0].parameters.length).toBeLessThan(100);

    recordedStatements.length = 0;
    const total = await messageStore.count(tenant, filters);
    const countStatements = [...recordedStatements];

    expect(total).toBe(3);
    expect(countStatements).toHaveLength(1);
    expect(countStatements[0].sql).toContain('"parentId" IN (SELECT value FROM json_each(?))');
    expect(countStatements[0].sql.match(/json_each\(\?\)/g)).toHaveLength(3);
    expect(countStatements[0].parameters.length).toBeLessThan(100);
  });

  it('should execute MessageStoreSql query() and count() with > 4 tag OneOf string and number values via json_each', async () => {
    const tenant = 'did:example:tenant';
    const tagStrings = ['cat-1', 'cat-2', 'cat-3', 'cat-4', 'cat-5'];
    const tagNumbers = [1, 2, 3, 4, 5];

    const cid1 = await putRecord(tenant, { tags: { category: tagStrings[0], priority: 5 } });
    const cid2 = await putRecord(tenant, { tags: { category: tagStrings[2], priority: 1 } });
    await putRecord(tenant, { tags: { category: 'other-category', priority: 99 } });

    const filters: Filter[] = [{ 'tag.category': tagStrings, 'tag.priority': tagNumbers }];

    recordedStatements.length = 0;
    const { messages } = await messageStore.query(tenant, filters);
    const queryStatements = [...recordedStatements];

    const returnedCids = await Promise.all(messages.map((m) => Message.getCid(m)));
    expect(returnedCids.sort()).toEqual([cid1, cid2].sort());
    expect(queryStatements).toHaveLength(1);
    expect(queryStatements[0].sql).toContain('"messageStoreRecordsTags"."valueString" IN (SELECT value FROM json_each(?))');
    expect(queryStatements[0].sql).toContain('"messageStoreRecordsTags"."valueNumber" IN (SELECT value FROM json_each(?))');

    recordedStatements.length = 0;
    const total = await messageStore.count(tenant, filters);
    const countStatements = [...recordedStatements];

    expect(total).toBe(2);
    expect(countStatements).toHaveLength(1);
    expect(countStatements[0].sql).toContain('"messageStoreRecordsTags"."valueString" IN (SELECT value FROM json_each(?))');
    expect(countStatements[0].sql).toContain('"messageStoreRecordsTags"."valueNumber" IN (SELECT value FROM json_each(?))');
  });

  it('should use json_each(?) inside applyRecordLimitProjection() for > 4 recordLimit.parentId values', async () => {
    const tenant = 'did:example:tenant';
    const module = 'https://example.com/posts';
    const modulePath = 'post/comment';
    const parentIds = ['parent-1', 'parent-2', 'parent-3', 'parent-4', 'parent-5'];

    // parent-1: oldest is published (occupant #1 -> visible), newer is hidden by max: 1
    const cidP1Oldest = await putRecord(tenant, {
      parentId    : parentIds[0],
      module,
      modulePath,
      dateCreated : '2024-01-01T00:00:00.000000Z',
      published   : true,
    });
    await putRecord(tenant, {
      parentId    : parentIds[0],
      module,
      modulePath,
      dateCreated : '2024-01-02T00:00:00.000000Z',
      published   : true,
    });

    // parent-5: oldest is unpublished (consumes max: 1 slot), newer published record must NOT be promoted
    await putRecord(tenant, {
      parentId    : parentIds[4],
      module,
      modulePath,
      dateCreated : '2024-01-01T00:00:00.000000Z',
      published   : false,
    });
    await putRecord(tenant, {
      parentId    : parentIds[4],
      module,
      modulePath,
      dateCreated : '2024-01-02T00:00:00.000000Z',
      published   : true,
    });

    // parent-3: single published occupant -> visible
    const cidP3 = await putRecord(tenant, {
      parentId    : parentIds[2],
      module,
      modulePath,
      dateCreated : '2024-01-01T00:00:00.000000Z',
      published   : true,
    });

    // Outside recordLimit.parentId -> excluded by EXISTS projection
    await putRecord(tenant, {
      parentId    : 'parent-outside',
      module,
      modulePath,
      dateCreated : '2024-01-01T00:00:00.000000Z',
      published   : true,
    });

    // Outer filter omits parentId so json_each(?) can only come from applyRecordLimitProjection().
    const outerFilters: Filter[] = [{
      interface         : 'Records',
      method            : 'Write',
      isLatestBaseState : true,
      module,
      modulePath,
      published         : true,
    }];
    const recordLimit = { module, modulePath, parentId: parentIds, max: 1 };

    recordedStatements.length = 0;
    const { messages } = await messageStore.query(tenant, outerFilters, undefined, undefined, { recordLimit });
    const queryStatements = [...recordedStatements];

    const returnedCids = await Promise.all(messages.map((m) => Message.getCid(m)));
    expect(returnedCids.sort()).toEqual([cidP1Oldest, cidP3].sort());
    expect(queryStatements).toHaveLength(1);
    expect(queryStatements[0].sql).toContain('ROW_NUMBER() OVER');
    expect(queryStatements[0].sql).toContain('exists (');
    expect(queryStatements[0].sql).toContain('"parentId" IN (SELECT value FROM json_each(?))');
    expect(queryStatements[0].parameters).toContain(JSON.stringify(parentIds));

    recordedStatements.length = 0;
    const total = await messageStore.count(tenant, outerFilters, undefined, { recordLimit });
    const countStatements = [...recordedStatements];

    expect(total).toBe(2);
    expect(countStatements).toHaveLength(1);
    expect(countStatements[0].sql).toContain('ROW_NUMBER() OVER');
    expect(countStatements[0].sql).toContain('"parentId" IN (SELECT value FROM json_each(?))');
    expect(countStatements[0].parameters).toContain(JSON.stringify(parentIds));
  });

  it('should use json_each(?) in logRead() when a filter has > 4 OneOf values', async () => {
    const tenant = 'did:example:tenant';
    const parentIds = ['log-p-1', 'log-p-2', 'log-p-3', 'log-p-4', 'log-p-5'];

    const cid1 = await putRecord(tenant, { parentId: parentIds[0] });
    await putRecord(tenant, { parentId: 'log-p-outside' });
    const cid2 = await putRecord(tenant, { parentId: parentIds[4] });

    recordedStatements.length = 0;
    const { events, drained } = await messageStore.logRead(tenant, {
      filters: [{ parentId: parentIds }],
    });

    expect(drained).toBe(true);
    expect(events.map((entry) => entry.messageCid)).toEqual([cid1, cid2]);

    const logSelectStatements = recordedStatements.filter(
      (stmt) => stmt.sql.includes('from "messageStoreMessages"') && stmt.sql.includes('order by "seq" asc'),
    );
    expect(logSelectStatements).toHaveLength(1);
    expect(logSelectStatements[0].sql).toContain('"parentId" IN (SELECT value FROM json_each(?))');
    expect(logSelectStatements[0].parameters).toContain(JSON.stringify(parentIds));
  });

  it('should fall back to native IN for numbers outside MAX_SAFE_INTEGER across the json_each threshold', async () => {
    const tenant = 'did:example:tenant';
    const unsafeIntFloat = 1e18 + 128;

    const cidMatch = await putRecord(tenant, { tags: { metric: unsafeIntFloat } });
    await putRecord(tenant, { tags: { metric: 1e18 } });
    await putRecord(tenant, { tags: { metric: 999 } });

    const fourElementFilter: Filter[] = [{ 'tag.metric': [unsafeIntFloat, 1, 2, 3] }];
    recordedStatements.length = 0;
    const fourQuery = await messageStore.query(tenant, fourElementFilter);
    const fourQueryStatements = [...recordedStatements];

    expect(await Promise.all(fourQuery.messages.map((m) => Message.getCid(m)))).toEqual([cidMatch]);
    expect(fourQueryStatements).toHaveLength(1);
    expect(fourQueryStatements[0].sql).not.toContain('json_each');
    expect(fourQueryStatements[0].sql).toContain('"messageStoreRecordsTags"."valueNumber" in (?, ?, ?, ?)');

    recordedStatements.length = 0;
    const fourCount = await messageStore.count(tenant, fourElementFilter);
    expect(fourCount).toBe(1);
    expect(recordedStatements).toHaveLength(1);
    expect(recordedStatements[0].sql).not.toContain('json_each');

    const fiveElementFilter: Filter[] = [{ 'tag.metric': [unsafeIntFloat, 1, 2, 3, 4] }];
    recordedStatements.length = 0;
    const fiveQuery = await messageStore.query(tenant, fiveElementFilter);
    const fiveQueryStatements = [...recordedStatements];

    expect(await Promise.all(fiveQuery.messages.map((m) => Message.getCid(m)))).toEqual([cidMatch]);
    expect(fiveQueryStatements).toHaveLength(1);
    expect(fiveQueryStatements[0].sql).not.toContain('json_each');
    expect(fiveQueryStatements[0].sql).toContain('"messageStoreRecordsTags"."valueNumber" in (?, ?, ?, ?, ?)');

    recordedStatements.length = 0;
    const fiveCount = await messageStore.count(tenant, fiveElementFilter);
    expect(fiveCount).toBe(1);
    expect(recordedStatements).toHaveLength(1);
    expect(recordedStatements[0].sql).not.toContain('json_each');
    expect(recordedStatements[0].sql).toContain('"messageStoreRecordsTags"."valueNumber" in (?, ?, ?, ?, ?)');
  });
});
