import type { Dwn } from '@enbox/dwn-sdk-js';
import type { EventBus } from '../src/event-bus.js';

import sinon from 'sinon';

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
import { afterEach, describe, expect, it } from 'bun:test';
import { createHttpDwnRpcRequestBody, HTTP_DWN_RPC_MEDIA_TYPE } from '@enbox/dwn-clients';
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

  describe('serverless lifecycle hooks (migrations, shared dialect, and EventBus flush)', () => {
    afterEach((): void => {
      sinon.restore();
    });

    it('should export runServerMigrations and runServerMigrationsIfNeeded from the package entrypoint', () => {
      expect(typeof runServerMigrations).toBe('function');
      expect(typeof runServerMigrationsIfNeeded).toBe('function');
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

    it('should await eventBus.flush() before returning POST / responses and leave external eventBus lifecycle to caller', async () => {
      ({ dwn } = await getTestDwn({ withEvents: true }));
      let flushed = false;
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
          await new Promise<void>((resolve): void => {
            setTimeout(resolve, 5);
          });
          flushed = true;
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
        const { message } = await TestDataGenerator.generateRecordsQuery({ author: alice });
        const body = createHttpDwnRpcRequestBody({
          jsonrpc : '2.0',
          id      : 'flush-test-1',
          method  : 'dwn.processMessage',
          params  : { target: alice.did, message },
        });
        const response = await fetch(`http://127.0.0.1:${server.httpServer.port}/`, {
          method  : 'POST',
          headers : { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE },
          body    : body as BodyInit,
        });

        expect(response.status).toBe(200);
        expect(flushed).toBe(true);
      } finally {
        await server.stop();
      }

      expect(closedByServer).toBe(false);
    });
  });
});
