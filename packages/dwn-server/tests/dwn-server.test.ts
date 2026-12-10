import type { Dwn } from '@enbox/dwn-sdk-js';
import type { EventBus } from '../src/event-bus.js';

import { join } from 'node:path';
import { TestDataGenerator } from '@enbox/dwn-sdk-js';
import { tmpdir } from 'node:os';
import { WebSocket } from 'ws';

import { config } from '../src/config.js';
import { DwnServer } from '../src/dwn-server.js';
import { getDialectFromUrl } from '../src/storage.js';
import { getTestDwn } from './test-dwn.js';
import { InMemoryEventBus } from '../src/event-bus.js';
import { LocalNodePairingManager } from '../src/local-node-pairing.js';
import { createBunSqliteDatabase, SqliteDialect } from '@enbox/dwn-sql-store';
import { createHttpDwnRpcRequestBody, HTTP_DWN_RPC_MEDIA_TYPE } from '@enbox/dwn-clients';
import { describe, expect, it } from 'bun:test';
import { Kysely, sql } from 'kysely';
import { mkdtempSync, rmSync } from 'node:fs';
import { runServerMigrations, runServerMigrationsIfNeeded } from '../src/index.js';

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

  describe('serverless lifecycle hooks (migrations, shared dialect, process handlers, and EventBus flush)', () => {
    it('should export runServerMigrations and runServerMigrationsIfNeeded from the package entrypoint', () => {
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

    it('should skip startup server migrations when skipServerMigrations is true and reuse an injected serverDialect', async () => {
      ({ dwn } = await getTestDwn());
      const tempDir = mkdtempSync(join(tmpdir(), 'dwn-server-skip-mig-'));
      const dbPath = join(tempDir, 'server.sqlite');
      const sharedDialect = getDialectFromUrl(new URL(`sqlite://${dbPath}`));
      const db = new Kysely<Record<string, unknown>>({ dialect: sharedDialect });

      const unmigratedServer = new DwnServer({
        dwn,
        serverDialect        : sharedDialect,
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

        // Once the external migration job applies migrations to the shared dialect, startup succeeds.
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

    it('should await eventBus.flush() only on mutating POST / requests, tolerate flush errors, and leave close to caller', async () => {
      ({ dwn } = await getTestDwn({ withEvents: true }));
      let flushCalls = 0;
      let shouldFailFlush = false;
      let closedByServer = false;
      const baseBus = new InMemoryEventBus();
      const customEventBus: EventBus = {
        open  : async (): Promise<void> => baseBus.open(),
        close : async (): Promise<void> => {
          closedByServer = true; await baseBus.close();
        },
        publish   : (wake): void => baseBus.publish(wake),
        subscribe : (listener): (() => void) => baseBus.subscribe(listener),
        flush     : async (): Promise<void> => {
          flushCalls += 1;
          await new Promise<void>((resolve): void => {
            setTimeout(resolve, 5);
          });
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
        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // 1. Read-only RecordsQuery must NOT wait on eventBus.flush().
        const { message: queryMessage } = await TestDataGenerator.generateRecordsQuery({ author: alice });
        const queryResponse = await fetch(`http://127.0.0.1:${server.httpServer.port}/`, {
          method  : 'POST',
          headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
          body    : createHttpDwnRpcRequestBody({
            jsonrpc : '2.0',
            id      : 'flush-query-1',
            method  : 'dwn.processMessage',
            params  : { target: alice.did, message: queryMessage },
          }) as BodyInit,
        });
        expect(queryResponse.status).toBe(200);
        expect(flushCalls).toBe(0);

        // 2. Mutating RecordsWrite must await eventBus.flush() before responding.
        const { message: writeMessage, dataStream } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : new TextEncoder().encode('hello flush'),
        });
        const writeResponse = await fetch(`http://127.0.0.1:${server.httpServer.port}/`, {
          method  : 'POST',
          headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
          body    : createHttpDwnRpcRequestBody({
            jsonrpc : '2.0',
            id      : 'flush-write-1',
            method  : 'dwn.processMessage',
            params  : { target: alice.did, message: writeMessage },
          }, dataStream) as BodyInit,
        });
        expect(writeResponse.status).toBe(200);
        expect(flushCalls).toBe(1);

        // 3. A best-effort flush rejection must not fail an already-committed HTTP write.
        shouldFailFlush = true;
        const { message: write2, dataStream: dataStream2 } = await TestDataGenerator.generateRecordsWrite({
          author : alice,
          data   : new TextEncoder().encode('hello flush error'),
        });
        const write2Response = await fetch(`http://127.0.0.1:${server.httpServer.port}/`, {
          method  : 'POST',
          headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
          body    : createHttpDwnRpcRequestBody({
            jsonrpc : '2.0',
            id      : 'flush-write-2',
            method  : 'dwn.processMessage',
            params  : { target: alice.did, message: write2 },
          }, dataStream2) as BodyInit,
        });
        expect(write2Response.status).toBe(200);
        expect(flushCalls).toBe(2);

        // 4. A post-commit InternalError (HTTP 500) on a mutating request must still flush pending wakes.
        shouldFailFlush = false;
        const originalProcessMessage = dwn.processMessage.bind(dwn);
        dwn.processMessage = (async (...args: Parameters<Dwn['processMessage']>) => {
          customEventBus.publish({ tenant: args[0], seq: '999' });
          throw new Error('simulated post-commit failure');
        }) as Dwn['processMessage'];
        try {
          const { message: write3, dataStream: dataStream3 } = await TestDataGenerator.generateRecordsWrite({
            author : alice,
            data   : new TextEncoder().encode('post-commit fail'),
          });
          const fail500Res = await fetch(`http://127.0.0.1:${server.httpServer.port}/`, {
            method  : 'POST',
            headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE, connection: 'close' },
            body    : createHttpDwnRpcRequestBody({
              jsonrpc : '2.0',
              id      : 'flush-write-500',
              method  : 'dwn.processMessage',
              params  : { target: alice.did, message: write3 },
            }, dataStream3) as BodyInit,
          });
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

    it('should borrow an injected serverDialect without closing it on stop even with AdminApi enabled, and validate split SQL URLs when skipping migrations', async () => {
      ({ dwn } = await getTestDwn());
      const tempDir = mkdtempSync(join(tmpdir(), 'dwn-server-dialect-own-'));
      const dbPathA = join(tempDir, 'a.sqlite');
      const dbPathB = join(tempDir, 'b.sqlite');

      try {
        // 1. skipServerMigrations: true must still reject mismatched SQL registrationStoreUrl vs ttlCacheUrl.
        const splitServer = new DwnServer({
          dwn,
          skipServerMigrations : true,
          config               : {
            ...dwnServerConfig,
            registrationStoreUrl : `sqlite://${dbPathA}`,
            ttlCacheUrl          : `sqlite://${dbPathB}`,
          },
        });
        await expect(splitServer.start()).rejects.toThrow('DWN_TTL_CACHE_URL must point to the same database');

        // 2. With adminToken enabled, serverDialect is borrowed: one Driver is shared across
        // migrations + AuditLog + AdminPasskeyStore + ConnectServer and never destroyed by stop().
        // Retain a caller Kysely client backed by the SAME underlying handle across server.stop()
        // and verify queries continue to succeed before, during, and after shutdown.
        const sharedSqliteDb = createBunSqliteDatabase(dbPathA);
        const baseDialect = new SqliteDialect({
          database: async (): Promise<typeof sharedSqliteDb> => sharedSqliteDb,
        });
        const callerDb = new Kysely<Record<string, unknown>>({ dialect: baseDialect });
        try {
          const beforeStart = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(callerDb);
          expect(beforeStart.rows[0].ok).toBe(1);

          let createDriverCalls = 0;
          let destroyCalls = 0;
          const trackedDialect = new Proxy(baseDialect, {
            get(target, prop): unknown {
              if (prop === 'createDriver') {
                return () => {
                  createDriverCalls += 1;
                  const realDriver = target.createDriver();
                  return new Proxy(realDriver, {
                    get(dTarget, dProp): unknown {
                      if (dProp === 'destroy') {
                        return async (): Promise<void> => {
                          destroyCalls += 1;
                          return dTarget.destroy();
                        };
                      }
                      const v = Reflect.get(dTarget, dProp, dTarget);
                      return typeof v === 'function' ? v.bind(dTarget) : v;
                    },
                  });
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });

          const adminServer = new DwnServer({
            dwn,
            serverDialect : trackedDialect,
            config        : {
              ...dwnServerConfig,
              adminToken           : 'test-admin-token',
              registrationStoreUrl : `sqlite://${dbPathA}`,
              ttlCacheUrl          : `sqlite://${dbPathA}`,
            },
          });
          await adminServer.start();
          expect(createDriverCalls).toBe(1);

          const duringRun = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(callerDb);
          expect(duringRun.rows[0].ok).toBe(1);

          await adminServer.stop();
          expect(destroyCalls).toBe(0);

          // The SAME retained caller client must remain open and queryable after DwnServer.stop().
          const afterStop = await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type='table' AND name='adminAuditLog'`.execute(callerDb);
          expect(afterStop.rows).toHaveLength(1);
        } finally {
          await callerDb.destroy();
        }

        // 3. When NO external serverDialect is injected, DwnServer owns the internally
        // resolved dialect and must destroy its shared Driver exactly once on stop().
        const dbPathOwned = join(tempDir, 'owned.sqlite');
        const { dwn: ownedTestDwn } = await getTestDwn();
        let ownedCreateDriverCalls = 0;
        let ownedDestroyCalls = 0;
        const originalCreateDriver = SqliteDialect.prototype.createDriver;
        SqliteDialect.prototype.createDriver = function wrappedCreateDriver(
          this: SqliteDialect,
          ...args: Parameters<SqliteDialect['createDriver']>
        ): ReturnType<SqliteDialect['createDriver']> {
          ownedCreateDriverCalls += 1;
          const realDriver = originalCreateDriver.apply(this, args);
          return new Proxy(realDriver, {
            get(dTarget, dProp): unknown {
              if (dProp === 'destroy') {
                return async (): Promise<void> => {
                  ownedDestroyCalls += 1;
                  return dTarget.destroy();
                };
              }
              const v = Reflect.get(dTarget, dProp, dTarget);
              return typeof v === 'function' ? v.bind(dTarget) : v;
            },
          });
        };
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
          expect(ownedCreateDriverCalls).toBe(1);
          expect(ownedDestroyCalls).toBe(0);
          await ownedServer.stop();
          expect(ownedDestroyCalls).toBe(1);
        } finally {
          SqliteDialect.prototype.createDriver = originalCreateDriver;
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
