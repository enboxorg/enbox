# Agent guide — Enbox monorepo

Single source of truth for agents and contributors working in this repo (`CLAUDE.md` redirects here).

Enbox is a **Bun (>=1.4.5)** TypeScript monorepo for **Decentralized Web Nodes (DWN)**, **DIDs** (`did:dht`, `did:jwk`, `did:web`), and application SDKs.

## Inviolable rule: never weaken production code for tests

Never loosen production code or add defensive null/undefined checks, try/catch blocks, or early returns solely to satisfy stubbed or mocked tests. If a test breaks after a production change, fix the test or its stubs so production stays strict.

## Application architecture (WebSocket & worker-first)

Follow these defaults across browser, desktop, CLI, and server apps:

- **Browser dapps:** Follow [`apps/docs/content/docs/guides/browser-dapp.mdx`](apps/docs/content/docs/guides/browser-dapp.mdx) and [`docs/architecture/browser-dapps.md`](docs/architecture/browser-dapps.md).
  - Install `@enbox/browser` (plus `@enbox/react` for React). Do not add Node-global, `process`, dynamic-import, or IIFE shims for Enbox.
  - **Service-worker-first startup:** Bundle one app-owned service worker (`src/sw.ts`) that calls `activatePolyfills()` and guards Workbox precaching with `if (import.meta.env.PROD)` so Vite dev mode stays fresh. Await `prepareBrowser()` before mounting the UI or initializing Enbox.
  - **Runtime ownership:** Keep one page-lifetime `createApplication({ stores, wallet, connection: { monitor: { autoRefresh: {} } } })` owner. The **page** owns the session, live views, and WebSockets; the **service worker** owns DRL fetch interception and the offline shell (browsers can terminate workers between events).
  - **WebSocket-first live data:** Declare collections and commands with `defineStore()` (`modules.x.collection(...)` / `observe()`). Omit `sync` so live WebSocket sync and durable-feed reconciliation run by default. Use `records.subscribe()` for append-only streams and `query()` for one-shot searches. Never poll on timers.
  - Keep the default browser Level/IndexedDB storage stack. Verify a first visit in a clean browser profile with a wallet that already owns a record: that record must appear after approval, before any reload.
- **Headless / CLI apps:** Use `@enbox/api` (or `@enbox/cli`) with `defineStore()` + `createApplication()` (or `createConnectionStore()`), keeping live WebSocket sync on by default.
- **Multi-party collaboration:** Use typed shared contexts (`@enbox/contexts`, see [`apps/docs/content/docs/packages/api.mdx#shared-contexts`](apps/docs/content/docs/packages/api.mdx#shared-contexts)) instead of manually routing foreign-tenant calls.

## Contributor workflow

1. **Work in a fresh worktree off `origin/main`:** Never modify or run destructive git commands on the primary checkout.
   ```bash
   git fetch origin
   git worktree add ../enbox-<short-task> -b <type>/<short-desc> origin/main
   cd ../enbox-<short-task> && bun install
   ```
   Branch prefixes: `fix/`, `feat/`, `chore/`, `docs/`, `perf/`. Remove the worktree after the PR merges.
2. **Always open a PR (`main` is protected):** Commit with conventional messages (`<type>(<scope>): <summary>`), push, and open a PR with `gh pr create`.
   - Keep PR bodies concise and reviewer-focused: state what changed and why.
   - Do not include boilerplate **Test plan** / **Validation** sections for routine CI checks; mention only manual or non-standard verification (e.g. visual checks, benchmarks).
   - `gh pr edit --body` silently fails; update PR bodies via REST instead:
     ```bash
     gh api repos/enboxorg/enbox/pulls/<PR_NUMBER> -X PATCH -F body=@pr-body.md
     ```
3. **Watch CI through to green:** Run `gh pr checks <PR_NUMBER> --watch`. Reproduce failures locally and fix forward (including SonarCloud Quality Gate and coverage regressions). Only re-run genuine infrastructure flakes. **Do not merge unless the user explicitly asks.**

## Workspace map

Build order flows top-to-bottom (`turbo.json` handles `^build` automatically):

| Package | Role |
|---|---|
| `@enbox/common` | Shared utilities, TTL cache, LevelDB helpers |
| `@enbox/crypto` | Cryptographic primitives (Ed25519, X25519, secp256k1, AES, JWE) |
| `@enbox/dids` | DID creation and resolution (`did:dht`, `did:jwk`, `did:key`, `did:web`) |
| `@enbox/dwn-sdk-js` | Core DWN engine, message handlers, JSON Schemas (**style gold standard**) |
| `@enbox/dwn-sql-store` | PostgreSQL/MySQL/SQLite DWN stores and DWN Kysely migrations |
| `@enbox/connect` | Isomorphic connect handshake kernel (JWE envelope, SAS, relay transport) |
| `@enbox/dwn-clients` | DWN HTTP/WebSocket JSON-RPC and registration clients |
| `@enbox/dwn-server` | Multi-tenant HTTP/WebSocket DWN server, admin API, server migrations |
| `@enbox/agent` | Identity vault, key/DID stores, local DWN, sync engine, connect approval |
| `@enbox/local-node` | Shell-agnostic local DWN node runtime and headless CLI |
| `@enbox/auth` | `AuthManager`, sessions, vault/wallet connect flows, storage adapters |
| `@enbox/api` | High-level typed SDK (`defineModule`, `defineStore`, `createApplication`) |
| `@enbox/modules` | Shared reusable module definitions |
| `@enbox/module-codegen` | TypeScript codegen CLI from module definitions and schemas |
| `@enbox/browser` | Browser entrypoint: `@enbox/api` + wallet connect popups + DWeb/SW polyfills |
| `@enbox/cli` | Terminal entrypoint and relay wallet connect handler |
| `@enbox/dwn-server-admin-ui` | Bundled Preact admin UI assets for `dwn-server` |
| `@enbox/electrobun-dwn` | Private desktop shell (excluded from root `bun run build`) |
| `apps/docs` | Public splash page (`enbox.id`) and docs (Next.js + Fumadocs + **Biome**, excluded from root ESLint/build/test) |

**Core agent invariants:**
- **Two-layer encryption:** (1) `HdIdentityVault` encrypts the BIP-39 agent DID with PBKDF2 + AES-256-GCM CompactJWE. (2) Module types with `encryptionRequired: true` encrypt record payloads with AES-256-CTR wrapped via X25519-HKDF-SHA256+A256KW to per-path keys injected as `$keyAgreement`, with no plaintext fallback.
- **Tenant scoping:** `agent.agentDid` is the agent's own identity; multi-tenant store keys separate tenants with `TENANT_SEPARATOR` (`^`).

## Pre-push checks & testing

Before pushing, lint, build, and test affected packages:

```bash
bun run dev:ensure   # starts did:dht gateway + live-reload :3000 DWN server + writes .env.test
bun run build
bun run lint         # auto-fix with: bun run lint:fix
bun run test:node
```

Package-specific runners:
- **`@enbox/browser`** (Vitest browser runner): `bun run --filter @enbox/browser test:browser`
- **`@enbox/dwn-sql-store`** (no `test:node` script): `bun run --filter @enbox/dwn-sql-store test`
- **Database-backed suites** (`dwn-sql-store`, `dwn-server`): start Postgres/MySQL/NATS/MinIO with `scripts/dev.sh infra` (see [`docs/TESTING.md`](docs/TESTING.md))
- **`apps/docs`** (Biome + Next.js, never ESLint): `bun run --filter @enbox/docs lint && bun run --filter @enbox/docs types:check && bun run docs:build`

## Coding & test style

Match `packages/dwn-sdk-js` and the root `eslint.config.cjs`:
- Type imports first, value imports second; both sorted alphabetically; `.js` extension on all relative imports.
- Align colons in multi-key object literals (`key-spacing`).
- Explicit return types on functions/methods; explicit `public`/`private`/`protected` on class members; `_` prefix on private fields; curly braces on all `if` statements; strict `!== undefined` checks.
- Kebab-case filenames (`store-data.ts`) and `.spec.ts` `bun:test` files (use unique `testDataLocation` per suite and close LevelDB handles in `afterAll`).
- Use `DwnError` + `DwnErrorCode` in `dwn-sdk-js`; `TODO` comments in `dwn-sdk-js` and `dwn-server` must reference a GitHub issue.

## Releases (Changesets)

Never bump `package.json` versions manually and **never run `changeset version` locally** — CI (`release.yml` + `scripts/publish.sh`) handles versioning and publishing. For any releasable package change (including breaking APIs — Enbox is greenfield), add a `patch` changeset file:

```markdown
---
"@enbox/api": patch
---

feat: short summary of the change
```

Verify with `bunx changeset status`. Test-only and `apps/docs`-only changes do not need a changeset.

## Deeper references

- Browser runtime boundary: [`docs/architecture/browser-dapps.md`](docs/architecture/browser-dapps.md)
- Browser dapp recipe: [`apps/docs/content/docs/guides/browser-dapp.mdx`](apps/docs/content/docs/guides/browser-dapp.mdx)
- Sync engine vocabulary: [`docs/architecture/sync-vocabulary.md`](docs/architecture/sync-vocabulary.md)
- SQL migrations (DWN store vs. server): [`docs/MIGRATIONS.md`](docs/MIGRATIONS.md)
- Local test infrastructure & coverage: [`docs/TESTING.md`](docs/TESTING.md)
- Self-hosting & local Docker Compose: [`docs/HOSTING.md`](docs/HOSTING.md), [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)
- Docs site workflow: [`apps/docs/README.md`](apps/docs/README.md)
- Private ops (`cf-dwn`, AWS/Terraform) live in `enboxorg/enbox-internal`; `@enbox/dwn-relay` lives in `enboxorg/dwn-relay`.
