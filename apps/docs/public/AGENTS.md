# Enbox — AI Agent Handbook

> Canonical URL: `https://enbox.id/AGENTS.md` · Documentation index: `https://enbox.id/llms.txt` · Full text docs: `https://enbox.id/llms-full.txt`

Enbox is an open-source (Apache-2.0, research preview) decentralized personal
data platform built on **Decentralized Web Nodes (DWNs)** and **Decentralized
Identifiers (DIDs: `did:dht`, `did:jwk`, `did:web`)**. Instead of storing user
records in per-app databases, each user keeps a personal DWN managed by their
wallet and grants apps scoped, revocable, per-module permissions.

## Fastest Start (Recommended)

Scaffold a working React + Vite **Tasks** app with wallet auth, end-to-end
encrypted records, local IndexedDB storage, live WebSocket sync, and a bundled
service worker (no manual `vite-plugin-pwa` or Workbox setup required). Always
include `@latest` so package managers do not reuse cached older templates:

```bash
bun create @enbox/dapp@latest my-tasks
cd my-tasks
bun install
bun run dev

# Or with npm:
# npm create @enbox/dapp@latest my-tasks
# cd my-tasks
# npm install
# npm run dev
```

Live reference demo: **<https://demo-dapp.enbox.id>** (source:
<https://github.com/enboxorg/dapp-demo>).

## Architecture & Best Practices

- **Service-worker-first, page-owned runtime:** Browser dapps ship two entry
  points:
  1. One app-owned service worker (`src/sw.ts`) calling `activatePolyfills()`
     for Decentralized Resource Locator (DRL) fetch interception and production
     app-shell caching.
  2. One page-lifetime runtime (`createApplication(...)`) mounted after
     `await prepareBrowser(...)`. The **page** owns the session, local
     IndexedDB DWN replica, live views, and WebSockets; never host the Enbox
     session inside the service worker (browsers terminate workers between
     events).
- **WebSocket-first live sync (never poll):** Declare collections and commands
  with `defineStore()` (`modules.x.collection(...)` / `observe()`). Leave
  `connection.sync` unset in `createApplication()` so WebSocket subscriptions
  and durable-feed reconciliation run by default. Use `records.subscribe()` for
  append-only streams and `records.query()` for one-shot lookups.
- **Handle declined connections cleanly:** `app.connection.connect()` returns a
  `ConnectionSnapshot` rather than throwing on wallet denial — always check
  `snapshot.phase !== 'connected'` before reading stores. In React,
  `useEnboxConnection().connect()` treats user cancellations cleanly without
  setting `connectionError` and rejects actionable failures; always trigger
  `connect()` directly inside a user click handler so popups are not blocked.
- **Encryption & operator visibility:** Remote DWNs store plaintext unless a
  module record type sets `encryptionRequired: true` (client-side AES-256-CTR
  with X25519 per-path key wrapping). Even for encrypted records, envelope
  metadata (record IDs, timestamps, module/schema URIs, tags, recipient DIDs)
  remains visible to the DWN operator for indexing and routing. Never assume a
  remote DWN is operator-blind for unencrypted records.
- **Revocation semantics:** Revoking a delegated grant stops an app's future
  access through the user's DWN. It cannot retract data the app already read,
  and for encrypted scopes an app may still decrypt ciphertext copies it
  obtains later.
- **Offline reload & sync (`@enbox/browser` 0.3.104 or later / `@enbox/api` 0.6.107 or later):**
  Delegated browser apps read and write against local IndexedDB first and
  reload cleanly offline once `/sw.js` has cached the production app shell and
  the delegated module graph is installed locally — fast-failing retries when
  `navigator.onLine === false` and reconciling queued offline writes
  immediately on `'online'`. Scope boundaries: initial wallet connection and
  first remote sync require connectivity, and non-delegated owner-vault
  (`connectVault()`) apps using default `publish: true` still query remote
  module definitions on `initialize()`.

## Packages & Source-Verified Exports

Browser apps install **`@enbox/browser`** (plus **`@enbox/react`** for React,
keeping their exact peer versions aligned). Do not mix `@enbox/browser` with
direct `@enbox/api` or `@enbox/auth` imports in the same browser bundle unless
you specifically need `@enbox/api/advanced`.

| Package | Role | Key Exports |
| --- | --- | --- |
| `@enbox/browser` | Browser dapp entrypoint (re-exports `@enbox/api` + `@enbox/auth/browser`) | `prepareBrowser`, `activatePolyfills`, `createApplication`, `BrowserConnectHandler`, `defineModule`, `defineStore`, `recordCodecs`, `createProfileReader`, `DateSort`, `DEV_WALLET`, `DEFAULT_WALLETS`, `Enbox` |
| `@enbox/react` | React 18 & 19 provider and hooks | `EnboxProvider`, `useApplication`, `useEnboxConnection`, `useFeature`, `useStore`, `useProfile`, `useProfiles` |
| `@enbox/api` | Platform-neutral SDK for Node/Bun/workers (`DwnApi` via `@enbox/api/advanced`) | `Enbox` (`fromSession`, `anonymous`), `defineModule`, `defineStore`, `recordCodecs`, `createApplication`, `createConnectionStore`, `TypedEnbox`, `Record` |
| `@enbox/auth` | Headless vault, multi-identity, and wallet connect lifecycle | `AuthManager`, `ConnectHandler`, `WalletConnect`, `PasswordProvider`, `LevelStorage`, `BrowserStorage` |
| `@enbox/cli` | Terminal / Node / Bun entrypoint (re-exports `@enbox/api` + `@enbox/auth`) | `CliConnectHandler`, `DEFAULT_CLI_WALLET_URL`, `DEFAULT_CLI_SESSION_TTL_SECONDS`, `WALLET_WELL_KNOWN_PATH` |
| `@enbox/dwn-server` | Self-hostable multi-tenant DWN server (LevelDB, SQLite, Postgres, MySQL) | `DwnServer`, `RegistrationManager`, `OpenAuthHandler`, `LocalNodePairingManager`, `defaultDwnServerConfig` |
| `@enbox/modules` | Standard reusable module definitions & profile reader | `ProfileModule`, `ConnectModule`, `PreferencesModule`, `createProfileReader` |
| `@enbox/connect` | Isomorphic Enbox Connect protocol for custom wallets & transports | `ConnectClient`, `ConnectProvider`, `RelayClientTransport`, `fetchWalletWellKnown` |
| `@enbox/dwn-clients` | Direct DWN HTTP/WebSocket RPC & tenant registration | `DwnRegistrar`, `parseDwnRegistrationCapabilities`, `selectPreferredRegistrationMethod`, `EnboxRpcClient` |

> **Do not hallucinate non-existent APIs:** There is **no** static
> `Enbox.connect()`, **no** `useEnbox()`, `useQuery()`, or `useRecord()` hooks,
> and **no** `AuthManager.off()` (`auth.on(...)` returns an `unsubscribe`
> function). Use the exact symbols in the table and snippets below.

## Canonical TypeScript Snippets

### 1. Typed module with encryption & runtime validation (`src/features/tasks/module.ts`)

Pass a `validator` to `recordCodecs.json<T>({ validator })` for runtime
validation (bare `recordCodecs.json<T>()` only parses JSON):

```ts title="src/features/tasks/module.ts"
import { defineModule, recordCodecs } from '@enbox/browser';

export type Project = { name: string };
export type Task = { title: string; completed: boolean };
export type ProjectSettings = { pinned: boolean };

export const TaskBoardModule = defineModule({
  definition: {
    module    : 'https://example.com/my-tasks/v1',
    published : false,
    types     : {
      project  : { dataFormats: ['application/json'], encryptionRequired: true },
      task     : { dataFormats: ['application/json'], encryptionRequired: true },
      settings : { dataFormats: ['application/json'], encryptionRequired: true },
    },
    structure: {
      project: {
        task     : {},
        settings : { $recordLimit: { max: 1 } },
      },
    },
  } as const,
  codecs: {
    project: recordCodecs.json<Project>({
      validator: (value: unknown) =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
        && 'name' in value && typeof value.name === 'string' && value.name.trim().length > 0,
    }),
    task: recordCodecs.json<Task>({
      validator: (value: unknown) =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
        && 'title' in value && 'completed' in value
        && typeof value.title === 'string' && value.title.trim().length > 0
        && typeof value.completed === 'boolean',
    }),
    settings: recordCodecs.json<ProjectSettings>({
      validator: (value: unknown) =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
        && 'pinned' in value && typeof value.pinned === 'boolean',
    }),
  },
});
```

### 2. Feature store & page-owned application runtime (`src/app/application.ts`)

```ts title="src/app/application.ts"
import {
  createApplication,
  DateSort,
  defineStore,
  type BrowserApplicationOptions,
} from '@enbox/browser';
import { TaskBoardModule } from '../features/tasks/module.js';

export const TaskBoardStore = defineStore({
  modules: { board: TaskBoardModule },
  create({ modules, observe, command }) {
    const projects = modules.board.collection('project', {
      dateSort: DateSort.CreatedDescending,
    });
    const tasks = modules.board.collection('project/task');
    const activeTasks = observe({ source: (parent: string) => tasks.within(parent) });
    // Singleton paths ($recordLimit: { max: 1 }) cannot use .collection(); use native().records.set():
    const setPinned = command(({ within, pinned }: { within: string; pinned: boolean }) =>
      modules.board.native().records.set('project/settings', { within, data: { pinned } }),
    );

    return {
      projects,
      tasks,
      activeTasks,
      setPinned,
      createProject: (name: string) => projects.create.run({ name: name.trim() }),
      createTask: ({ within, title }: { within: string; title: string }) =>
        tasks.within(within).create.run({ title: title.trim(), completed: false }),
      renameTask: ({ within, id, title }: { within: string; id: string; title: string }) =>
        tasks.within(within).patch.run({ id, patch: { title: title.trim() } }),
      deleteTask: ({ within, id }: { within: string; id: string }) =>
        tasks.within(within).delete.run(id),
    };
  },
});

// Omitting `walletUrl` defaults to https://dev-wallet.enbox.id while keeping
// the custom-wallet picker available.
export const applicationOptions = {
  stores: { tasks: TaskBoardStore },
  wallet: {
    appName       : 'My Tasks',
    applicationId : 'my-tasks',
    ...(import.meta.env.DEV ? { preferredMethod: 'browser' as const } : {}),
  },
  connection: { monitor: { autoRefresh: {} } },
} satisfies BrowserApplicationOptions;

let application: ReturnType<typeof createApplication> | undefined;
export function getApplication() {
  return (application ??= createApplication(applicationOptions));
}
```

### 3. Service worker (`src/sw.ts`) & React entry point (`src/main.tsx`)

The minimal worker below handles **DRL interception only** — it does **not**
precache the app shell, so an offline reload fails with
`ERR_INTERNET_DISCONNECTED` unless the shell is cached. For offline startup,
**keep the shell-precaching `src/sw.ts` generated by `@enbox/create-dapp`**
(<https://github.com/enboxorg/enbox-react/blob/main/packages/create-dapp/template/src/sw.ts>)
or add Workbox `precacheAndRoute(self.__WB_MANIFEST)` guarded by
`if (import.meta.env.PROD)` (do not call `skipWaiting()` blindly or pass
`serviceWorker: false` inside the worker):

```ts title="src/sw.ts"
/// <reference lib="webworker" />
import { activatePolyfills } from '@enbox/browser';

// DRL interception only. Keep the generated `@enbox/create-dapp` `src/sw.ts`
// (or guard Workbox `precacheAndRoute(self.__WB_MANIFEST)` behind
// `if (import.meta.env.PROD)`) when your app needs offline reload.
activatePolyfills();
```

Page entry point and React component handling connection errors and wallet
repair:

```tsx title="src/main.tsx"
import { prepareBrowser } from '@enbox/browser';
import {
  EnboxProvider,
  useEnboxConnection,
  useFeature,
  useProfile,
  useStore,
} from '@enbox/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { getApplication, TaskBoardStore } from './app/application.js';
import workerPath from './sw.ts?worker&url';

export function TasksApp() {
  const connection = useEnboxConnection();
  const profile = useProfile(connection.enbox, connection.did);
  const board = useFeature(TaskBoardStore);
  const projects = useStore(board.projects);
  const busy = connection.isConnecting || connection.isDisconnecting;

  return (
    <main>
      {connection.connectionError && (
        <p role="alert">{connection.connectionError.message}</p>
      )}
      {connection.walletRepair && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void connection.connect().catch(() => {})}
        >
          Reconnect wallet ({connection.walletRepair.reason})
        </button>
      )}
      {connection.isConnected ? (
        <>
          <p>{profile.displayName ?? connection.did}</p>
          <ul>
            {projects.records.map(({ record, value }) => (
              <li key={record.id}>{value.name}</li>
            ))}
          </ul>
        </>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => void connection.connect().catch(() => {})}
        >
          {connection.isConnecting ? 'Connecting…' : 'Connect wallet'}
        </button>
      )}
    </main>
  );
}

// Note: `?worker&url` requires the `@enbox/create-dapp` starter's `vite.config.ts`
// (`Service-Worker-Allowed: /` in dev + `/sw.js` at site root in build).
// Plain Vite apps should follow https://enbox.id/docs/guides/browser-dapp#install-the-dweb-service-worker.
export function mountApp(): Promise<void> {
  return prepareBrowser(workerPath, {
    registrationOptions: { type: 'module', scope: import.meta.env.BASE_URL },
  }).then(() => {
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <EnboxProvider application={getApplication()}>
          <TasksApp />
        </EnboxProvider>
      </StrictMode>,
    );
  }).catch((cause: unknown) => {
    document.getElementById('root')!.textContent =
      cause instanceof Error ? cause.message : 'Could not open the app.';
  });
}

void mountApp();
```

### 4. Custom wallet injection (`walletUrl` vs `wallets`)

```ts
import { createApplication, DEV_WALLET, type WalletOption } from '@enbox/browser';
import { TaskBoardStore } from './app/application.js';

const orgWallet: WalletOption = {
  name        : 'Org Wallet',
  url         : 'https://wallet.example.com',
  description : 'Self-hosted organization wallet',
};

// Pin a single wallet (hides the wallet selector modal):
export const pinnedApp = createApplication({
  stores : { tasks: TaskBoardStore },
  wallet : { appName: 'My Tasks', walletUrl: orgWallet.url },
});

// Or present a custom catalog (omit `walletUrl` whenever supplying `wallets`):
export const catalogApp = createApplication({
  stores : { tasks: TaskBoardStore },
  wallet : { appName: 'My Tasks', wallets: [orgWallet, DEV_WALLET] },
});
```

### 5. `TypedEnbox`, CLI relay connect (`@enbox/cli`), and `Enbox.anonymous()`

```ts
import {
  CliConnectHandler,
  createConnectionStore,
  defineApplicationManifest,
  Enbox,
} from '@enbox/cli';
import { DateSort } from '@enbox/dwn-sdk-js';
import { TaskBoardModule } from './features/tasks/module.js';

export async function runCliExample(): Promise<void> {
  const application = defineApplicationManifest({
    modules: [{ module: TaskBoardModule, permissions: ['write'] }],
  } as const);

  // Discovers relay from https://dev-wallet.enbox.id/.well-known/enbox-connect by default.
  const store = createConnectionStore({
    application,
    connectHandler: CliConnectHandler({ appName: 'Tasks CLI' }),
  });

  let snapshot = await store.initialize();
  if (snapshot.phase === 'disconnected') {
    snapshot = await store.connect();
  }
  if (snapshot.phase !== 'connected') {
    return;
  }

  const board = snapshot.enbox.using(TaskBoardModule); // TypedEnbox
  const project = await board.records.create('project', { data: { name: 'Launch' } });
  const page = await board.records.query('project', {
    dateSort    : DateSort.CreatedDescending,
    materialize : true,
    pagination  : { limit: 20 },
  });
  console.log(project.id, page.records.map((item) => item.value.name));

  await store.disconnect();
  await store.dispose();
}

// Unsigned read-only query of published remote records (no wallet or vault required):
export async function readPublicProfile(did: string) {
  const { dwn } = Enbox.anonymous();
  return dwn.records.query({
    from   : did,
    filter : {
      module     : 'https://identity.foundation/modules/profile',
      modulePath : 'profile',
    },
  });
}
```

### 6. Headless local vault with remote sync (`@enbox/auth` + `Enbox.fromSession`)

Direct `AuthManager` use requires **both** `identitySyncModules` (which
`createConnectionStore()` sets automatically from the manifest) and a
`registration` handler so the DID registers with the remote DWN. The
`onProviderAuthRequired` callback below works for open-auth nodes like
`https://dev.dwn.enbox.id`; servers with a real login flow need an app-owned UI
(see <https://enbox.id/docs/guides/auth#sync-a-headless-app-to-a-remote-dwn>):

```ts
import { Enbox } from '@enbox/api';
import { AuthManager } from '@enbox/auth';
import { TaskBoardModule } from './features/tasks/module.js';

export async function connectHeadlessVault(password: string): Promise<Enbox> {
  const auth = await AuthManager.create({
    password,
    dwnEndpoints        : ['https://dev.dwn.enbox.id'],
    identitySyncModules : [TaskBoardModule.definition.module],
    registration        : {
      // The development DWN answers the authorize request with `{ code, state }` JSON.
      onProviderAuthRequired: async ({ authorizeUrl }) => {
        const response = await fetch(authorizeUrl);
        if (!response.ok) {
          throw new Error(`DWN registration failed (${response.status}).`);
        }
        return response.json() as Promise<{ code: string; state: string }>;
      },
    },
  });
  const session = (await auth.restoreSession())
    ?? (await auth.connectVault({ createIdentity: true }));
  const unsubscribe = auth.on('state-change', () => {});
  unsubscribe();
  return Enbox.fromSession(session);
}
```

### 7. Self-hosting `@enbox/dwn-server` (Docker Compose & SQLite)

`packages/dwn-server/docker-compose.yaml` ships with localhost development
defaults (`DWN_BASE_URL=http://localhost:3000`, `DWN_ADMIN_TOKEN=dev-admin-token`,
`POSTGRES_PASSWORD=dwn_password`, and a local Pkarr relay). Always override
secrets, `DWN_BASE_URL`, TLS, and remove local `DID_DHT_GATEWAY_URI` /
`DID_DHT_ALLOW_PRIVATE_GATEWAY` overrides before serving public traffic:

```bash
# Docker Compose (local dev stack — override secrets/URL/TLS before public exposure):
git clone https://github.com/enboxorg/enbox.git
cd enbox/packages/dwn-server
DWN_ADMIN_TOKEN="$(openssl rand -hex 32)" \
POSTGRES_PASSWORD="$(openssl rand -hex 24)" \
docker compose up -d --build

# Or standalone SQLite from source (install & build workspace packages first;
# setting SQL DWN_STORAGE activates the tenant gate, so enable a registration
# method such as PoW and set DWN_TTL_CACHE_URL to the same SQL URL):
git clone https://github.com/enboxorg/enbox.git
cd enbox
bun install
bun run build
DWN_BASE_URL=https://dwn.example.com \
DWN_ADMIN_TOKEN="$(openssl rand -hex 32)" \
DWN_STORAGE=sqlite://data/dwn.db \
DWN_TTL_CACHE_URL=sqlite://data/dwn.db \
DWN_REGISTRATION_PROOF_OF_WORK_ENABLED=true \
bun run --filter @enbox/dwn-server server
```

## Hosted Infrastructure & Environments

| Environment | Wallet URL | Default DWN Endpoint(s) | Registration | Durability |
| --- | --- | --- | --- | --- |
| **Development (SDK default)** | `https://dev-wallet.enbox.id` | `https://dev.dwn.enbox.id` | `provider-auth-v0` (free, no invite) | **Ephemeral — data may be wiped without notice** |
| **Self-Hosted Production (recommended today)** | Self-hosted / custom wallet | `https://dwn.yourdomain.com` | Operator-defined (PoW, ToS, OAuth, blind token) | Operator-managed |
| **Enbox Cloud (Managed preview)** | `https://wallet.enbox.id` | `https://cf-east.dwn.enbox.id`, `https://cf-west.dwn.enbox.id` | `blind-token-v1` (invite-only; invite portal coming soon) | Persistent |
| **Local HTTP (`localhost:3000`)** | Local `web-wallet` on `http://localhost:5174` | `http://localhost:3000` | Server-defined | Local only |

## Canonical Links

- **Docs home:** <https://enbox.id/docs>
- **5-Minute Quickstart:** <https://enbox.id/docs/quickstart>
- **Core Concepts:** <https://enbox.id/docs/concepts>
- **Manual Browser Setup:** <https://enbox.id/docs/guides/browser-dapp>
- **React Guide:** <https://enbox.id/docs/packages/react>
- **Wallets Overview:** <https://enbox.id/docs/guides/wallets>
- **Custom Wallet Guide:** <https://enbox.id/docs/guides/custom-wallet>
- **Hosting & Environments:** <https://enbox.id/docs/guides/hosting>
- **Troubleshooting:** <https://enbox.id/docs/guides/troubleshooting>
- **API Reference:** <https://enbox.id/docs/api> (`/browser`, `/react`, `/modules-and-stores`, `/auth-and-connect`)
- **Live Demo:** <https://demo-dapp.enbox.id>
- **Wire Specifications:**
  - Enbox DWN Specification: <https://dwn-spec.enbox.id>
  - DWN Transport Specification: <https://dwn-transport-spec.enbox.id>
  - DWN Sync Specification: <https://dwn-sync-spec.enbox.id>
  - Enbox Connect Specification: <https://connect-spec.enbox.id>
- **GitHub Organization:** <https://github.com/enboxorg> (`enbox`, `enbox-react`, `web-wallet`, `dapp-demo`, `enbox-rust-core`)

## Hard Rules for Agents

1. **Use Enbox packages and `*.enbox.id` domains only:** Never generate legacy
   pre-Enbox `Web5` APIs or `web5://` URIs, never emit `.org` domain variants,
   and never emit retired Cloudflare Pages preview URLs. Always use `@enbox/*`
   packages and canonical `*.enbox.id` domains.
2. **Always include `@latest` in scaffolding commands:** Use
   `bun create @enbox/dapp@latest` or `npm create @enbox/dapp@latest` (and run
   `bun install` / `npm install` after scaffolding — the generator does not
   auto-install packages).
3. **Never invent unverified symbols:** Verify imports against
   <https://enbox.id/docs/api> (no `Enbox.connect`, `useEnbox`, `useQuery`,
   `useRecord`, or `AuthManager.off`).
4. **Never expose dev Docker Compose defaults publicly:** Always override
   `DWN_ADMIN_TOKEN`, `POSTGRES_PASSWORD`, `DWN_BASE_URL`, TLS, and remove
   local Pkarr relay overrides.
5. **Protect user data in troubleshooting advice:** Never tell users to wipe
   shared wallet browser storage without warning that wallet profile export
   saves only keys/identity metadata (not app records) and clearing a wallet
   origin affects every app and profile using that wallet.
