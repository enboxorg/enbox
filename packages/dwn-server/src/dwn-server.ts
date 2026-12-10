import type { Dialect } from '@enbox/dwn-sql-store';
import type { DidResolver } from '@enbox/dids';
import type { Driver } from 'kysely';
import type { DwnServerConfig } from './config.js';
import type { EventBus } from './event-bus.js';
import type { LocalNodePairingManager } from './local-node-pairing.js';
import type { MessageProcessedHook } from './message-processed-hook.js';
import type { ProcessHandlers } from './process-handlers.js';
import type { ProviderAuthPlugin } from './registration/provider-auth-plugin.js';
import type { RegistrationStore } from './registration/registration-store.js';
import type { Server } from 'bun';
import type { WsData } from './http-api.js';
import type {
  HttpRouteHandler,
  MetricsAuthHandler,
  ServerInfoAugmenter,
  WritePolicyGate,
} from './extension-hooks.js';

import { ActivityLog } from './admin/activity-log.js';
import { AdminApi } from './admin/admin-api.js';
import { AdminPasskeyStore } from './admin/admin-passkey-store.js';
import { AdminSessionManager } from './admin/admin-session.js';
import { AdminStore } from './admin/admin-store.js';
import { assertLocalNodeBindHostname } from './local-node-profile.js';
import { AuditLog } from './admin/audit-log.js';
import { config as defaultConfig } from './config.js';
import { DeliveryService } from './delivery-service.js';
import { Dwn } from '@enbox/dwn-sdk-js';
import { HttpApi } from './http-api.js';
import { InMemoryEventBus } from './event-bus.js';
import { LocalNodePairingManager as InMemoryLocalNodePairingManager } from './local-node-pairing.js';
import { JwtProviderAuthPlugin } from './registration/jwt-provider-auth-plugin.js';
import { Kysely } from 'kysely';
import { loadProviderAuthPlugin } from './registration/provider-auth-plugin.js';
import log from 'loglevel';
import { OpenAuthHandler } from './registration/open-auth-handler.js';
import { PluginLoader } from './plugin-loader.js';
import { RateLimiter } from './rate-limiter.js';
import { RegistrationManager } from './registration/registration-manager.js';
import { runServerMigrations } from './server-migration-runner.js';
import { WebhookManager } from './admin/webhook-manager.js';
import { WsApi } from './ws-api.js';
import { acquireServerDatabaseDialect, getDialectFromUrl, getDwnConfig } from './storage.js';
import { DidDht, DidJwk, DidKey, DidResolverCacheMemory, DidWeb, UniversalResolver } from '@enbox/dids';
import { removeProcessHandlers, setProcessHandlers } from './process-handlers.js';

/**
 * Options for the DwnServer constructor.
 * This is different to DwnServerConfig in that the DwnServerConfig defines configuration that come from environment variables so (more) user facing.
 * Where as DwnServerOptions wraps DwnServerConfig with additional overrides that can be used for testing.
 */
export type DwnServerOptions = {
  /**
   * A custom DID resolver to use in the DWN.
   * Mainly for testing purposes. Ignored if `dwn` is provided.
   */
  didResolver?: DidResolver;
  dwn?: Dwn;
  config?: DwnServerConfig;
  /**
   * Hooks invoked after every `dwn.processMessage()` call.
   * The built-in DeliveryService hook is always prepended automatically
   * when forwarding or delivery is enabled. Additional hooks provided here
   * are appended after the DeliveryService hook.
   */
  messageProcessedHooks?: MessageProcessedHook[];

  /**
   * An externally created RegistrationManager to use as the tenant gate and
   * registration endpoint handler. When a pre-built `dwn` is provided, the
   * server cannot create its own RegistrationManager (because it doesn't
   * control the DWN's TenantGate). Pass one here to enable registration
   * endpoints (`POST /registration`, etc.) with a pre-built DWN.
   */
  registrationManager?: RegistrationManager;

  /**
   * An externally created OpenAuthHandler for the built-in provider-auth
   * endpoints (`/provider-auth/authorize`, `/provider-auth/token`,
   * `/provider-auth/refresh`). When a pre-built `dwn` is provided, the
   * server skips creating this handler. Pass one here to enable the
   * open-auth flow with a pre-built DWN.
   */
  openAuthHandler?: OpenAuthHandler;

  /**
   * Pairing/session manager used by the local-node profile.
   * Shell-specific wrappers use this to approve or deny pairing requests.
   */
  localNodePairingManager?: LocalNodePairingManager;

  /**
   * Optional pre-configured SQL dialect reused by ConnectServer (`SqlTtlCache`)
   * and admin auxiliary stores (`AuditLog`, `WebhookManager`, `AdminPasskeyStore`)
   * so serverless deployments share one connection pool instead of opening
   * duplicate pools. (`AdminStore` and internal `RegistrationManager` still
   * resolve from their configured URLs when enabled.)
   */
  serverDialect?: Dialect;

  /**
   * When `true`, skips running server schema migrations on startup. Useful for
   * serverless HTTP runtimes where schema migrations execute in a dedicated
   * migration job prior to rollout. Pair with `serverDialect` in Postgres
   * deployments so `ConnectServer` does not open a separate default pool.
   * Defaults to `false`.
   */
  skipServerMigrations?: boolean;

  /**
   * Optional externally managed EventBus. When supplied, `HttpApi` awaits
   * `eventBus.flush?.()` after mutating JSON-RPC POST requests before sending
   * the HTTP response, and the caller retains ownership of its `open()`/`close()`
   * lifecycle.
   */
  eventBus?: EventBus;

  /**
   * When `false`, `DwnServer.start()` does not register process-wide `SIGINT` /
   * `SIGTERM` handlers, allowing embedders to orchestrate ordered graceful
   * shutdown themselves. Defaults to `true`.
   */
  registerProcessHandlers?: boolean;

  /**
   * Optional write-policy gate evaluated before mutating DWN messages
   * (`RecordsWrite`, `RecordsDelete`, `ModulesConfigure`) are processed.
   */
  writePolicyGate?: WritePolicyGate;

  /**
   * Optional hook invoked on `GET /info` to append custom
   * `registrationRequirements` and admission metadata.
   */
  serverInfoAugmenter?: ServerInfoAugmenter;

  /**
   * Optional handler invoked for `/registration` and `/registration/*` before
   * built-in registration routes. Return `null` to fall through.
   */
  registrationHandler?: HttpRouteHandler;

  /**
   * Optional custom HTTP route handler evaluated for non-admin `OPTIONS`
   * preflights (unauthenticated `OPTIONS /admin/api/*` requests are not
   * forwarded when built-in `AdminApi` is enabled), authenticated unmatched
   * `/admin/api/*` paths when built-in `AdminApi` is enabled, and unmatched
   * non-built-in routes before `/:did` routes. Return `null` to fall through.
   */
  customRouteHandler?: HttpRouteHandler;

  /**
   * Optional authentication guard for `GET /metrics`. When provided, replaces
   * the default `config.adminToken` authentication check and allows protecting
   * `/metrics` even when built-in `AdminApi` is disabled.
   */
  metricsAuthHandler?: MetricsAuthHandler;

  /**
   * Optional HTTP idle connection timeout in seconds passed to `Bun.serve()`.
   * Set to `0` to disable Bun's default 10-second idle timeout when serving
   * large or slow streaming uploads behind a reverse proxy.
   */
  httpIdleTimeoutSeconds?: number;
};

/**
 * Inputs required by `#setupAdminApi()` to initialize the admin API and its
 * supporting stores. Extracted from `#setupServer()`'s local state so admin
 * bootstrap logic can be isolated into its own method.
 */
type AdminApiSetupParams = {
  serverDialect: Dialect | undefined;
  registrationManager: RegistrationManager | undefined;
  registrationStore: RegistrationStore | undefined;
  ipRateLimiter: RateLimiter | undefined;
  tenantRateLimiter: RateLimiter | undefined;
};

/**
 * Admin API and supporting stores created by `#setupAdminApi()`, or all
 * `undefined` fields when no admin token is configured.
 */
type AdminApiSetupResult = {
  adminApi: AdminApi | undefined;
  activityLog: ActivityLog | undefined;
  adminStore: AdminStore | undefined;
  auditLog: AuditLog | undefined;
  passkeyStore: AdminPasskeyStore | undefined;
  sessionManager: AdminSessionManager | undefined;
};

type BorrowedDialectHandle = {
  dialect: Dialect;
  destroy: () => Promise<void>;
};

/**
 * Wraps a SQL dialect so server migrations, `ConnectServer`, and admin stores
 * borrow a single lazily-initialized `Driver` whose `destroy()` is a no-op.
 *
 * This prevents `AuditLog.close()` / `AdminPasskeyStore.close()` from closing
 * or double-ending a shared pool/handle, and prevents startup migrations from
 * opening a separate handle on connection-factory dialects. The caller that
 * owns the dialect (`DwnServer` for internally resolved dialects, or the
 * embedder for an injected `serverDialect`) calls `destroy()` once on teardown.
 */
function createBorrowedDialect(dialect: Dialect): BorrowedDialectHandle {
  let sharedDriver: Driver | undefined;
  let initPromise: Promise<void> | undefined;
  let destroyPromise: Promise<void> | undefined;

  const getSharedDriver = (): Driver => {
    sharedDriver ??= dialect.createDriver();
    return sharedDriver;
  };

  const borrowedDriver: Driver = {
    init: (): Promise<void> => {
      initPromise ??= getSharedDriver().init().catch((error: unknown): never => {
        initPromise = undefined;
        throw error;
      });
      return initPromise;
    },
    acquireConnection   : () => getSharedDriver().acquireConnection(),
    beginTransaction    : (conn, settings) => getSharedDriver().beginTransaction(conn, settings),
    commitTransaction   : (conn) => getSharedDriver().commitTransaction(conn),
    rollbackTransaction : (conn) => getSharedDriver().rollbackTransaction(conn),
    releaseConnection   : (conn) => getSharedDriver().releaseConnection(conn),
    destroy             : async (): Promise<void> => {
      // Borrowed driver: the dialect owner controls connection/pool teardown.
    },
  };

  const borrowedDialect = new Proxy(dialect, {
    get(target, prop): unknown {
      if (prop === 'createDriver') {
        return (): Driver => borrowedDriver;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const destroy = async (): Promise<void> => {
    if (sharedDriver === undefined) {
      return;
    }
    destroyPromise ??= sharedDriver.destroy();
    await destroyPromise;
  };

  return { dialect: borrowedDialect, destroy };
}

/**
 * State of the DwnServer, either Stopped or Started, to help short-circuit start and stop logic.
 */
enum DwnServerState {
  Stopped,
  Started
}

export class DwnServer {
  serverState = DwnServerState.Stopped;
  processHandlers?: ProcessHandlers;

  /**
   * A custom DID resolver to use in the DWN.
   * Mainly for testing purposes. Ignored if `dwn` is provided.
   */
  didResolver?: DidResolver;
  dwn?: Dwn;
  config: DwnServerConfig;
  #httpApi: HttpApi;
  #wsApi: WsApi;
  #adminApi: AdminApi | undefined;
  #ipRateLimiter: RateLimiter | undefined;
  #tenantRateLimiter: RateLimiter | undefined;
  #auditLog: AuditLog | undefined;
  #passkeyStore: AdminPasskeyStore | undefined;
  #sessionManager: AdminSessionManager | undefined;
  #eventBus: EventBus | undefined;
  #ownsEventBus: boolean = false;
  #ownedServerDialectDestroy: (() => Promise<void>) | undefined;
  readonly #externalHooks: MessageProcessedHook[];
  readonly #externalRegistrationManager: RegistrationManager | undefined;
  readonly #externalOpenAuthHandler: OpenAuthHandler | undefined;
  readonly #externalServerDialect: Dialect | undefined;
  readonly #skipServerMigrations: boolean;
  readonly #externalEventBus: EventBus | undefined;
  readonly #registerProcessHandlers: boolean;
  readonly #writePolicyGate: WritePolicyGate | undefined;
  readonly #serverInfoAugmenter: ServerInfoAugmenter | undefined;
  readonly #registrationHandler: HttpRouteHandler | undefined;
  readonly #customRouteHandler: HttpRouteHandler | undefined;
  readonly #metricsAuthHandler: MetricsAuthHandler | undefined;
  readonly #httpIdleTimeoutSeconds: number | undefined;
  readonly #localNodePairingManager: LocalNodePairingManager;

  /**
   * @param options.dwn - Dwn instance to use as an override.
   * @param options.registrationManager - External RegistrationManager to use with a pre-built DWN.
   * @param options.openAuthHandler - External OpenAuthHandler to use with a pre-built DWN.
   */
  constructor(options: DwnServerOptions = {}) {
    this.config = options.config ?? defaultConfig;

    this.didResolver = options.didResolver;
    this.dwn = options.dwn;
    this.#externalHooks = options.messageProcessedHooks ?? [];
    this.#externalRegistrationManager = options.registrationManager;
    this.#externalOpenAuthHandler = options.openAuthHandler;
    this.#externalServerDialect = options.serverDialect;
    this.#skipServerMigrations = options.skipServerMigrations ?? false;
    this.#externalEventBus = options.eventBus;
    this.#registerProcessHandlers = options.registerProcessHandlers ?? true;
    this.#writePolicyGate = options.writePolicyGate;
    this.#serverInfoAugmenter = options.serverInfoAugmenter;
    this.#registrationHandler = options.registrationHandler;
    this.#customRouteHandler = options.customRouteHandler;
    this.#metricsAuthHandler = options.metricsAuthHandler;
    this.#httpIdleTimeoutSeconds = options.httpIdleTimeoutSeconds;
    this.#localNodePairingManager = options.localNodePairingManager ?? new InMemoryLocalNodePairingManager();

    log.setLevel(this.config.logLevel as log.LogLevelDesc);
  }

  /**
   * Starts the DWN server.
   */
  async start(): Promise<void> {
    if (this.serverState === DwnServerState.Started) {
      return;
    }

    if (this.config.localNodeProfileEnabled) {
      assertLocalNodeBindHostname(this.config.hostname);
    }

    try {
      await this.#setupServer();
    } catch (error) {
      await this.#destroyOwnedServerDialect().catch((): void => {});
      throw error;
    }
    if (this.#registerProcessHandlers) {
      this.processHandlers = setProcessHandlers(this);
    }
    this.serverState = DwnServerState.Started;
  }

  /**
   * Function to setup the servers (HTTP and WebSocket)
   * The DWN creation is secondary and only happens if it hasn't already been done.
   */
  async #setupServer(): Promise<void> {

    // Resolve and validate the shared SQL dialect FIRST (including ensuring
    // registrationStoreUrl and ttlCacheUrl do not point at two separate SQL
    // databases even when `skipServerMigrations` is `true`). Wrap it as a
    // borrowed dialect so startup migrations, admin stores, and ConnectServer
    // share one Driver and store.close() never destroys or double-ends the pool.
    // Internally resolved dialects are owned per-server and released via their
    // lease on stop() (keeping each server's PostgreSQL pool isolated from other
    // servers and DWN stores in the same process); externally injected dialects
    // remain caller-owned.
    const ownedLease = this.#externalServerDialect === undefined
      ? acquireServerDatabaseDialect(this.config)
      : undefined;
    const rawServerDialect = this.#externalServerDialect ?? ownedLease?.dialect;
    const borrowedServerDialect = rawServerDialect === undefined ? undefined : createBorrowedDialect(rawServerDialect);
    const serverDialect = borrowedServerDialect?.dialect;
    this.#ownedServerDialectDestroy = ownedLease === undefined
      ? undefined
      : (): Promise<void> => ownedLease.release(borrowedServerDialect?.destroy);
    if (!this.#skipServerMigrations && serverDialect !== undefined) {
      const migrationDb = new Kysely<Record<string, unknown>>({ dialect: serverDialect });
      const applied = await runServerMigrations(migrationDb, serverDialect);
      if (applied.length > 0) {
        log.info(`Server migrations applied: ${applied.join(', ')}`);
      }
    }

    const registrationManager = await this.#createDwnAndRegistrationManager();

    // Assemble message-processed hooks.
    const messageProcessedHooks = this.#buildMessageProcessedHooks();

    // Create rate limiters when configured.
    const { ipRateLimiter, tenantRateLimiter } = this.#createRateLimiters();

    const registrationStore = registrationManager?.getRegistrationStore();

    // Initialize admin API if an admin token is configured.
    const {
      adminApi, activityLog, adminStore, auditLog, passkeyStore, sessionManager,
    } = await this.#setupAdminApi({ serverDialect, registrationManager, registrationStore, ipRateLimiter, tenantRateLimiter });

    // Store references for cleanup in stop().
    this.#adminApi = adminApi;
    this.#ipRateLimiter = ipRateLimiter;
    this.#tenantRateLimiter = tenantRateLimiter;
    this.#auditLog = auditLog;
    this.#passkeyStore = passkeyStore;
    this.#sessionManager = sessionManager;

    const openAuthHandler = this.#createOpenAuthHandler();

    this.#httpApi = await HttpApi.create(
      this.config, this.dwn, registrationManager, adminApi, activityLog,
      {
        adminStore, registrationStore, ipRateLimiter, tenantRateLimiter,
        messageProcessedHooks, openAuthHandler, sessionManager,
        localNodePairingManager : this.#localNodePairingManager,
        ttlCacheDialect         : serverDialect,
        eventBus                : this.#eventBus,
        writePolicyGate         : this.#writePolicyGate,
        serverInfoAugmenter     : this.#serverInfoAugmenter,
        registrationHandler     : this.#registrationHandler,
        customRouteHandler      : this.#customRouteHandler,
        metricsAuthHandler      : this.#metricsAuthHandler,
        httpIdleTimeoutSeconds  : this.#httpIdleTimeoutSeconds,
      },
    );

    await this.#httpApi.start(this.config.port);
    log.info(`HttpServer listening on port ${this.config.port}`);

    if (this.config.webSocketSupport) {
      this.#wsApi = new WsApi(this.#httpApi, this.dwn, { activityLog });
      this.#wsApi.start();
      log.info('WebSocketServer ready...');

      // Wire connection manager to admin API for connection counting.
      if (adminApi) {
        adminApi.setConnectionManager(this.#wsApi.connectionManager);
      }
    }

    // Start periodic Prometheus gauge updates.
    if (adminApi) {
      adminApi.startMetricsUpdater();
    }
  }

  /**
   * Creates the DWN instance (when one wasn't pre-built) together with its
   * RegistrationManager, or resolves the externally-provided
   * RegistrationManager when a pre-built DWN was supplied. Extracted from
   * `#setupServer()` to keep the top-level setup sequence readable.
   */
  async #createDwnAndRegistrationManager(): Promise<RegistrationManager | undefined> {
    let registrationManager: RegistrationManager | undefined;

    if (!this.dwn) {
      // No pre-built DWN — create everything from scratch including registration.
      registrationManager = await this.#createRegistrationManager();
      const ownsEventBus = this.#externalEventBus === undefined;
      const eventBus = this.#externalEventBus ?? await this.#createEventBus();
      this.#eventBus = eventBus;
      this.#ownsEventBus = ownsEventBus;

      try {
        // Use an in-memory DID resolver cache for the server. The Dwn class now
        // properly manages the resolver cache lifecycle via open()/close(), so
        // LevelDB would also work, but in-memory is simpler for server deployments
        // (no lock files, no filesystem state to manage across container restarts).
        const didResolver = this.didResolver ?? new UniversalResolver({
          didResolvers : [DidDht, DidJwk, DidKey, DidWeb],
          cache        : new DidResolverCacheMemory(),
        });

        const dwnConfig = await getDwnConfig(this.config, {
          didResolver,
          tenantGate     : registrationManager,
          eventBus,
          enableEventLog : this.config.webSocketSupport,
        });
        this.dwn = await Dwn.create(dwnConfig);
      } catch (error) {
        if (ownsEventBus) {
          await eventBus.close();
        }
        this.#eventBus = undefined;
        this.#ownsEventBus = false;
        throw error;
      }
    } else {
      if (this.#externalEventBus !== undefined) {
        this.#eventBus = this.#externalEventBus;
        this.#ownsEventBus = false;
      }
      if (this.#externalRegistrationManager) {
        // Pre-built DWN with an externally-provided RegistrationManager.
        // The caller is responsible for passing this RegistrationManager as the
        // TenantGate when creating the DWN instance.
        registrationManager = this.#externalRegistrationManager;
      }
    }

    return registrationManager;
  }

  /**
   * Assembles the ordered list of message-processed hooks: the built-in
   * DeliveryService hook (when forwarding or delivery is enabled) followed by
   * any externally-provided hooks. Extracted from `#setupServer()`.
   */
  #buildMessageProcessedHooks(): MessageProcessedHook[] {
    const messageProcessedHooks: MessageProcessedHook[] = [];

    // Add the built-in DeliveryService hook when forwarding or delivery is enabled.
    if (this.config.forwardingEnabled || this.config.deliveryEnabled) {
      const deliveryResolver = this.didResolver ?? new UniversalResolver({
        didResolvers: [DidDht, DidJwk, DidKey, DidWeb],
      });
      const deliveryService = DeliveryService.create(this.dwn, deliveryResolver, this.config);
      messageProcessedHooks.push(deliveryService);
      log.info(`Delivery service enabled (forwarding: ${this.config.forwardingEnabled}, delivery: ${this.config.deliveryEnabled})`);
    }

    // Append externally provided hooks.
    messageProcessedHooks.push(...this.#externalHooks);

    return messageProcessedHooks;
  }

  /**
   * Creates the per-IP and per-tenant rate limiters when their respective
   * thresholds are configured. Extracted from `#setupServer()`.
   */
  #createRateLimiters(): { ipRateLimiter: RateLimiter | undefined; tenantRateLimiter: RateLimiter | undefined } {
    let ipRateLimiter: RateLimiter | undefined;
    let tenantRateLimiter: RateLimiter | undefined;

    if (this.config.rateLimitRequestsPerSecond > 0) {
      ipRateLimiter = new RateLimiter({
        refillRate : this.config.rateLimitRequestsPerSecond,
        maxTokens  : this.config.rateLimitBurst,
      });
      log.info(`Per-IP rate limiting enabled: ${this.config.rateLimitRequestsPerSecond} req/s, burst ${this.config.rateLimitBurst}`);
    }

    if (this.config.rateLimitTenantRequestsPerSecond > 0) {
      tenantRateLimiter = new RateLimiter({
        refillRate : this.config.rateLimitTenantRequestsPerSecond,
        maxTokens  : this.config.rateLimitTenantBurst,
      });
      log.info(`Per-tenant rate limiting enabled: ${this.config.rateLimitTenantRequestsPerSecond} req/s, burst ${this.config.rateLimitTenantBurst}`);
    }

    return { ipRateLimiter, tenantRateLimiter };
  }

  /**
   * Initializes the admin API and its supporting stores (activity log, audit
   * log, webhook manager, passkey store, session manager) when an admin token
   * is configured. Extracted from `#setupServer()` to keep the top-level setup
   * sequence readable.
   */
  async #setupAdminApi(params: AdminApiSetupParams): Promise<AdminApiSetupResult> {
    const { serverDialect, registrationManager, registrationStore, ipRateLimiter, tenantRateLimiter } = params;

    let adminApi: AdminApi | undefined;
    let activityLog: ActivityLog | undefined;
    let adminStore: AdminStore | undefined;
    let auditLog: AuditLog | undefined;
    let webhookManager: WebhookManager | undefined;
    let passkeyStore: AdminPasskeyStore | undefined;
    let sessionManager: AdminSessionManager | undefined;

    if (this.config.adminToken) {
      const storageUrl = this.config.messageStore;
      adminStore = AdminStore.create(storageUrl);
      activityLog = new ActivityLog(this.config.adminActivityLogCapacity);

      // Reuse the dialect returned by server migrations when available — this
      // is critical for in-memory SQLite where every `getDialectFromUrl` call
      // creates a separate database. For Postgres, `serverDialect` points at
      // the same shared pool, so reusing it also avoids pool proliferation.
      if (this.config.registrationStoreUrl) {
        const adminDialect = serverDialect ?? getDialectFromUrl(new URL(this.config.registrationStoreUrl));

        try {
          auditLog = await AuditLog.create(adminDialect, {
            maxAgeDays : this.config.auditLogMaxAgeDays,
            maxRows    : this.config.auditLogMaxRows,
          });
        } catch (err) {
          log.warn('Failed to create audit log:', err);
        }

        try {
          webhookManager = await WebhookManager.create(adminDialect);
        } catch (err) {
          log.warn('Failed to create webhook manager:', err);
        }

        // Create passkey store and session manager for WebAuthn admin auth.
        // @see https://github.com/enboxorg/enbox/issues/546
        try {
          passkeyStore = await AdminPasskeyStore.create(adminDialect);
          sessionManager = new AdminSessionManager(this.config.adminSessionTtlSeconds);
          log.info('Admin passkey authentication enabled');
        } catch (err) {
          log.warn('Failed to create passkey store:', err);
        }
      }

      adminApi = AdminApi.create({
        config : this.config,
        dwn    : this.dwn,
        adminStore,
        registrationManager,
        registrationStore,
        activityLog,
        auditLog,
        ipRateLimiter,
        tenantRateLimiter,
        webhookManager,
        passkeyStore,
        sessionManager,
      });

      // Record server start event in audit log.
      if (auditLog) {
        await auditLog.record({ actor: 'system', action: 'server.start' });
      }

      log.info('Admin API enabled');
    }

    return { adminApi, activityLog, adminStore, auditLog, passkeyStore, sessionManager };
  }

  /**
   * Resolves the open-auth handler to use for provider-auth endpoints and
   * auto-configures the authorize/token/refresh URLs when the handler is
   * active and the URLs aren't explicitly set. Extracted from `#setupServer()`.
   */
  #createOpenAuthHandler(): OpenAuthHandler | undefined {
    // Create open-auth handler if provider auth is enabled with a JWT secret
    // and authorize/token URLs point to this server (or are not set — defaulting to built-in).
    // An externally-provided handler (e.g. from the relay) takes precedence.
    let openAuthHandler: OpenAuthHandler | undefined = this.#externalOpenAuthHandler;
    if (!openAuthHandler && this.config.providerAuthEnabled && this.config.providerAuthJwtSecret && !this.config.providerAuthPluginPath) {
      openAuthHandler = OpenAuthHandler.create(
        this.config.providerAuthJwtSecret,
        this.config.baseUrl,
      );
      log.info('Built-in open-auth endpoints enabled');
    }

    if (openAuthHandler) {
      // Auto-configure authorize/token/refresh URLs if not explicitly set.
      if (!this.config.providerAuthAuthorizeUrl) {
        this.config.providerAuthAuthorizeUrl = `${this.config.baseUrl}/provider-auth/authorize`;
      }
      if (!this.config.providerAuthTokenUrl) {
        this.config.providerAuthTokenUrl = `${this.config.baseUrl}/provider-auth/token`;
      }
      if (!this.config.providerAuthRefreshUrl) {
        this.config.providerAuthRefreshUrl = `${this.config.baseUrl}/provider-auth/refresh`;
      }
    }

    return openAuthHandler;
  }

  async #createEventBus(): Promise<EventBus> {
    const eventBus = this.config.eventBusPluginPath === undefined || this.config.eventBusPluginPath === ''
      ? new InMemoryEventBus()
      : await PluginLoader.loadPlugin<EventBus>(this.config.eventBusPluginPath);

    await eventBus.open();
    return eventBus;
  }

  /**
   * Creates a RegistrationManager based on the server config. Factored out of
   * `#setupServer()` so the same logic can be reused regardless of whether the
   * DWN is created internally or externally.
   */
  async #createRegistrationManager(): Promise<RegistrationManager> {
    // Load provider auth plugin if configured.
    let providerAuthPlugin: ProviderAuthPlugin | undefined;
    if (this.config.providerAuthEnabled) {
      if (this.config.providerAuthPluginPath) {
        // Custom external plugin.
        providerAuthPlugin = await loadProviderAuthPlugin(this.config.providerAuthPluginPath);
        log.info('Provider auth plugin loaded from path');
      } else if (this.config.providerAuthJwtSecret || this.config.providerAuthJwtJwksUrl) {
        // Built-in JWT plugin.
        providerAuthPlugin = await JwtProviderAuthPlugin.create({
          secret   : this.config.providerAuthJwtSecret,
          jwksUrl  : this.config.providerAuthJwtJwksUrl,
          issuer   : this.config.baseUrl,
          audience : this.config.baseUrl,
        });
        log.info('Built-in JWT provider auth plugin created');
      }
    }

    // undefined registrationStoreUrl is used as a signal that there is no need
    // for tenant registration, DWN is open for all.
    const registrationManager = await RegistrationManager.create({
      registrationStoreUrl                 : this.config.registrationStoreUrl,
      termsOfServiceFilePath               : this.config.termsOfServiceFilePath,
      proofOfWorkChallengeNonceSeed        : this.config.registrationProofOfWorkSeed,
      proofOfWorkInitialMaximumAllowedHash : this.config.registrationProofOfWorkInitialMaxHash,
      providerAuthPlugin,
    });

    // Warn if the tenant gate is active but no registration method is enabled.
    if (this.config.registrationStoreUrl
      && !this.config.registrationProofOfWorkEnabled
      && !providerAuthPlugin) {
      log.warn(
        '*** WARNING: DWN_REGISTRATION_STORE_URL is set (tenant gate active) but neither ' +
        'proof-of-work (DWN_REGISTRATION_PROOF_OF_WORK_ENABLED) nor provider auth ' +
        '(DWN_PROVIDER_AUTH_ENABLED + secret/plugin) is configured. ' +
        'New tenants will be unable to register. ***',
      );
    }

    return registrationManager;
  }

  /**
   * Stops the DWN server.
   */
  async stop(): Promise<void> {
    if (this.serverState === DwnServerState.Stopped) {
      return;
    }

    // Stop admin metrics updater and record shutdown audit event.
    if (this.#adminApi) {
      this.#adminApi.stopMetricsUpdater();
    }
    if (this.#auditLog) {
      await this.#auditLog.record({ actor: 'system', action: 'server.stop' });
      await this.#auditLog.close();
    }

    // Clean up passkey store and session manager.
    if (this.#passkeyStore) {
      await this.#passkeyStore.close();
    }
    if (this.#sessionManager) {
      this.#sessionManager.destroy();
    }

    // Clean up rate limiters (stops their interval timers).
    if (this.#ipRateLimiter) {
      this.#ipRateLimiter.destroy();
    }
    if (this.#tenantRateLimiter) {
      this.#tenantRateLimiter.destroy();
    }

    // Close WebSocket server if it was initialized.
    if (this.#wsApi !== undefined) {
      await this.#wsApi.close();
    }

    await this.dwn.close();

    if (this.#eventBus !== undefined) {
      if (this.#ownsEventBus) {
        await this.#eventBus.close();
      }
      this.#eventBus = undefined;
      this.#ownsEventBus = false;
    }

    await this.#httpApi.close();
    await this.#destroyOwnedServerDialect();

    if (this.processHandlers !== undefined) {
      removeProcessHandlers(this.processHandlers);
      this.processHandlers = undefined;
    }

    this.serverState = DwnServerState.Stopped;
  }

  async #destroyOwnedServerDialect(): Promise<void> {
    if (this.#ownedServerDialectDestroy === undefined) {
      return;
    }
    const destroyServerDialect = this.#ownedServerDialectDestroy;
    this.#ownedServerDialectDestroy = undefined;
    await destroyServerDialect();
  }

  get httpServer(): Server<WsData> {
    return this.#httpApi.server;
  }

  get localNodePairingManager(): LocalNodePairingManager {
    return this.#localNodePairingManager;
  }

  /**
   * Revokes a local-node pairing token and immediately closes any live WebSocket connections authenticated by it.
   */
  public async revokeLocalNodePairingToken(token: string): Promise<boolean> {
    const revoked = this.#localNodePairingManager.revokeToken(token);
    if (!revoked) {
      return false;
    }

    if (this.#wsApi !== undefined) {
      await this.#wsApi.closeLocalNodeConnectionsByToken(token);
    }

    return true;
  }

  /**
   * Gets the RegistrationManager for testing purposes.
   */
  get registrationManager(): RegistrationManager {
    return this.#httpApi.registrationManager;
  }
}
