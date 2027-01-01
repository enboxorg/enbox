# @enbox/common

## 0.1.12

### Patch Changes

- [#2025](https://github.com/enboxorg/enbox/pull/2025) [`033fe1b`](https://github.com/enboxorg/enbox/commit/033fe1b525d8b226d6cbf3ab194811e13e44b5e7) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Scrub legacy `web5` and `.pages.dev` references across packages, update internal vault store module and schema URIs to remove the legacy `/web5/` path segment, and link package READMEs to canonical `enbox.id` documentation and specifications.

## 0.1.11

### Patch Changes

- [#1974](https://github.com/enboxorg/enbox/pull/1974) [`4613f5a`](https://github.com/enboxorg/enbox/commit/4613f5a65e846b2d297a079a45215e92366706d1) Thanks [@LiranCohen](https://github.com/LiranCohen)! - refactor(dwn-clients): remove DidRpc, deduplicate transports, and use explicit exports
  
  - `@enbox/common`: export `isPlainObject()`, `normalizeHttpEndpoint()`, and `isHttpUrl()`.
  - `@enbox/dwn-clients`:
    - Remove the orphaned `DidRpc` subsystem (`DidRpc`, `DidRpcMethod`, `DidRpcRequest`, `DidRpcResponse`, `RpcStatus`, `EnboxRpcClient.sendDidRequest()`, `HttpEnboxRpcClient`, `WebSocketEnboxRpcClient`) and move optional `close?(): Promise<void>` onto `DwnRpc` (implemented directly on `HttpDwnRpcClient` and `WebSocketDwnRpcClient`).
    - Remove broken `SerializableDwnMessage`, narrow `DwnRpcRequest.message` to `GenericMessage | { toJSON(): GenericMessage }` (matching `DwnReplicationApplyRequest.message`), and remove redundant internal wrappers (`estimatedWsJsonRpcPayloadBytes`, `getBearerTokenForUrl`).
    - Route `EnboxRpcClient.getServerInfo()` through the same endpoint-aware transport selection as `sendDwnRequest()`, and preserve explicit routing query parameters on WebSocket `getServerInfo()` while stripping credentials, hash fragments, trailing path slashes, and private `token`/`localNodeToken` parameters.
    - Replace wildcard re-exports in `src/index.ts` with explicit named exports, pruning internal `rpc-auth` (`normalizeDwnRpcAuthEndpoint`, `getBearerTokenForUrl`, `attachBearerToken`, `withLocalNodeTokenQuery`), `ws-payload-size` (`DEFAULT_MAX_WS_RAW_RECORD_DATA_BYTES`, `WS_JSON_RPC_ENVELOPE_BYTES`, `base64UrlEncodedLength`, `estimatedWsJsonRpcPayloadBytes`, `utf8ByteLength`), and `isTerminalJsonRpcErrorCode` helpers while preserving all public client, wire, framing, server-info, and registration exports (including `parseJson`).
    - Deduplicate internal JSON-RPC error throwing, transport lookup, HTTP registration POSTs, stream reader adaptation, and jittered backoff; hoist `TextDecoder`/`TextEncoder` instances; drop the direct `@enbox/crypto` dependency in favor of native Web Crypto.
  - `@enbox/agent`: align `connect-module-preparation.ts`, `sync-admit-closure.ts`, and `sync-messages.ts` with the tightened `DwnRpcRequest.message` type.
  - `@enbox/auth`: remove dead `sendDidRequest` delegation from `LocalDwnAuthenticatedRpcClient`.

- [#1966](https://github.com/enboxorg/enbox/pull/1966) [`bb962c7`](https://github.com/enboxorg/enbox/commit/bb962c728ba2fa32440fb77335723ce8767d9465) Thanks [@LiranCohen](https://github.com/LiranCohen)! - refactor: delegate signing primitives, HKDF, canonical JSON, and hex helpers in `@enbox/dwn-sdk-js` to `@enbox/crypto` and `@enbox/common`, removing the direct `@noble/curves` dependency, orphaned `MemoryCache`, `HdKey.deriveKeyUsingHkdf`, and duplicate `Secp256k1`/`Secp256r1` root exports; hoist `Convert.toHex()` lookup table to module scope in `@enbox/common`

- [#1981](https://github.com/enboxorg/enbox/pull/1981) [`258da7a`](https://github.com/enboxorg/enbox/commit/258da7a4e9a0afcbca32eab737bda5a88ff61c45) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Clean up foundation browser bundles, break remaining runtime ESM cycles, deduplicate helpers, and tighten root exports:
  
  - **`@enbox/common`**: removed unused `isDefined` and `FixedLengthArray` exports and the unexported `build:browser` script (`dist/browser.mjs`).
  - **`@enbox/crypto`**: removed `canonicalize` (use `canonicalJsonStringify` from `@enbox/common`), `isCipher`, and the `P256` alias (use `Secp256r1`); stopped exporting internal helpers `_resetWebCryptoAesKwDetection`, `isValidJweHeader`, `generateCek`, and `JweKeyManagement` from the package root; removed the unexported `build:browser` script (`dist/browser.mjs` / `dist/utils.js`); broke the `x25519` <-> `utils` ESM cycle.
  - **`@enbox/dids`**: removed `build:browser`, `exports["."].browser` (`dist/browser.mjs`), and the unused `./utils` subpath (use the standard ESM entrypoint and root `utils` export); stopped re-exporting `DidKeyUtils` and 23 internal `did:dht` DNS/PKARR/BEP44 helpers from the root entrypoint while keeping `identityKeyToIdentifier` and public `did:dht` types exported.
  - **`@enbox/connect`**: removed 5 internal root exports (`signJwt`, `verifyJwt`, `VerifyJwtResult`, `resolveDelegatePortableDid`, `CONNECT_RESPONSE_TTL_SECONDS`), broke the `envelope` <-> `owner-authentication` ESM cycle via `uri.ts`, and replaced local plain-object guards with `isPlainObject` from `@enbox/common`.
  - **`@enbox/agent`**: updated `AgentDidApi.update()` to use `canonicalJsonStringify` from `@enbox/common`.

## 0.1.10

### Patch Changes

- [#1936](https://github.com/enboxorg/enbox/pull/1936) [`7293399`](https://github.com/enboxorg/enbox/commit/72933999dca48ea493c9b18777cb6f68bba37f7f) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Require Bun 1.4.5 or newer, upgrade runtime dependencies to their latest supported releases, replace deprecated packages (`prom-client` with `@prometheus-io/client`, `preact-router` with `preact-iso`), move `ajv` to a build-time dev dependency in `@enbox/dwn-sdk-js`, and remove all lockfile overrides.

## 0.1.9

### Patch Changes

- [#1800](https://github.com/enboxorg/enbox/pull/1800) [`672a966`](https://github.com/enboxorg/enbox/commit/672a96673e9f7532137d22023db8c1b70e730f3a) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Require Bun 1.4.4 or newer for the patched TLS runtime and update browser test dependencies.

## 0.1.8

### Patch Changes

- [#1706](https://github.com/enboxorg/enbox/pull/1706) [`73dff1d`](https://github.com/enboxorg/enbox/commit/73dff1dfba71ca1b0cce76aa9649323d7455a89f) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: make HTTP retry backoff abortable and bound untrusted retry delays

## 0.1.7

### Patch Changes

- [#1668](https://github.com/enboxorg/enbox/pull/1668) [`ab6cbfd`](https://github.com/enboxorg/enbox/commit/ab6cbfdd236af8fbf291a6307ac1e56e64f4c1e9) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Preserve transient DID gateway failures through endpoint discovery, signing-method lookup, and local key and grant reads. Defer dependent sync and connection-monitor work until its next recovery attempt, keeping confirmed authorization and trusted cached DID documents available during an outage while retaining diagnostics for unexpected failures. Keep redirect and URL-handling failures distinct from transport failures so they cannot trigger retained DID fallback.

- [#1659](https://github.com/enboxorg/enbox/pull/1659) [`19f8374`](https://github.com/enboxorg/enbox/commit/19f83745aee9e274cd33f71f0c9fe0b382180396) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Skip DID-DHT Pkarr reads while a browser explicitly reports that it is offline, return a machine-readable transient resolution cause without caching the failure, and share the negative connectivity hint with WebSocket transport.

## 0.1.6

### Patch Changes

- [#1584](https://github.com/enboxorg/enbox/pull/1584) [`aa2f44c`](https://github.com/enboxorg/enbox/commit/aa2f44c13245b76e3494974a63a94e6416b26ee5) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add the typed shared-context application contract. Applications declare ordered
  role groups once, then use context-bound CRUD, queries, views, path-set change
  subscriptions, membership, delivery health, invitations, and durable accepted
  context catalogs without handling tenants, grants, role records, encryption
  keys, or feed cursors. Invitation discovery uses a bounded newest-first inbox;
  unsolicited records can crowd out older invitations. Pagination continuation
  and automatic junk cleanup are not yet available.

  Role-authorized feeds now support delegated callers and bounded encrypted
  bootstrap dependencies. The sync engine persists one pull-only exact-context
  source at the verified role and endpoint, pauses instead of advancing past
  inadmissible data, and exposes explicit context refresh, forget, and leave.
  Paused sources re-check their ordered roles at that endpoint; re-following is
  the explicit way to select a different endpoint or role group.

  Typed records add cursor-free pages, bounded initial change replay, shallow
  conflict-aware patches, tombstone-aware deletes, and one observable view
  lifecycle. `@enbox/browser` now re-exports `DataForPath` alongside the existing
  typed application types, removing the need for a second API-package import.

  Pre-release view names now match that final lifecycle: use `getState()` and
  `RecordViewState` instead of `getSnapshot()` and `RecordViewSnapshot`; inspect
  `status` to distinguish loading, ready, and error. `ready` means locally usable,
  while `current` reports freshness. Use `RecordPage.next()` instead of supplying
  raw pagination cursors or deriving them from a `Record`. Connection replication
  state is `syncing`, `caught-up`, or `error`.

  Remove the obsolete high-level permission-record wrappers; advanced permission
  operations remain available through `Enbox.agent.permissions`. Remove the
  manual `Record.send()`, `Record.store()`, `Record.import()`, and `Protocol.send()`
  lifecycle. High-level creates and mutations now always persist; their `store`
  and `signAsOwner` controls are removed. Exact-message workflows remain available
  through the raw agent and `DwnApi`. Remove the unimplemented VC facade and
  `EnboxAgent.sendDidRequest()` stub; DID operations remain on `agent.did`.

  An existing delete tombstone is reused only when it was signed under the
  effective role, already satisfies the requested prune strength, and does not
  need an explicitly different timestamp. Context-bound deletion treats a
  canonical conflict with an existing tombstone as converged, while a plain
  scoped 404 still throws because it does not prove context authority.

  `DwnDataStore` is now abstract and owns record enumeration; subclasses provide
  protocol metadata, object identity, validation, and optional payload loading.
  Remove the internal-purpose `definitionsEqual` and `stripEncryptionBlocks`
  exports; protocol installation and manifest checks compare definitions
  automatically.

  Shared internal implementations replace duplicate canonicalization, protocol
  walking, configure lookup, encryption-control matching, connection-status
  reads, and validator schema ordering.

## 0.1.5

### Patch Changes

- [#1403](https://github.com/enboxorg/enbox/pull/1403) [`ca04167`](https://github.com/enboxorg/enbox/commit/ca04167e6e6e61eea56eedd5eb7acbc3b909fd4c) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix browser message-store writes so tabs, workers, and service workers sharing one IndexedDB database cannot assign the same replication-log position or overwrite each other's fingerprints

## 0.1.4

### Patch Changes

- [#1306](https://github.com/enboxorg/enbox/pull/1306) [`28407c2`](https://github.com/enboxorg/enbox/commit/28407c2fe21b5dab27a42c1ccef6786be6b8c211) Thanks [@poindex-bot](https://github.com/poindex-bot)! - chore: resolve SonarCloud type/class-hygiene and test-quality findings

  Behavior-preserving cleanup (no functional changes):

  - **readonly** on public static / constructor-only members (S1444, S2933)
  - **named type aliases** for repeated inline unions (S4323)
  - **more specific test assertions** — `toBeInstanceOf` / `toBeNull` / `toHaveLength` (S5906)
  - merged identical conditional branches (S1871), `String.raw` (S7780), `.dataset` /
    `.remove()` DOM APIs (S7761/S7762), class-field init (S7757), `self`→lexical-`this`
    arrow closures (S7740), removed redundant `| undefined` (S4782), removed an
    unnecessary regex escape (S6535), documented intentional no-op methods (S1186),
    nested-template extraction (S4624), and a `role="button"` span → real `<button>`
    in the admin UI (S6819).

  Redundant-type-alias findings (S6564) on exported public API types, duplicated-code
  findings (S4144) needing design judgment, deprecated-API swaps without a drop-in
  replacement (S1874), and a few tests needing author intent were deliberately left
  for follow-up rather than risk breaking API or behavior.

- [#1335](https://github.com/enboxorg/enbox/pull/1335) [`1e8c7bb`](https://github.com/enboxorg/enbox/commit/1e8c7bb3e6b2df88ca3a6630c4bbdf408bedaefb) Thanks [@LiranCohen](https://github.com/LiranCohen)! - refactor: resolve SonarCloud maintainability findings — remove redundant type aliases (`KeyIdentifier`, `AlgorithmIdentifier`, `MulticodecCode`, `LinkId`, `DataStoreListParams`, `JsonRpcParams`, `ConnectRequest`/`ConnectResponse`, `AudienceDeliveryMessage`), extract a nested ternary in the browser connect modal, and convert early-return test skips to `test.skipIf()`

- [#1303](https://github.com/enboxorg/enbox/pull/1303) [`e22ac1d`](https://github.com/enboxorg/enbox/commit/e22ac1d30c09f7bce3bc4e634a4d5c7cdf95603e) Thanks [@poindex-bot](https://github.com/poindex-bot)! - chore: resolve mechanical SonarCloud maintainability findings

  Behavior-preserving cleanup across the monorepo clearing the bulk of Sonar's
  maintainability findings (no functional changes):

  - `node:` protocol prefixes on Node built-in imports (S7772)
  - `export…from` re-exports (S7763)
  - `switch` → `if` where simpler, preserving all cases/defaults (S1301)
  - nested ternary extraction (S3358), nullish coalescing where falsy-safe (S6606/S6644),
    optional chaining (S6582), `.at()` (S7755), `for…of` (S4138), `else if` (S6660),
    `.includes()`/`.findLast()`/`Math.max()` (S7765/S7750/S7766)
  - `structuredClone()` over `JSON.parse(JSON.stringify())` (S7784)
  - `Set` for existence checks (S7776), combined `Array#push` calls (S7778)
  - `TypeError` for post-type-check throws, with messages (S7786/S7722)

  Verified: full monorepo build + lint clean; crypto, common, dwn-sdk-js, dids,
  dwn-clients, protocol-codegen, auth, api, and agent test suites all green.

## 0.1.3

### Patch Changes

- [#1215](https://github.com/enboxorg/enbox/pull/1215) [`cb7b51c`](https://github.com/enboxorg/enbox/commit/cb7b51c1ad3576fc8851e4ec41e55e46e5cb187f) Thanks [@poindex-bot](https://github.com/poindex-bot)! - fix: resolve SonarCloud maintainability issues (S3863/S6594)

  Behavior-preserving source cleanups:

  - S3863: merge duplicate `import` statements from the same module into a
    single statement (re-sorting to satisfy the repo's `sort-imports` rule).
  - S6594: use `RegExp.exec()` instead of `String#match()` for the non-global
    route/type regexes in the DWN server and `universalTypeOf`.

- [#1212](https://github.com/enboxorg/enbox/pull/1212) [`acd3d4e`](https://github.com/enboxorg/enbox/commit/acd3d4eb54e32cee199759c06db0cbe699780d41) Thanks [@poindex-bot](https://github.com/poindex-bot)! - fix: resolve remaining SonarCloud reliability issues (S7773/S7781/S7758/S6853/S8786)

  Behavior-preserving reliability hardening across packages:

  - Replace global `parseInt`/`isNaN` with `Number.parseInt`/`Number.isNaN` (S7773).
  - Replace `String#replace(/…/g)` and `split().join()` with `String#replaceAll` (S7781).
  - Prefer `String.fromCodePoint`/`String#codePointAt` in byte-range encoders (S7758).
  - Associate admin-UI form labels with their inputs via `for`/`id` (S6853).
  - Strip trailing slashes in the local-node `/info` handler with a linear loop
    instead of a backtracking-prone regex (S8786).

## 0.1.2

### Patch Changes

- [#1121](https://github.com/enboxorg/enbox/pull/1121) [`6660507`](https://github.com/enboxorg/enbox/commit/6660507d9fe4d1157c9afa2f870bd3f54b92c9f6) Thanks [@LiranCohen](https://github.com/LiranCohen)! - chore: dedupe runtime dependency versions and pin dependency declarations

- [#1148](https://github.com/enboxorg/enbox/pull/1148) [`3825320`](https://github.com/enboxorg/enbox/commit/38253204113d8d6110a4f97c8f0bfa2b79f16850) Thanks [@LiranCohen](https://github.com/LiranCohen)! - chore: replace ttlcache dependency with a local in-memory TTL cache tailored to Enbox's used API surface. Disposal callbacks are accepted through constructor options.

- [#1137](https://github.com/enboxorg/enbox/pull/1137) [`60f194e`](https://github.com/enboxorg/enbox/commit/60f194ea16cd8938635ee15e648b2c315ae366a7) Thanks [@LiranCohen](https://github.com/LiranCohen)! - chore: replace direct ms usage with a shared duration parser.

- [#1144](https://github.com/enboxorg/enbox/pull/1144) [`425cc9d`](https://github.com/enboxorg/enbox/commit/425cc9d6835f0cc75e90050ac23ceac65ebc3f46) Thanks [@LiranCohen](https://github.com/LiranCohen)! - chore: move the Level-backed common store behind a dedicated optional subpath.

## 0.1.1

### Patch Changes

- [#913](https://github.com/enboxorg/enbox/pull/913) [`400c70a`](https://github.com/enboxorg/enbox/commit/400c70ac2e7ed82a0adad86f3688e682f488bd62) Thanks [@LiranCohen](https://github.com/LiranCohen)! - perf(connect): single-flight DID resolver + connect.perf timing instrumentation

  - `@enbox/dids`: `UniversalResolver.resolve` now coalesces concurrent
    no-options resolutions of the same DID via an in-flight map. Without this, parallel
    callers (e.g. the wallet's `Promise.all`-fanned `prepareProtocol` calls)
    each issued an independent BEP44 lookup against the `did:dht` relay,
    multiplying wall-time by N and saturating per-host browser connection
    limits. A second concurrent resolution for the same DID now awaits the
    first instead of starting its own. Calls that pass per-resolution options
    still resolve independently so method-specific options cannot be mixed.

  - `@enbox/agent`: `submitConnectResponse` now emits `[connect.perf]`
    timing logs around the wallet-side critical path (delegate DID creation,
    permission grant fan-out, revocation grant creation/fan-out, response
    signing/encryption, callback POST, total) so operators can bisect remaining
    wall-time directly from wallet debug logs.

  - `@enbox/common`: add reusable `nowMs()` and `timed()` helpers for
    monotonic elapsed-duration measurement and success/failure timing logs.
    `sleep()` now explicitly clamps negative durations to `0`, matching its
    documented behavior without relying on runtime timeout coercion.

- [#928](https://github.com/enboxorg/enbox/pull/928) [`03899ca`](https://github.com/enboxorg/enbox/commit/03899ca7d20ad48b874f7e6253381f19cd7c3480) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add shared agent sessions and high-level Enbox connection helpers.

  **New surface in `@enbox/agent`:**

  - `AgentSession` class plus the `AgentSessionPrimitives` base, so the minimal `{ agent, did, delegateDid? }` session shape lives in one place. `AgentSessionPrimitives.agent` is typed as `EnboxPlatformAgent` (vault, sync, and secrets are part of every real session) so downstream consumers don't need a `hasSync`-style type guard.

  **New surface in `@enbox/api`:**

  - `Enbox.fromSession(session)` — synchronous, accepts any session-shaped object (including `AuthSession` and custom shapes).
  - `Enbox.connect(options?)` — asynchronous, creates an `AuthManager`, runs `auth.connect()`, and returns `{ auth, enbox, session }`. Owns the `AuthManager` lifecycle when it built the agent/storage itself: a single `await enbox.disconnect()` tears down vault + storage + sync. When the caller supplies a pre-built `agent` or `storage`, Enbox keeps its hands off the caller-owned resources.
  - For raw `{ agent, connectedDid }` access, use `new Enbox(params)` (the public constructor).
  - `Enbox.connect()` previously returned `Enbox` synchronously; it now returns `Promise<{ auth, enbox, session }>`. Existing callers that did `const enbox = Enbox.connect({ session })` should migrate to `const enbox = Enbox.fromSession(session)`, and `const enbox = Enbox.connect({ agent, connectedDid })` should migrate to `new Enbox({ agent, connectedDid })`.
  - Concurrency guard: two parallel `Enbox.connect()` invocations against the same `dataPath` reject the second with a clear domain-level error instead of racing on the LevelDB lock.
  - `enbox.disconnect()` is memoized — parallel calls share one teardown promise so `agent.sync.stopSync()` (and the optional `auth.shutdown()`) run exactly once.
  - `auth.shutdown()` failures during error recovery are surfaced via `console.warn` while the original `connect` error still propagates.

  **New surface in `@enbox/auth`:**

  - `AuthSession` is now an alias for `AgentSession` from `@enbox/agent` (`export { AgentSession as AuthSession } from '@enbox/agent'`). The constructor contract is unchanged; `instanceof` checks succeed against both names.
  - `IdentityInfo` is a `@deprecated` alias for `AgentSessionIdentity`.
  - `HandlerConnectOptions.password?` accepts a per-call password override (previously silently dropped).
  - The auth-manager exposes the `@enbox/auth/auth-manager` subpath; it's marked `@internal` and is intended for monorepo use only.
  - `_handlerConnect` now resolves the connect handler **before** initializing the vault, so a misconfigured handler-flow call cannot leak an initialized vault to disk.
  - `_isLocalConnect` rewritten as a TypeScript type-guard using positive narrowing: presence of a non-empty `protocols` array OR a non-null `connectHandler` selects the handler flow; everything else (including the no-options case, an empty `protocols: []`, and `null` handler/protocols from JS callers) routes to local. Handler signals now win over local-style defaults (`password`, `dwnEndpoints`, `metadata`, `createIdentity`, `recoveryPhrase`) when both are present.
  - All `connect` / `restoreSession` / `connectHeadless` entry points guard against re-use after `shutdown()` and throw a clear domain error rather than failing deep in sync/storage internals.
  - The "no password set" security warning now also fires when an explicit empty-string password is supplied.

  **New surface in `@enbox/common`:**

  - `omitUndefined<T>(input)` — immutable, shallow, typed companion to `removeUndefinedProperties` (which remains mutating and recursive). Use the variant that matches the call site.
  - `concatenateUrl(baseUrl, path)` — joins a base URL and a path with exactly one slash between them. Previously duplicated verbatim in `@enbox/agent/utils.ts` and `@enbox/dwn-clients/utils.ts`; both copies now removed.
  - `sleep(durationInMilliseconds)` — promise-based sleep primitive that replaces 7 inline `new Promise(resolve => setTimeout(resolve, ms))` patterns across `@enbox/agent`, `@enbox/dwn-clients`, `@enbox/dwn-sdk-js`, `@enbox/dwn-server`, and `@enbox/electrobun-dwn`. `Time.sleep` in `@enbox/dwn-sdk-js` is now a one-line delegate to this primitive, preserving the public `Time` API.
  - `@enbox/common` is now the single source of truth for object-shape helpers across the monorepo. The 15 source files in `@enbox/dwn-sdk-js` that used `isEmptyObject` / `removeEmptyObjects` / `removeUndefinedProperties` now import directly from `@enbox/common` (the previous re-export stub at `@enbox/dwn-sdk-js/src/utils/object.ts` is deleted). `isEmptyObject(null)` and the recursive helpers no longer throw `TypeError` on `null` — a latent crash that no DWN code path was hitting in practice.
  - `SyncEngineLevel.stopSync()` coerces non-finite (`NaN`, `Infinity`) timeouts to the 2000 ms default so a computed-NaN argument can't spin the poll loop.

  **`@enbox/dwn-clients`:**

  - `concatenateUrl` is no longer re-exported from `@enbox/dwn-clients` (and the `./utils.js` subpath is removed). Import from `@enbox/common` instead. Internal callers (`@enbox/agent`'s `enbox-connect-protocol.ts` and `@enbox/dwn-clients`'s own `dwn-registrar.ts`) have already been migrated.

  **`@enbox/browser`** re-exports the new `EnboxSession*` / `EnboxConnect*` types so dapps don't have to reach into `@enbox/api` for explicit annotations.

- [#926](https://github.com/enboxorg/enbox/pull/926) [`3dcfbcb`](https://github.com/enboxorg/enbox/commit/3dcfbcbf836d4cf85d5c7c23801ee13d1b7ba978) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix(security): block SSRF via redirects in did:web/did:dht, reject path traversal in concatenateUrl, fix biased randomPin distribution

  - `@enbox/common`: new `isPrivateHostname` / `assertPublicUrl` / `fetchPublicUrl` / `PublicUrlValidationError` helpers; `concatenateUrl` now rejects `..`, `%2F`/`%5C`, malformed percent-encoding, and raw `?`/`#` in the path.
  - `@enbox/dids`: new `allowPrivateGatewayUri` option (default `false`) and `DidErrorCode.InvalidGatewayUri`; redirects from Pkarr / did:web are re-validated on every hop.
  - `@enbox/crypto`: `randomPin` now uses proper unbiased rejection sampling and enough random bytes for the full digit range.

## 0.1.0

### Minor Changes

- [#717](https://github.com/enboxorg/enbox/pull/717) [`af0145e`](https://github.com/enboxorg/enbox/commit/af0145e5084ad32105584d9e5e6a131b188ca531) Thanks [@LiranCohen](https://github.com/LiranCohen)! - refactor: consolidate connect flows, remove all deprecated Web5 aliases, remove dead abstractions

  BREAKING CHANGES:

  **@enbox/agent**

  - `WalletConnect` namespace moved to `@enbox/auth` — import from `@enbox/auth` instead
  - `AgentSyncApi` removed — `EnboxUserAgent.sync` is now typed as `SyncEngine` directly
  - `Web5Agent`, `Web5PlatformAgent`, `Web5UserAgent` type aliases removed
  - `PushedAuthRequest`, `PushedAuthResponse` types removed
  - `Oidc` namespace removed — use `EnboxConnectProtocol` instead
  - `EnboxConnectAuthRequest`/`EnboxConnectAuthResponse` types removed — use `EnboxConnectRequest`/`EnboxConnectResponse`
  - `DwnDidService.enc`/`.sig` fields removed from `types/dwn.ts`

  **@enbox/api**

  - `Web5`, `Web5Params`, `Web5AnonymousOptions`, `Web5AnonymousApi` aliases removed — use `Enbox` equivalents

  **@enbox/dwn-clients**

  - `Web5Rpc`, `Web5RpcClient`, `HttpWeb5RpcClient`, `WebSocketWeb5RpcClient` aliases removed — use `DwnRpc`/`DwnRpcClient`/`HttpDwnRpcClient`/`WebSocketDwnRpcClient`

  **@enbox/common**

  - `Web5LogLevel`, `Web5LoggerInterface` aliases removed — use `EnboxLogLevel`/`EnboxLoggerInterface`

  **@enbox/crypto**

  - `ExtendedCryptoApi` removed (was unused)

  **@enbox/dwn-sdk-js**

  - `MessageSubscriptionHandler`, `RecordSubscriptionHandler` type aliases removed — use `SubscriptionListener`

  **@enbox/dids**

  - `DwnDidService.enc`/`.sig` fields removed — these were never consumed by production code

  **@enbox/dwn-server** (patch — internal only)

  - `Web5ConnectRequest`, `Web5ConnectResponse`, `SetWeb5ConnectRequestResult`, `Web5ConnectServer` internal aliases removed

  Non-breaking changes:

  - `close()` added to `SyncEngine` interface
  - Connect flow helpers deduplicated into `@enbox/auth/connect/lifecycle.ts`
  - `WalletConnect` client moved to `@enbox/auth` (new export, minor bump)

## 0.0.7

### Patch Changes

- [#642](https://github.com/enboxorg/enbox/pull/642) [`ee033b4`](https://github.com/enboxorg/enbox/commit/ee033b41f7e9f1c3f9bbc1dc4e6448b911deafde) Thanks [@LiranCohen](https://github.com/LiranCohen)! - refactor: rename Web5-prefixed symbols in common and dwn-server packages

  - `@enbox/common`: `Web5LogLevel` -> `LogLevel`, `Web5LoggerInterface` -> `LoggerInterface`, `Web5Logger` -> `EnboxLogger`, `window.web5logger` -> `window.enboxLogger`
  - `@enbox/dwn-server`: `Web5ConnectServer` -> `ConnectServer`, `Web5ConnectRequest` -> `ConnectRequest`, `Web5ConnectResponse` -> `ConnectResponse`, `SetWeb5ConnectRequestResult` -> `SetConnectRequestResult`
  - Moved `src/web5-connect/` -> `src/connect/` and `tests/web5-connect/` -> `tests/connect/`
  - Deprecated aliases preserved for backward compatibility

## 0.0.6

### Patch Changes

- [#539](https://github.com/enboxorg/enbox/pull/539) [`4c74a79`](https://github.com/enboxorg/enbox/commit/4c74a794ca9b05fd063371661c0ac45867c6daf2) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: publish unpublished fixes across packages

  - `@enbox/common`: `open()` in KeyValueStore interface
  - `@enbox/dids`: `DidResolverCacheMemory`, resolver lifecycle management
  - `@enbox/dwn-sdk-js`: `DidResolverCacheMemory` default in `Dwn.create()` (fixes "Database is not open" in containers)
  - `@enbox/dwn-clients`: `DwnServerInfoCacheMemory`
  - `@enbox/dwn-server`: Actor delivery, noop resolver cache, registration gate fix

## 0.0.5

### Patch Changes

- [#514](https://github.com/enboxorg/enbox/pull/514) [`0eb40d4`](https://github.com/enboxorg/enbox/commit/0eb40d4d111732262de01258c0f7f8c727466714) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: $squash protocol directive, live sync engine, record delivery, security hardening

  - dwn-sdk-js: add $squash protocol directive for RecordsWrite, record delivery and endpoint forwarding
  - agent: live sync engine with real-time subscriptions and connectivity awareness
  - api: live sync engine integration
  - common: escape LIKE wildcards, remove Math.random from public API
  - dids: add fetch timeouts and SSRF protection for did:web resolution
  - browser: add deactivatePolyfills, clearDrlCache, configurable resolvers, strict TypeScript mode
  - dwn-clients: properly signal rate limiting to clients
  - dwn-sql-store: add squash column migration and message store adjustments

## 0.0.4

### Patch Changes

- [`255ea66`](https://github.com/enboxorg/enbox/commit/255ea668007d728a59899b06f1897b0b933e6bf3) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: provider-auth-v0 tenant registration, immutable records, content-addressed data stores, and admin dashboard

## 0.0.3

### Patch Changes

- [#155](https://github.com/enboxorg/enbox/pull/155) [`b25be29`](https://github.com/enboxorg/enbox/commit/b25be292c22be509c28a40998ca1457ac7d6b5e7) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: publish all packages so exported symbols match cross-package imports

  The agent package ships prototyping code that imports symbols (AesKw,
  Secp256r1, Hkdf, etc.) from @enbox/crypto and other packages. These
  symbols exist in the source but were not in the published versions.
  Bumping all packages ensures the published dist matches the current source.

This package is a fork of the official Web5 Common package. For the complete changelog and version history, please refer to the upstream repository:

**Upstream Repository:** [decentralized-identity/web5-js](https://github.com/decentralized-identity/web5-js)

All changes, releases, and updates are tracked in the upstream repository's changelog.
