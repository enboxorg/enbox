import type { DwnDatabaseType } from '../src/types.js';
import type { Filter } from '@enbox/dwn-sdk-js';

import { createBunSqliteDatabase } from '../src/dialect/bun-sqlite-adapter.js';
import { filterSelectQuery } from '../src/utils/filter.js';
import { Kysely } from 'kysely';
import { SqliteDialect } from '../src/dialect/sqlite-dialect.js';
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
      .addColumn('module', 'varchar(200)')
      .addColumn('modulePath', 'varchar(200)')
      .addColumn('schema', 'varchar(200)')
      .addColumn('author', 'varchar(255)')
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
    module?: string;
    schema?: string;
    author?: string;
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
        module              : values.module ?? null,
        schema              : values.schema ?? null,
        author              : values.author ?? null,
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
  });
});
