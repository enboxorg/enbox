<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/enbox-mark-dark.svg">
    <img alt="Enbox" src="./assets/enbox-mark-light.svg" width="40">
  </picture>
</p>

<h1 align="center">en<strong>b</strong>ox</h1>

<p align="center">
  <strong>Personal data storage for web apps.</strong>
</p>

<p align="center">
  <a href="https://enbox.id">Website</a> &middot;
  <a href="https://enbox.id/docs">Docs</a> &middot;
  <a href="https://demo-dapp.enbox.id">Live Demo</a> &middot;
  <a href="https://enbox.id/AGENTS.md">AGENTS.md</a> &middot;
  <a href="https://www.npmjs.com/package/@enbox/browser">npm</a>
</p>

<p align="center">
  <a href="https://github.com/enboxorg/enbox/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/enboxorg/enbox/ci.yml?branch=main&label=ci&style=flat-square&color=2ea043" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-545d69?style=flat-square" alt="License"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-Bun-f9f1e1?style=flat-square&logo=bun&logoColor=f9f1e1" alt="Bun"></a>
  <a href="https://www.npmjs.com/package/@enbox/browser"><img src="https://img.shields.io/npm/v/@enbox/browser?style=flat-square&label=%40enbox%2Fbrowser&color=357ec7" alt="npm"></a>
</p>

> [!CAUTION]
> **Research Preview (Not Production Ready)**
>
> Enbox is under active development and has not had an external security audit.
> APIs may break, and data on the hosted dev DWN (`https://dev.dwn.enbox.id`)
> may be wiped at any time without notice. Do not store sensitive or
> irreplaceable data yet. We are not accepting external contributions while the
> core APIs are still changing.

## What Enbox Provides

Enbox is a Bun/TypeScript monorepo for building apps on
[Decentralized Web Nodes](https://dwn-spec.enbox.id)
(DWNs, building on DIF DWN) and DIDs:

- **`@enbox/browser`:** Browser SDK with typed modules, live stores, wallet connect, and DWeb service-worker helpers.
- **`@enbox/api` & `@enbox/cli`:** Platform-neutral SDK and CLI helpers for Node, Bun, and headless tools.
- **`@enbox/agent` & `@enbox/auth`:** Encrypted identity vault, local DWN, live WebSocket sync, and session management.
- **`@enbox/dwn-server`:** Self-hostable multi-tenant DWN server over HTTP and WebSockets (LevelDB, SQLite, PostgreSQL, MySQL).
- **Shared primitives:** `@enbox/dids`, `@enbox/crypto`, `@enbox/dwn-sdk-js`, `@enbox/modules`, and `@enbox/module-codegen`.

## Quick start (browser dapp)

Enbox browser apps use a **service-worker-first, WebSocket-first** setup:

```bash
bun add @enbox/browser
```

1. **Service worker (`src/sw.ts`):** intercepts DWeb fetches (`activatePolyfills()`) and precaches the offline shell in production:

```ts
import { activatePolyfills } from '@enbox/browser';

activatePolyfills();
```

2. **Page runtime (`src/main.ts`):** waits for the worker, then keeps one `createApplication()` owner for the page lifetime with live WebSocket-synced collections:

```ts
import {
  createApplication,
  defineModule,
  defineStore,
  prepareBrowser,
  recordCodecs,
} from '@enbox/browser';

const NotesModule = defineModule({
  definition: {
    module    : 'https://notes.example/v1',
    published : false,
    types     : {
      note: {
        schema             : 'https://notes.example/schemas/note/v1',
        dataFormats        : ['application/json'],
        encryptionRequired : true,
      },
    },
    structure: { note: {} },
  } as const,
  codecs: {
    note: recordCodecs.json<{ title: string; body: string }>(),
  },
});

const NotesStore = defineStore({
  modules: { notes: NotesModule },
  create : ({ modules }) => ({
    notes: modules.notes.collection('note', { pagination: { limit: 50 } }),
  }),
});

await prepareBrowser('/sw.js', { registrationOptions: { type: 'module' } });

const app = createApplication({
  stores     : { notes: NotesStore },
  wallet     : { appName: 'Notes' },
  connection : { monitor: { autoRefresh: {} } },
});
await app.initialize();
```

See the [Browser Dapp Guide](https://enbox.id/docs/guides/browser-dapp) for the full Vite, Workbox, React (`@enbox/react`), and deployment setup. For Node/CLI apps, see [packages/api/README.md](./packages/api/README.md) and [enbox.id/docs](https://enbox.id/docs).

## Runtime Model

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/dwn-flow-dark.svg">
  <img alt="DWN sync flow: app to local DWN to remote DWN to other devices" src="./assets/dwn-flow-light.svg">
</picture>

1. The app writes to an on-device local DWN (IndexedDB/LevelDB) so it works offline.
2. The agent signs DWN messages with the active DID and encrypts records when `encryptionRequired: true`.
3. Live WebSocket sync pushes and pulls records with the user's remote DWN.
4. Other devices and authorized apps converge through the same remote DWN.

## Dev DWN & Self-Hosting

Use the public development DWN for prototyping and testing (free, no invite required, SDK default):

| Node | URL | Notes |
| --- | --- | --- |
| Public Dev DWN | `https://dev.dwn.enbox.id` | Free, open-auth (`provider-auth-v0`), HTTP + WebSocket. **Data may be wiped at any time without notice.** |

Run a local development stack with `@enbox/dwn-server`:

```bash
git clone https://github.com/enboxorg/enbox.git
cd enbox/packages/dwn-server
docker compose up -d --build
```

The compose file ships with local development defaults (`localhost:3000`, `dev-admin-token`, `dwn_password`). Override secrets, `DWN_BASE_URL`, TLS, and registration settings before exposing a node publicly — see [docs/HOSTING.md](./docs/HOSTING.md), [SELF-HOSTING.md](./SELF-HOSTING.md), and the [Hosting guide](https://enbox.id/docs/guides/hosting).

## Packages

| Package | Role |
| --- | --- |
| [`@enbox/browser`](./packages/browser) | Browser entrypoint: app runtime, wallet connect, service-worker helpers |
| [`@enbox/api`](./packages/api) | High-level SDK: modules, stores, live views, records |
| [`@enbox/auth`](./packages/auth) | Headless auth, vault connect, wallet connect, session restore |
| [`@enbox/cli`](./packages/cli) | CLI helpers and relay wallet connect handler |
| [`@enbox/modules`](./packages/modules) | Shared module definitions and JSON Schemas |
| [`@enbox/module-codegen`](./packages/module-codegen) | TypeScript generation from module definitions and schemas |
| [`@enbox/agent`](./packages/agent) | Identity vault, key management, local DWN, sync engine |
| [`@enbox/dids`](./packages/dids) | DID creation and resolution |
| [`@enbox/crypto`](./packages/crypto) | Crypto primitives, JWE, local key management |
| [`@enbox/common`](./packages/common) | Shared utilities and storage helpers |
| [`@enbox/dwn-sdk-js`](./packages/dwn-sdk-js) | Core DWN engine and message handlers |
| [`@enbox/dwn-clients`](./packages/dwn-clients) | DWN HTTP/WebSocket clients and registration client |
| [`@enbox/dwn-server`](./packages/dwn-server) | Multi-tenant DWN server |
| [`@enbox/dwn-sql-store`](./packages/dwn-sql-store) | SQL-backed DWN storage |

`@enbox/dwn-relay` lives in a separate repository: <https://github.com/enboxorg/dwn-relay>.

## Development

```bash
bun install
bun run build
bun run lint
bun run dev:ensure   # starts local did:dht gateway + :3000 DWN server + .env.test
bun run test:node
```

See [AGENTS.md](./AGENTS.md) for contributor workflow and style rules, and [docs/TESTING.md](./docs/TESTING.md) for database-backed suites and browser tests.

## Security

Do not open public issues for security vulnerabilities. Report vulnerabilities privately via [GitHub Security Advisories](https://github.com/enboxorg/enbox/security/advisories/new) or see [SECURITY.md](./SECURITY.md) for details.

## License

[Apache-2.0](./LICENSE)

## Resources

- [Website & Documentation](https://enbox.id) · [Docs](https://enbox.id/docs) · [Live Demo](https://demo-dapp.enbox.id) · [AGENTS.md](https://enbox.id/AGENTS.md)
- [Module composition](./docs/MODULE-COMPOSITION.md)
- [Enbox DWN Specification](https://dwn-spec.enbox.id) (building on DIF DWN)
- [DWN Transport Specification](https://dwn-transport-spec.enbox.id)
- [DWN Sync Specification](https://dwn-sync-spec.enbox.id)
- [Enbox Connect Specification](https://connect-spec.enbox.id)
- [DID Core Specification](https://www.w3.org/TR/did-core/)

<sub>This monorepo consolidates packages from the [decentralized-identity](https://github.com/decentralized-identity) organization, including [dwn-sdk-js](https://github.com/decentralized-identity/dwn-sdk-js), [dwn-server](https://github.com/decentralized-identity/dwn-server), [dwn-sql-store](https://github.com/decentralized-identity/dwn-sql-store), and upstream DIF TypeScript SDK packages.</sub>
