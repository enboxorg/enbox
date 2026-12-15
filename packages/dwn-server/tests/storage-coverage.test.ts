import type { DwnServerConfig } from '../src/config.js';

import sinon from 'sinon';

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';

import { config } from '../src/config.js';
import { InMemoryEventBus } from '../src/event-bus.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { DataStream, DurableEventLog, Dwn, DwnConstant, Jws, RecordsRead, TestDataGenerator, Time } from '@enbox/dwn-sdk-js';
import { getDialectFromUrl, getDwnConfig } from '../src/storage.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function testConfig(overrides: Partial<DwnServerConfig> = {}): DwnServerConfig {
  return {
    ...config,
    messageStore       : 'sqlite://',
    dataStore          : 'sqlite://',
    resumableTaskStore : 'sqlite://',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('storage — coverage', () => {
  afterEach(() => {
    sinon.restore();
  });

  // -----------------------------------------------------------------------
  // getDialectFromUrl — additional branches
  // -----------------------------------------------------------------------

  describe('getDialectFromUrl()', () => {
    it('should create SQLite dialect with a host path', () => {
      const dialect = getDialectFromUrl(new URL('sqlite://testdata/some.db'));
      expect(dialect).toBeDefined();
    });

    it('should create SQLite in-memory dialect when no path is provided', () => {
      const dialect = getDialectFromUrl(new URL('sqlite://'));
      expect(dialect).toBeDefined();
    });

    it('should throw for an unknown module', () => {
      expect(() => getDialectFromUrl(new URL('ftp://localhost/data'))).toThrow('Unsupported database protocol');
    });
  });

  // -----------------------------------------------------------------------
  // getDwnConfig — SQL migrations and store creation branches
  // -----------------------------------------------------------------------

  describe('getDwnConfig()', () => {
    it('should create stores using sqlite backend and run migrations', async () => {
      const cfg = testConfig({
        dataStore          : 'sqlite://',
        messageStore       : 'sqlite://',
        resumableTaskStore : 'sqlite://',
      });

      const dwnConfig = await getDwnConfig(cfg, {});

      expect(dwnConfig.dataStore).toBeDefined();
      expect(dwnConfig.messageStore).toBeDefined();
      expect(dwnConfig.resumableTaskStore).toBeDefined();
    });

    it('should create stores using level backend', async () => {
      const cfg = testConfig({
        dataStore          : 'level://test-data-store',
        messageStore       : 'level://test-message-store',
        resumableTaskStore : 'level://test-task-store',
      });

      const dwnConfig = await getDwnConfig(cfg, {});

      expect(dwnConfig.dataStore).toBeDefined();
      expect(dwnConfig.messageStore).toBeDefined();
      expect(dwnConfig.resumableTaskStore).toBeDefined();
    });

    it('should create Level stores from an absolute file URL', async () => {
      const storageUrl = pathToFileURL(join(tmpdir(), 'enbox absolute level store')).href.replace('file:', 'level:');
      const cfg = testConfig({
        dataStore          : storageUrl,
        messageStore       : storageUrl,
        resumableTaskStore : storageUrl,
      });

      const dwnConfig = await getDwnConfig(cfg, {});

      expect(dwnConfig.dataStore).toBeDefined();
      expect(dwnConfig.messageStore).toBeDefined();
      expect(dwnConfig.resumableTaskStore).toBeDefined();
    });

    it('should throw for unknown storage module', async () => {
      const cfg = testConfig({
        dataStore          : 'redis://localhost:6379',
        messageStore       : 'sqlite://',
        resumableTaskStore : 'sqlite://',
      });

      await expect(getDwnConfig(cfg, {})).rejects.toThrow('Unknown storage protocol');
    });

    it('should load store from a file path (plugin loader)', async () => {
      // File-path-based stores go through PluginLoader.loadPlugin which
      // tries to dynamically import the path. We test that the file-path
      // detection works by passing a relative path that doesn't exist.
      const cfg = testConfig({
        dataStore: './nonexistent-plugin.js',
      });

      // This should fail during plugin loading, not during URL parsing.
      await expect(getDwnConfig(cfg, {})).rejects.toThrow();
    });

    it('should reject a file-based MessageStore missing the required replication contract', async () => {
      const cfg = testConfig({
        messageStore: '../tests/plugins/message-store-incomplete.js',
      });

      await expect(getDwnConfig(cfg, {})).rejects.toThrow(
        'missing required methods: completeData, logRead, logBounds, fingerprint, epoch',
      );
    });

    it('should skip SQL migrations for level:// backend', async () => {
      // level:// stores don't need SQL migrations — the function should
      // detect the non-SQL module and skip without error.
      const cfg = testConfig({
        dataStore          : 'level://migration-skip-data',
        messageStore       : 'level://migration-skip-msg',
        resumableTaskStore : 'level://migration-skip-task',
      });

      // Should not throw.
      const dwnConfig = await getDwnConfig(cfg, {});
      expect(dwnConfig.dataStore).toBeDefined();
    });

    it('should skip SQL migrations for file path configs', async () => {
      // When the dataStore config is a file path, runSqlMigrationsIfNeeded
      // returns early. We exercise this path by providing a file path for
      // dataStore but valid SQL for the other stores.
      const cfg = testConfig({
        dataStore: './some-plugin.js',
      });

      // Will fail at plugin load, but the migration skip path is exercised.
      await expect(getDwnConfig(cfg, {})).rejects.toThrow();
    });

    it('should pass through didResolver, tenantGate, and eventLog', async () => {
      const fakeTenantGate = { isTenant: sinon.stub() } as any;
      const fakeEventLog = { open: sinon.stub() } as any;
      const fakeDidResolver = { resolve: sinon.stub() } as any;

      const cfg = testConfig();

      const dwnConfig = await getDwnConfig(cfg, {
        didResolver : fakeDidResolver,
        tenantGate  : fakeTenantGate,
        eventLog    : fakeEventLog,
      });

      expect(dwnConfig.didResolver).toBe(fakeDidResolver);
      expect(dwnConfig.tenantGate).toBe(fakeTenantGate);
      expect(dwnConfig.eventLog).toBe(fakeEventLog);
    });

    it('should create a durable event log when an event bus is provided', async () => {
      const cfg = testConfig();
      const eventBus = new InMemoryEventBus();

      const dwnConfig = await getDwnConfig(cfg, {
        eventBus,
        enableEventLog: true,
      });

      expect(dwnConfig.eventLog).toBeInstanceOf(DurableEventLog);
    });

    it('should share the SQLite dialect across file-backed stores so external (>30 KiB) writes do not deadlock', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'dwn-server-sqlite-file-'));
      const sqliteUrl = `sqlite://${join(tmpDir, 'dwn.sqlite')}`;
      const cfg = testConfig({
        dataStore          : sqliteUrl,
        messageStore       : sqliteUrl,
        resumableTaskStore : sqliteUrl,
      });

      const dwnConfig = await getDwnConfig(cfg, {});
      const dwn = await Dwn.create(dwnConfig);
      try {
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        const payloadA = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 2048);
        const writeA = await TestDataGenerator.generateRecordsWrite({ author: alice, data: payloadA });
        const replyA = await dwn.processMessage(alice.did, writeA.message, { dataStream: DataStream.fromBytes(payloadA) });
        expect(replyA.status.code).toBe(202);

        await Time.minimalSleep();
        const payloadB = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 4096);
        const writeB = await TestDataGenerator.generateFromRecordsWrite({
          author        : alice,
          existingWrite : writeA.recordsWrite,
          data          : payloadB,
        });
        const replyB = await dwn.processMessage(alice.did, writeB.message, { dataStream: DataStream.fromBytes(payloadB) });
        expect(replyB.status.code).toBe(202);

        const read = await RecordsRead.create({
          signer : Jws.createSigner(alice),
          filter : { recordId: writeA.message.recordId },
        });
        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);
        expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(payloadB);
      } finally {
        await dwn.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // -----------------------------------------------------------------------
  // Shared Postgres dialect caching
  // -----------------------------------------------------------------------

  describe('Postgres dialect caching', () => {
    it('should create a PostgresDialect for postgres:// URL via getDialectFromUrl', () => {
      const dialect = getDialectFromUrl(new URL('postgres://user:pass@localhost:5432/testdb'));
      expect(dialect).toBeDefined();
    });

    it('should create a MysqlDialect for mysql:// URL', () => {
      const dialect = getDialectFromUrl(new URL('mysql://user:pass@localhost:3306/testdb'));
      expect(dialect).toBeDefined();
    });
  });

  // -----------------------------------------------------------------------
  // invalidStorageSchemeMessage
  // -----------------------------------------------------------------------

  describe('invalid storage scheme', () => {
    it('should include available backend types in error message', async () => {
      const cfg = testConfig({
        dataStore          : 'redis://localhost',
        messageStore       : 'sqlite://',
        resumableTaskStore : 'sqlite://',
      });

      try {
        await getDwnConfig(cfg, {});
        expect(true).toBe(false); // should not reach here
      } catch (e) {
        const msg = (e as Error).message ?? String(e);
        // The error message is a string from invalidStorageSchemeMessage.
        expect(msg).toContain('level');
        expect(msg).toContain('sqlite');
        expect(msg).toContain('mysql');
        expect(msg).toContain('postgres');
      }
    });
  });
});
