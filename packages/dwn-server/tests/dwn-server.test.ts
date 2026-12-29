import type { Dialect } from '@enbox/dwn-sql-store';
import type { Dwn } from '@enbox/dwn-sdk-js';
import type { EventBus } from '../src/event-bus.js';

import { join } from 'node:path';
import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';

import { config } from '../src/config.js';
import { DwnServer } from '../src/dwn-server.js';
import { getDialectFromUrl } from '../src/storage.js';
import { getTestDwn } from './test-dwn.js';
import { InMemoryEventBus } from '../src/event-bus.js';
import { LocalNodePairingManager } from '../src/local-node-pairing.js';
import { WebhookManager } from '../src/admin/webhook-manager.js';
import { createBunSqliteDatabase, SqliteDialect } from '@enbox/dwn-sql-store';
import { createHttpDwnRpcRequestBody, HTTP_DWN_RPC_MEDIA_TYPE, JsonRpcErrorCodes } from '@enbox/dwn-clients';
import { createServerDatabase, runServerMigrations, runServerMigrationsIfNeeded } from '../src/index.js';
import { describe, expect, it, spyOn } from 'bun:test';
import { Kysely, sql, SqliteDriver } from 'kysely';
import { mkdtempSync, rmSync } from 'node:fs';

async function waitForWebSocketOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout((): void => reject(new Error('WebSocket open timeout')), 3000);
    socket.onopen = (): void => {
      clearTimeout(timeout);
      resolve();
    };
    socket.onerror = (error): void => {
      clearTimeout(timeout);
      reject(error);
    };
  });
}

async function waitForWebSocketClose(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout((): void => reject(new Error('WebSocket close timeout')), 3000);
    socket.onclose = (): void => {
      clearTimeout(timeout);
      resolve();
    };
    socket.onerror = (error): void => {
      clearTimeout(timeout);
      reject(error);
    };
  });
}

describe('DwnServer', () => {
  const dwnServerConfig = { ...config, port: 0 };
  let dwn: Dwn;

  it('starts with injected dwn', async () => {
    ({ dwn } = await getTestDwn());

    const dwnServer = new DwnServer({ config: dwnServerConfig, dwn });
    await dwnServer.start();

    const port = dwnServer.httpServer.port;
    expect(typeof port).toBe('number');

    await dwnServer.stop();
  });

  describe('webSocketSupport config', () => {
    it('should start without websocket support if disabled', async () => {
      ({ dwn } = await getTestDwn({ withEvents: true }));
      const withoutSocketServer = new DwnServer({
        dwn,
        config: {
          ...dwnServerConfig,
          webSocketSupport: false,
        }
      });

      await withoutSocketServer.start();
      expect(typeof withoutSocketServer.httpServer.port).toBe('number');

      await withoutSocketServer.stop();
      console.log('server Stop');
    });

    it('should start with websocket support if enabled', async () => {
      ({ dwn } = await getTestDwn({ withEvents: true }));
      const withSocketServer = new DwnServer({
        dwn,
        config: {
          ...dwnServerConfig,
          webSocketSupport: true,
        }
      });

      await withSocketServer.start();
      // With Bun, WebSocket support is built into the same server — no separate wsServer object.
      expect(typeof withSocketServer.httpServer.port).toBe('number');

      await withSocketServer.stop();
      console.log('server Stop');
    });
  });

  describe('local node profile', () => {
    it('should expose the injected local node pairing manager', async () => {
      ({ dwn } = await getTestDwn());
      const localNodePairingManager = new LocalNodePairingManager();
      const server = new DwnServer({
        dwn,
        localNodePairingManager,
        config: {
          ...dwnServerConfig,
          hostname                : '127.0.0.1',
          localNodeProfileEnabled : true,
        }
      });

      try {
        await server.start();
        expect(server.localNodePairingManager).toBe(localNodePairingManager);
      } finally {
        await server.stop();
      }
    });

    it('should reject non-loopback bind hostnames', async () => {
      ({ dwn } = await getTestDwn());
      const server = new DwnServer({
        dwn,
        config: {
          ...dwnServerConfig,
          hostname                : '0.0.0.0',
          localNodeProfileEnabled : true,
        }
      });

      try {
        await expect(server.start()).rejects.toThrow('DwnServer local node profile requires a loopback bind hostname.');
      } finally {
        await dwn.close();
      }
    });

    it('should close live WebSocket connections when a local-node pairing token is revoked', async () => {
      ({ dwn } = await getTestDwn({ withEvents: true }));
      const localNodePairingManager = new LocalNodePairingManager();
      const token = localNodePairingManager.createSession('https://paired.example');
      const server = new DwnServer({
        dwn,
        localNodePairingManager,
        config: {
          ...dwnServerConfig,
          hostname                : '127.0.0.1',
          localNodeProfileEnabled : true,
          webSocketSupport        : true,
        }
      });

      try {
        await server.start();
        const socket = new WebSocket(`ws://127.0.0.1:${server.httpServer.port}?localNodeToken=${token}`, {
          headers: { Origin: 'https://paired.example' },
        });

        await waitForWebSocketOpen(socket);
        const closed = waitForWebSocketClose(socket);

        expect(await server.revokeLocalNodePairingToken(token)).toBe(true);
        await closed;
        expect(localNodePairingManager.validateSession('https://paired.example', token)).toBe(false);
      } finally {
        await server.stop();
      }
    });
  });

  describe('serverless lifecycle hooks (migrations, shared database, process handlers, and EventBus flush)', () => {
    it('should export server database and migration helpers from the package entrypoint', () => {
      expect(typeof createServerDatabase).toBe('function');
      expect(typeof runServerMigrations).toBe('function');
      expect(typeof runServerMigrationsIfNeeded).toBe('function');
    });

    it('should skip process signal registration when registerProcessHandlers is false', async () => {
      ({ dwn } = await getTestDwn());
      const sigtermBefore = process.listenerCount('SIGTERM');
      const sigintBefore = process.listenerCount('SIGINT');
      const server = new DwnServer({
        dwn,
        config                  : dwnServerConfig,
        registerProcessHandlers : false,
      });

      try {
        await server.start();
        expect(server.processHandlers).toBeUndefined();
        expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
        expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
      } finally {
        await server.stop();
      }

      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    });

    it('should skip startup server migrations when skipServerMigrations is true and reuse an injected serverDatabase', async () => {
      ({ dwn } = await getTestDwn());
      const tempDir = mkdtempSync(join(tmpdir(), 'dwn-server-skip-mig-'));
      const dbPath = join(tempDir, 'server.sqlite');
      const sharedDialect = getDialectFromUrl(new URL(`sqlite://${dbPath}`));
      const db = new Kysely<Record<string, unknown>>({ dialect: sharedDialect });

      const unmigratedServer = new DwnServer({
        dwn,
        serverDatabase       : { db, dialect: sharedDialect },
        skipServerMigrations : true,
        config               : {
          ...dwnServerConfig,
          ttlCacheUrl          : `sqlite://${dbPath}`,
          registrationStoreUrl : `sqlite://${dbPath}`,
        },
      });

      try {
        // Without external migration, startup fails fast on missing schema — proving zero DDL ran.
        await expect(unmigratedServer.start()).rejects.toThrow('Run server migrations before starting');
        const before = await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type='table' AND name='dwn_server_migration'`.execute(db);
        expect(before.rows).toHaveLength(0);

        // Once the external migration job applies migrations to the shared database, startup succeeds.
        const applied = await runServerMigrations(db, sharedDialect);
        expect(applied.length).toBeGreaterThan(0);

        await unmigratedServer.start();
        expect(typeof unmigratedServer.httpServer.port).toBe('number');
      } finally {
        await unmigratedServer.stop();
        await db.destroy();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should await eventBus.flush() before responding on mutating HTTP RPCs (including subscribe & HTTP 500), tolerate flush errors, and leave close to caller', async () => {
      ({ dwn } = await getTestDwn({ withEvents: true }));
      let flushCalls = 0;
      let shouldFailFlush = false;
      let closedByServer = false;
      let activeFlushBarrier: { markStarted: () => void; release: Promise<void> } | undefined;

      const armFlushBarrier = (): { started: Promise<void>; release: () => void } => {
        let markStarted!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve): void => {
          markStarted = resolve;
        });
        const releasePromise = new Promise<void>((resolve): void => {
          release = resolve;
        });
        activeFlushBarrier = { markStarted, release: releasePromise };
        return { started, release };
      };

      const isStillPending = async (promise: Promise<unknown>): Promise<boolean> => {
        const sentinel = Symbol('pending');
        const winner = await Promise.race([
          promise,
          new Promise<symbol>((resolve): void => {
            setTimeout((): void => resolve(sentinel), 30);
          }),
        ]);
        return winner === sentinel;
      };

      const baseBus = new InMemoryEventBus();
      const customEventBus: EventBus = {
        open  : async (): Promise<void> => baseBus.open(),
        close : async (): Promise<void> => {
          closedByServer = true;
          await baseBus.close();
        },
        publish   : (wake): void => baseBus.publish(wake),
        subscribe : (listener): (() => void) => baseBus.subscribe(listener),
        flush     : async (): Promise<void> => {
          flushCalls += 1;
          const barrier = activeFlushBarrier;
          activeFlushBarrier = undefined;
          if (barrier !== undefined) {
            barrier.markStarted();
            await barrier.release;
          }
          if (shouldFailFlush) {
            throw new Error('simulated pubsub flush timeout');
          }
        },
      };

      const server = new DwnServer({
        dwn,
        eventBus : customEventBus,
        config   : dwnServerConfig,
      });

      try {
        await server.start();
        const url = `http://127.0.0.1:${server.httpServer.port}/`;
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        const postRpc = (
          method: string,
          id: string,
          message: unknown,
          dataStream?: ReadableStream<Uint8Array>,
          extraHeaders?: Record<string, string>,
        ): Promise<Response> => fetch(url, {
          method  : 'POST',
          headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE, ...extraHeaders },
          body    : createHttpDwnRpcRequestBody({
            jsonrpc : '2.0',
            id,
            method,
            params  : { target: alice.did, message },
          }, dataStream) as BodyInit,
        });

        // 1. Read-only RecordsQuery must NOT call eventBus.flush().
        const { message: queryMessage } = await TestDataGenerator.generateRecordsQuery({ author: alice });
        const queryResponse = await postRpc('dwn.processMessage', 'flush-query-1', queryMessage);
        expect(queryResponse.status).toBe(200);
        expect(flushCalls).toBe(0);

        // 2. Mutating dwn.processMessage must AWAIT flush() before responding.
        const write1Barrier = armFlushBarrier();
        const { message: writeMessage, dataStream } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : new TextEncoder().encode('hello flush'),
        });
        const write1Promise = postRpc('dwn.processMessage', 'flush-write-1', writeMessage, dataStream);
        await write1Barrier.started;
        expect(await isStillPending(write1Promise)).toBe(true);
        write1Barrier.release();
        const write1Response = await write1Promise;
        expect(write1Response.status).toBe(200);
        expect(flushCalls).toBe(1);

        // 3. HTTP rpc.subscribe.dwn.processMessage must be rejected with -32600 without calling flush().
        const { message: subWriteMessage, dataStream: subDataStream } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : new TextEncoder().encode('hello subscribe reject'),
        });
        const subWriteResponse = await postRpc('rpc.subscribe.dwn.processMessage', 'flush-sub-write-1', subWriteMessage, subDataStream);
        expect(subWriteResponse.status).toBe(400);
        const subWriteBody = await subWriteResponse.json() as { id: string; error: { code: number } };
        expect(subWriteBody.id).toBe('flush-sub-write-1');
        expect(subWriteBody.error.code).toBe(JsonRpcErrorCodes.InvalidRequest);
        expect(flushCalls).toBe(1);

        // 4. A best-effort flush rejection must not fail an already-committed HTTP write.
        shouldFailFlush = true;
        const { message: write2, dataStream: dataStream2 } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : new TextEncoder().encode('hello flush error'),
        });
        const write2Response = await postRpc('dwn.processMessage', 'flush-write-2', write2, dataStream2);
        expect(write2Response.status).toBe(200);
        expect(flushCalls).toBe(2);

        // 5. A post-commit InternalError (HTTP 500) on a mutating request must await flush() before returning 500.
        shouldFailFlush = false;
        const originalProcessMessage = dwn.processMessage.bind(dwn);
        dwn.processMessage = (async (...args: Parameters<Dwn['processMessage']>) => {
          customEventBus.publish({ tenant: args[0], seq: '999' });
          throw new Error('simulated post-commit failure');
        }) as Dwn['processMessage'];
        try {
          const fail500Barrier = armFlushBarrier();
          const { message: write3, dataStream: dataStream3 } = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : new TextEncoder().encode('post-commit fail'),
          });
          const fail500Promise = postRpc('dwn.processMessage', 'flush-write-500', write3, dataStream3, { connection: 'close' });
          await fail500Barrier.started;
          expect(await isStillPending(fail500Promise)).toBe(true);
          fail500Barrier.release();
          const fail500Res = await fail500Promise;
          expect(fail500Res.status).toBe(500);
          expect(flushCalls).toBe(3);
        } finally {
          dwn.processMessage = originalProcessMessage;
        }
      } finally {
        await server.stop();
      }

      expect(closedByServer).toBe(false);
    });

    it('should reject conflicting SQL URLs even when skipServerMigrations is true or serverDatabase is injected', async () => {
      ({ dwn } = await getTestDwn());
      const tempDir = mkdtempSync(join(tmpdir(), 'dwn-server-split-url-'));
      const dbPathA = join(tempDir, 'a.sqlite');
      const dbPathB = join(tempDir, 'b.sqlite');
      const dialect = getDialectFromUrl(new URL(`sqlite://${dbPathA}`));
      const db = new Kysely<Record<string, unknown>>({ dialect });

      try {
        const splitSkipServer = new DwnServer({
          dwn,
          skipServerMigrations : true,
          config               : {
            ...dwnServerConfig,
            registrationStoreUrl : `sqlite://${dbPathA}`,
            ttlCacheUrl          : `sqlite://${dbPathB}`,
          },
        });
        await expect(splitSkipServer.start()).rejects.toThrow('DWN_TTL_CACHE_URL must point to the same database');

        const splitInjectedServer = new DwnServer({
          dwn,
          serverDatabase : { db, dialect },
          config         : {
            ...dwnServerConfig,
            registrationStoreUrl : `sqlite://${dbPathA}`,
            ttlCacheUrl          : `sqlite://${dbPathB}`,
          },
        });
        await expect(splitInjectedServer.start()).rejects.toThrow('DWN_TTL_CACHE_URL must point to the same database');
      } finally {
        await db.destroy();
        await dwn.close();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should borrow a caller-owned factory-backed serverDatabase with zero extra drivers and close only server-owned databases on stop', async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'dwn-server-db-own-'));
      const dbPathA = join(tempDir, 'borrowed.sqlite');
      const dbPathOwned = join(tempDir, 'owned.sqlite');

      try {
        // 1. Caller-owned factory-backed SQLite dialect (each driver opens its own file handle).
        // Passing serverDatabase to DwnServer with adminToken must create 0 extra drivers and
        // leave the caller's Kysely handle open and queryable after server.stop().
        ({ dwn } = await getTestDwn());
        let driversInitialized = 0;
        let driversDestroyed = 0;
        const rawFactoryDialect = new SqliteDialect({
          database: async (): Promise<ReturnType<typeof createBunSqliteDatabase>> => createBunSqliteDatabase(dbPathA),
        });
        const countingDialect: Dialect = Object.assign(
          Object.create(Object.getPrototypeOf(rawFactoryDialect)),
          rawFactoryDialect,
          {
            createDriver(): ReturnType<Dialect['createDriver']> {
              const inner = rawFactoryDialect.createDriver();
              return {
                init: async (): Promise<void> => {
                  driversInitialized += 1;
                  await inner.init();
                },
                acquireConnection   : () => inner.acquireConnection(),
                beginTransaction    : (conn, settings) => inner.beginTransaction(conn, settings),
                commitTransaction   : (conn) => inner.commitTransaction(conn),
                rollbackTransaction : (conn) => inner.rollbackTransaction(conn),
                releaseConnection   : (conn) => inner.releaseConnection(conn),
                destroy             : async (): Promise<void> => {
                  driversDestroyed += 1;
                  await inner.destroy();
                },
              };
            },
          },
        );

        const callerDb = new Kysely<Record<string, unknown>>({ dialect: countingDialect });
        try {
          const beforeStart = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(callerDb);
          expect(beforeStart.rows[0].ok).toBe(1);
          expect(driversInitialized).toBe(1);
          expect(driversDestroyed).toBe(0);

          const adminServer = new DwnServer({
            dwn,
            serverDatabase : { db: callerDb, dialect: countingDialect },
            config         : {
              ...dwnServerConfig,
              adminToken           : 'test-admin-token',
              registrationStoreUrl : `sqlite://${dbPathA}`,
              ttlCacheUrl          : `sqlite://${dbPathA}`,
            },
          });
          await adminServer.start();
          // Migrations + AuditLog + WebhookManager + AdminPasskeyStore + SqlTtlCache all borrowed callerDb.
          expect(driversInitialized).toBe(1);
          expect(driversDestroyed).toBe(0);

          const duringRun = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(callerDb);
          expect(duringRun.rows[0].ok).toBe(1);

          await adminServer.stop();
          expect(driversInitialized).toBe(1);
          expect(driversDestroyed).toBe(0);

          // Caller handle remains open and queryable after DwnServer.stop().
          const afterStop = await sql<{ action: string }>`SELECT action FROM adminAuditLog ORDER BY id ASC`.execute(callerDb);
          expect(afterStop.rows.map((r): string => r.action)).toEqual(['server.start', 'server.stop']);
        } finally {
          await callerDb.destroy();
        }
        expect(driversDestroyed).toBe(1);

        // 2. When NO external serverDatabase is injected, DwnServer owns one SQL database
        // handle shared across migrations/admin/TTL cache and destroys it once on stop().
        const { dwn: ownedTestDwn } = await getTestDwn();
        const initializedDrivers = new Set<SqliteDriver>();
        const destroyedDrivers = new Set<SqliteDriver>();
        const realInit = SqliteDriver.prototype.init;
        const realDestroy = SqliteDriver.prototype.destroy;
        const initSpy = spyOn(SqliteDriver.prototype, 'init').mockImplementation(function (this: SqliteDriver): Promise<void> {
          initializedDrivers.add(this);
          return realInit.call(this);
        });
        const destroySpy = spyOn(SqliteDriver.prototype, 'destroy').mockImplementation(function (this: SqliteDriver): Promise<void> {
          destroyedDrivers.add(this);
          return realDestroy.call(this);
        });
        try {
          const ownedServer = new DwnServer({
            dwn    : ownedTestDwn,
            config : {
              ...dwnServerConfig,
              adminToken           : 'test-admin-token',
              registrationStoreUrl : `sqlite://${dbPathOwned}`,
              ttlCacheUrl          : `sqlite://${dbPathOwned}`,
            },
          });
          await ownedServer.start();
          expect(initializedDrivers.size).toBe(1);
          const [ownedDriver] = initializedDrivers;
          expect(destroyedDrivers.has(ownedDriver)).toBe(false);
          await ownedServer.stop();
          expect(destroyedDrivers.has(ownedDriver)).toBe(true);
        } finally {
          initSpy.mockRestore();
          destroySpy.mockRestore();
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should unwind all initialized timers and close the server-owned database when HTTP bind fails', async () => {
      ({ dwn } = await getTestDwn());
      const tempDir = mkdtempSync(join(tmpdir(), 'dwn-server-unwind-'));
      const dbPath = join(tempDir, 'unwind.sqlite');

      // Occupy an ephemeral loopback port so HttpApi.start() fails after services & timers initialize.
      const blocker = Bun.serve({
        hostname : '127.0.0.1',
        port     : 0,
        fetch    : (): Response => new Response('occupied'),
      });

      const createdTimers: ReturnType<typeof setInterval>[] = [];
      const activeTimers = new Set<ReturnType<typeof setInterval>>();
      const realSetInterval = globalThis.setInterval.bind(globalThis);
      const realClearInterval = globalThis.clearInterval.bind(globalThis);
      const setIntervalSpy = spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
        const handle = realSetInterval(...args);
        createdTimers.push(handle);
        activeTimers.add(handle);
        return handle;
      }) as typeof setInterval);
      const clearIntervalSpy = spyOn(globalThis, 'clearInterval').mockImplementation(((handle?: ReturnType<typeof setInterval>) => {
        if (handle !== undefined) {
          activeTimers.delete(handle);
        }
        return realClearInterval(handle);
      }) as typeof clearInterval);
      const destroySpy = spyOn(SqliteDriver.prototype, 'destroy');

      try {
        const failingServer = new DwnServer({
          dwn,
          registerProcessHandlers : false,
          config                  : {
            ...dwnServerConfig,
            hostname                         : '127.0.0.1',
            port                             : blocker.port,
            adminToken                       : 'test-admin-token',
            auditLogMaxAgeDays               : 7,
            rateLimitRequestsPerSecond       : 10,
            rateLimitBurst                   : 20,
            rateLimitTenantRequestsPerSecond : 10,
            rateLimitTenantBurst             : 20,
            registrationStoreUrl             : `sqlite://${dbPath}`,
            ttlCacheUrl                      : `sqlite://${dbPath}`,
          },
        });

        await expect(failingServer.start()).rejects.toThrow();

        // At least 4 interval timers were created (IP limiter, tenant limiter, AuditLog retention, SqlTtlCache cleanup)
        // and EVERY one was cleared during startup-failure unwind before the owned database was destroyed.
        expect(createdTimers.length).toBeGreaterThanOrEqual(4);
        expect(activeTimers.size).toBe(0);
        expect(destroySpy).toHaveBeenCalledTimes(1);
      } finally {
        for (const handle of activeTimers) {
          realClearInterval(handle);
        }
        setIntervalSpy.mockRestore();
        clearIntervalSpy.mockRestore();
        destroySpy.mockRestore();
        blocker.stop(true);
        await dwn.close();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should still stop HTTP and destroy the server-owned database when dwn.close() throws during stop()', async () => {
      ({ dwn } = await getTestDwn());
      const tempDir = mkdtempSync(join(tmpdir(), 'dwn-server-stop-err-'));
      const dbPath = join(tempDir, 'stop-err.sqlite');
      const initializedDrivers = new Set<SqliteDriver>();
      const destroyedDrivers = new Set<SqliteDriver>();
      const realInit = SqliteDriver.prototype.init;
      const realDestroy = SqliteDriver.prototype.destroy;
      const initSpy = spyOn(SqliteDriver.prototype, 'init').mockImplementation(function (this: SqliteDriver): Promise<void> {
        initializedDrivers.add(this);
        return realInit.call(this);
      });
      const destroySpy = spyOn(SqliteDriver.prototype, 'destroy').mockImplementation(function (this: SqliteDriver): Promise<void> {
        destroyedDrivers.add(this);
        return realDestroy.call(this);
      });

      const originalClose = dwn.close.bind(dwn);
      try {
        const server = new DwnServer({
          dwn,
          registerProcessHandlers : false,
          config                  : {
            ...dwnServerConfig,
            hostname             : '127.0.0.1',
            registrationStoreUrl : `sqlite://${dbPath}`,
            ttlCacheUrl          : `sqlite://${dbPath}`,
          },
        });
        await server.start();
        const port = server.httpServer.port!;
        expect(initializedDrivers.size).toBe(1);
        const [ownedDriver] = initializedDrivers;
        expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);

        dwn.close = async (): Promise<void> => {
          throw new Error('transient dwn close error');
        };

        await expect(server.stop()).rejects.toThrow('transient dwn close error');

        // HTTP listener and server-owned database must both be torn down despite dwn.close() throwing.
        await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
        expect(destroyedDrivers.has(ownedDriver)).toBe(true);
      } finally {
        initSpy.mockRestore();
        destroySpy.mockRestore();
        dwn.close = originalClose;
        await originalClose();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should borrow a cross-module Kysely instance cleanly and preserve it across WebhookManager.close()', async () => {
      ({ dwn } = await getTestDwn());
      const tempDir = mkdtempSync(join(tmpdir(), 'dwn-server-foreign-kysely-'));
      const dbPath = join(tempDir, 'foreign.sqlite');

      const dialect = new SqliteDialect({
        database: async (): Promise<ReturnType<typeof createBunSqliteDatabase>> => createBunSqliteDatabase(dbPath),
      });
      const underlyingDb = new Kysely<Record<string, unknown>>({ dialect });
      // Wrap with a foreign prototype so `instanceof Kysely` is false (simulating
      // a second installed copy of ESM-only `kysely` in another node_modules tree).
      const foreignDb = new Proxy(underlyingDb, {
        get(target, prop): unknown {
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
        getPrototypeOf(): object {
          return Object.prototype;
        },
      });

      try {
        // Confirm distinct prototype identity so this test exercises the non-instanceof path.
        expect(foreignDb).not.toBeInstanceOf(Kysely);

        const server = new DwnServer({
          dwn,
          registerProcessHandlers : false,
          serverDatabase          : { db: foreignDb, dialect },
          config                  : {
            ...dwnServerConfig,
            adminToken           : 'test-admin-token',
            registrationStoreUrl : `sqlite://${dbPath}`,
            ttlCacheUrl          : `sqlite://${dbPath}`,
          },
        });
        await server.start();
        await server.stop();

        // WebhookManager.close() must NOT destroy a borrowed Kysely instance.
        const borrowedWebhooks = await WebhookManager.create(foreignDb);
        await borrowedWebhooks.close();
        const afterBorrowedClose = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(foreignDb);
        expect(afterBorrowedClose.rows[0].ok).toBe(1);

        // WebhookManager.close() MUST destroy its own Kysely when constructed from a Dialect.
        const ownedWebhooks = await WebhookManager.create(dialect);
        await ownedWebhooks.close();
      } finally {
        await underlyingDb.destroy();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
