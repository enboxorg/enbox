import type { Dwn } from '@enbox/dwn-sdk-js';
import type { ServerWebSocket } from 'bun';

import type { ActivityLog } from './admin/activity-log.js';
import type { AdminStore } from './admin/admin-store.js';
import type { ConnectionManager } from './connection/connection-manager.js';
import type { DwnServerConfig } from './config.js';
import type { MessageProcessedHook } from './message-processed-hook.js';
import type { RateLimiter } from './rate-limiter.js';
import type { RegistrationStore } from './registration/registration-store.js';
import type { WritePolicyGate } from './extension-hooks.js';
import type { HttpApi, WsData } from './http-api.js';

import { InMemoryConnectionManager } from './connection/connection-manager.js';

export type WsApiOptions = {
  activityLog? : ActivityLog;
  adminStore? : AdminStore;
  config? : DwnServerConfig;
  connectionManager? : ConnectionManager;
  maxInFlight? : number;
  messageProcessedHooks? : MessageProcessedHook[];
  registrationStore? : RegistrationStore;
  tenantRateLimiter? : RateLimiter;
  writePolicyGate? : WritePolicyGate;
};

export class WsApi {
  dwn: Dwn;
  readonly #connectionManager: ConnectionManager;

  constructor(httpApi: HttpApi, dwn: Dwn, options: WsApiOptions = {}) {
    const config = options.config ?? httpApi.config;

    this.dwn = dwn;
    this.#connectionManager = options.connectionManager ||
      new InMemoryConnectionManager(
        dwn, new Map(), options.maxInFlight ?? config.maxInFlight, options.activityLog,
        options.adminStore ?? httpApi.adminStore,
        options.registrationStore ?? httpApi.registrationStore,
        config,
        options.tenantRateLimiter ?? httpApi.tenantRateLimiter,
        options.messageProcessedHooks ?? httpApi.messageProcessedHooks,
        options.writePolicyGate ?? httpApi.writePolicyGate,
      );

    // Wire up the WebSocket open event from Bun.serve() to the connection manager.
    httpApi.onWebSocketConnection = (ws: ServerWebSocket<WsData>): void => {
      this.#connectionManager.connect(ws);
    };
  }

  start(): void {
    // No additional setup needed — Bun.serve() handles WebSocket lifecycle.
  }

  /**
   * Returns the connection manager. Used by the admin API for connection introspection.
   */
  get connectionManager(): ConnectionManager {
    return this.#connectionManager;
  }

  /**
   * Closes live local-node WebSocket connections authenticated by the given pairing token.
   */
  async closeLocalNodeConnectionsByToken(token: string): Promise<number> {
    return this.#connectionManager.closeLocalNodeConnectionsByToken(token);
  }

  async close(): Promise<void> {
    await this.#connectionManager.closeAll();
  }
}
