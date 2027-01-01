# @enbox/auth

## 0.6.112

### Patch Changes

- [#2031](https://github.com/enboxorg/enbox/pull/2031) [`1f4b8c2`](https://github.com/enboxorg/enbox/commit/1f4b8c23b61477c9dfc2c62eb05fecb39aca34ba) Thanks [@LiranCohen](https://github.com/LiranCohen)! - docs: fix headless sync and SDK code examples in package READMEs and add missing READMEs for @enbox/connect, @enbox/local-node, and @enbox/dwn-server-admin-ui

- [#2034](https://github.com/enboxorg/enbox/pull/2034) [`6d7ec51`](https://github.com/enboxorg/enbox/commit/6d7ec51eeed425aff375651461dc7552d5974503) Thanks [@LiranCohen](https://github.com/LiranCohen)! - - `@enbox/browser`: Allow connect modal wallet tile names to wrap cleanly across up to two lines and size `.wallet-row` to its visible tiles so `"Enbox Dev"` does not truncate on 375px viewports.
  - `@enbox/agent`: Persist durable link recovery errors on `401` unregistered-tenant and live-subscription open failures so sync health and remote status report `'degraded'` with the error detail instead of `'healthy'`.
  - `@enbox/auth`: Emit a clear `console.warn` from `AuthManager.create()` when remote `dwnEndpoints` are configured for direct owner sync without `identitySyncModules`.
- Updated dependencies [[`1f4b8c2`](https://github.com/enboxorg/enbox/commit/1f4b8c23b61477c9dfc2c62eb05fecb39aca34ba), [`0b1b4dd`](https://github.com/enboxorg/enbox/commit/0b1b4dd13fdc6acacad6e78f8118f208b73aa112), [`6d7ec51`](https://github.com/enboxorg/enbox/commit/6d7ec51eeed425aff375651461dc7552d5974503)]:
  - @enbox/dwn-sdk-js@0.5.5
  - @enbox/connect@0.1.38
  - @enbox/dwn-clients@0.4.50
  - @enbox/agent@0.8.64
  - @enbox/dids@0.1.20

## 0.6.111

### Patch Changes

- [#2025](https://github.com/enboxorg/enbox/pull/2025) [`033fe1b`](https://github.com/enboxorg/enbox/commit/033fe1b525d8b226d6cbf3ab194811e13e44b5e7) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Scrub legacy `web5` and `.pages.dev` references across packages, update internal vault store module and schema URIs to remove the legacy `/web5/` path segment, and link package READMEs to canonical `enbox.id` documentation and specifications.
- Updated dependencies [[`c10606b`](https://github.com/enboxorg/enbox/commit/c10606b06bc46cc756a6bdb6ab80bff1304143b0), [`033fe1b`](https://github.com/enboxorg/enbox/commit/033fe1b525d8b226d6cbf3ab194811e13e44b5e7)]:
  - @enbox/dwn-clients@0.4.49
  - @enbox/agent@0.8.63
  - @enbox/common@0.1.12
  - @enbox/connect@0.1.37
  - @enbox/dids@0.1.19
  - @enbox/dwn-sdk-js@0.5.4

## 0.6.110

### Patch Changes

- [#2015](https://github.com/enboxorg/enbox/pull/2015) [`d7774bc`](https://github.com/enboxorg/enbox/commit/d7774bc8e4523b928078e858f3baecf8d0815322) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: add shared DWN registration capability parser and PoW-only/ToS-aware tenant registration
- Updated dependencies [[`d7774bc`](https://github.com/enboxorg/enbox/commit/d7774bc8e4523b928078e858f3baecf8d0815322)]:
  - @enbox/dwn-clients@0.4.48
  - @enbox/agent@0.8.62

## 0.6.109

### Patch Changes

- [#2003](https://github.com/enboxorg/enbox/pull/2003) [`8211732`](https://github.com/enboxorg/enbox/commit/821173234cdc0fba1e6aa09a1ba6b9ecedab9680) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix(auth): defer first-launch vault initialization past wallet approval on delegated connects and omit the owner-vault default-password security warning for delegated sessions
- Updated dependencies [[`bedaee8`](https://github.com/enboxorg/enbox/commit/bedaee81950ce8464a30567d686fc1ec19ab2bc9)]:
  - @enbox/dwn-sdk-js@0.5.3
  - @enbox/agent@0.8.61
  - @enbox/connect@0.1.36
  - @enbox/dwn-clients@0.4.47

## 0.6.108

### Patch Changes

- [#1977](https://github.com/enboxorg/enbox/pull/1977) [`e230c79`](https://github.com/enboxorg/enbox/commit/e230c79033274fc7cefedd7c8fa2355cd014be24) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Clean up `@enbox/auth` exports, internal helpers, and subpaths:
  
  - Remove the redundant `@enbox/auth/auth-manager` subpath export and import `AuthManager` directly from `@enbox/auth` in `@enbox/api`.
  - Delete dead code and pre-release shims (`password-provider-browser.ts`, `discoverEjectedLocalDwnPairing()`, `AuthEventEmitter.removeAllListeners()`, test-only `retryOrphanedRevocations()`, and removed `protocols`/`identitySyncProtocols`/`protocol` rejection guards). **Migration note:** untyped JavaScript callers still passing only the removed `protocols` key to `AuthManager.connect()` will now fall through to the vault flow rather than throwing a rejection error; pass `modules` instead.
  - Simplify local-node RPC authentication in `discovery.ts`: mutate a supplied RPC client directly only when it supports both `setDwnEndpointBearerToken` and `clearDwnEndpointBearerToken`; otherwise wrap it in a lightweight adapter that owns the paired-endpoint credential lifecycle across endpoint switches (routing both requests and `getServerInfo` for the paired endpoint without leaking stale tokens onto the underlying client).
  - Consolidate duplicated delegate retirement, Phase-1 grant rollback, session-revocation scope predicates, and FIFO promise-tail mutex logic, and reuse `@enbox/common` utilities (`sleep`, `concatenateUrl`, `MAX_TIMER_DELAY_MS`, `isPlainObject`, `normalizeHttpEndpoint`, `isHttpUrl`).
  - Prune 20 internal and duplicate exports from `@enbox/auth` and `@enbox/auth/browser` while keeping `normalizeModuleRequests`, `processConnectedGrants`, and the `ConnectAuthentication*` companion types exported.

- [#1975](https://github.com/enboxorg/enbox/pull/1975) [`822deda`](https://github.com/enboxorg/enbox/commit/822deda679dedf4a572414db41175121aef76a05) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Trim browser bundle size and runtime dependencies across `@enbox/dwn-sdk-js`, `@enbox/agent`, and `@enbox/auth`:
  
  - `@enbox/dwn-sdk-js`: decouple `MessageStoreLevel` and `Replication` from `core/message.ts`, `PermissionsModule`, and `EncryptionModule` so `@enbox/dwn-sdk-js/stores/level` no longer pulls precompiled JSON Schema validators into downstream bundles.
  - `@enbox/agent`: externalize `@enbox/connect` in `dist/browser.mjs` (preserving single class identity across bundles), switch `Ed25519HdKey` SLIP-0010 derivation to WebCrypto HMAC-SHA512 and `@enbox/crypto` `Ed25519`, and remove `@noble/curves` and `@noble/hashes` runtime dependencies.
  - `@enbox/auth`: externalize `@enbox/connect` in `dist/browser.mjs`, move `LevelStorage` from `@enbox/auth/browser` to the Node root `@enbox/auth` entrypoint (with browser-conditioned `types` pointing to `./dist/types/browser.d.ts`, eliminating `level` and `buffer` polyfills from the browser bundle), document and apply browser `createDefaultStorage()` using `BrowserStorage` (`localStorage`) with an ephemeral `MemoryStorage` fallback when `localStorage` is unavailable (e.g., worker contexts; pass a custom `StorageAdapter` if durable worker-side persistence is required), and move `@enbox/crypto` from `dependencies` to `devDependencies`.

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
- Updated dependencies [[`035ee32`](https://github.com/enboxorg/enbox/commit/035ee3256a29c03cf182f7eabd0a506ddae1555f), [`da911b4`](https://github.com/enboxorg/enbox/commit/da911b4f9682a2741c1879326a74fce7c763c0cc), [`038aa9d`](https://github.com/enboxorg/enbox/commit/038aa9d8aad971eaab33e01fd0c217b89cc0b088), [`f10df3a`](https://github.com/enboxorg/enbox/commit/f10df3a53b4092e68fae1b5c089e7d0c25c5b37f), [`61e6e1b`](https://github.com/enboxorg/enbox/commit/61e6e1b2d56e85feca7002ee804d8af9bf879373), [`822deda`](https://github.com/enboxorg/enbox/commit/822deda679dedf4a572414db41175121aef76a05), [`4613f5a`](https://github.com/enboxorg/enbox/commit/4613f5a65e846b2d297a079a45215e92366706d1), [`0c34186`](https://github.com/enboxorg/enbox/commit/0c34186108864e50493c8fc652ec289a048e8916), [`7c123ff`](https://github.com/enboxorg/enbox/commit/7c123ff1b4e5c045fd8b564f28557024e642c8be), [`67051fc`](https://github.com/enboxorg/enbox/commit/67051fc2587e38242452649de452af62a9b73236), [`bb962c7`](https://github.com/enboxorg/enbox/commit/bb962c728ba2fa32440fb77335723ce8767d9465), [`90bfc62`](https://github.com/enboxorg/enbox/commit/90bfc628a17f0a7049fc12ad7188767ebdefa75f), [`1faa5a3`](https://github.com/enboxorg/enbox/commit/1faa5a347d2b85c0045a6298c2863dfdf867c34a), [`fe20ae9`](https://github.com/enboxorg/enbox/commit/fe20ae945aacd30ee43f2b763ccc66a242797f8c), [`e1b4b26`](https://github.com/enboxorg/enbox/commit/e1b4b26303dbd723bfb4108df28188914cf9752f), [`b4199fc`](https://github.com/enboxorg/enbox/commit/b4199fccc9d2ce922c7fb2b618c64746ee8b78c2), [`56fbb27`](https://github.com/enboxorg/enbox/commit/56fbb27419549d28be5fdc586680cb9eda1e3a5e), [`4c62e81`](https://github.com/enboxorg/enbox/commit/4c62e8163adde9754d820554b555c8451d7afeda), [`a3a2e5e`](https://github.com/enboxorg/enbox/commit/a3a2e5eb4d6b54f766d2d70be4cd8466e5116658), [`258da7a`](https://github.com/enboxorg/enbox/commit/258da7a4e9a0afcbca32eab737bda5a88ff61c45), [`d2e9aff`](https://github.com/enboxorg/enbox/commit/d2e9afff392ab366b9f5005d65df87db31a8224e), [`c1aee1c`](https://github.com/enboxorg/enbox/commit/c1aee1cf78df3810789acabeff2b6b3e4e28cdc0), [`73d73b8`](https://github.com/enboxorg/enbox/commit/73d73b8065959c11f7f57031ed1437dcaef93545), [`af302b6`](https://github.com/enboxorg/enbox/commit/af302b67ee1f4a6f979d32848300e4e27763b6d6), [`75cbe32`](https://github.com/enboxorg/enbox/commit/75cbe32ca5e9061caee3a41059f412e414d47a2d), [`05640da`](https://github.com/enboxorg/enbox/commit/05640da7a34f9828415d97ff51eb07ec19543764), [`df3f44d`](https://github.com/enboxorg/enbox/commit/df3f44d7ff8c2fb631e7584c8b47c24de75a2f94)]:
  - @enbox/agent@0.8.60
  - @enbox/dwn-sdk-js@0.5.2
  - @enbox/common@0.1.11
  - @enbox/dwn-clients@0.4.46
  - @enbox/dids@0.1.18
  - @enbox/connect@0.1.35

## 0.6.107

### Patch Changes

- [#1935](https://github.com/enboxorg/enbox/pull/1935) [`c76236d`](https://github.com/enboxorg/enbox/commit/c76236df2b39820bd5d0e2bbab9286a446c50e00) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Switch `DEFAULT_DWN_ENDPOINTS` from the retired Fly.io preview node to the Cloudflare Workers open-auth dev node (`https://dev.dwn.enbox.id`).

- [#1936](https://github.com/enboxorg/enbox/pull/1936) [`7293399`](https://github.com/enboxorg/enbox/commit/72933999dca48ea493c9b18777cb6f68bba37f7f) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Require Bun 1.4.5 or newer, upgrade runtime dependencies to their latest supported releases, replace deprecated packages (`prom-client` with `@prometheus-io/client`, `preact-router` with `preact-iso`), move `ajv` to a build-time dev dependency in `@enbox/dwn-sdk-js`, and remove all lockfile overrides.
- Updated dependencies [[`7293399`](https://github.com/enboxorg/enbox/commit/72933999dca48ea493c9b18777cb6f68bba37f7f)]:
  - @enbox/agent@0.8.59
  - @enbox/common@0.1.10
  - @enbox/connect@0.1.34
  - @enbox/crypto@0.1.14
  - @enbox/dids@0.1.17
  - @enbox/dwn-clients@0.4.45
  - @enbox/dwn-sdk-js@0.5.1

## 0.6.106

### Patch Changes

- Updated dependencies [[`70a50f9`](https://github.com/enboxorg/enbox/commit/70a50f9aa991e14a73a0d71a51f29871c96d7b68), [`f276e7c`](https://github.com/enboxorg/enbox/commit/f276e7cf51d6ed53237e8794172048fd89b9ec00)]:
  - @enbox/dwn-sdk-js@0.5.0
  - @enbox/agent@0.8.58
  - @enbox/connect@0.1.33
  - @enbox/dwn-clients@0.4.44

## 0.6.105

### Patch Changes

- [#1921](https://github.com/enboxorg/enbox/pull/1921) [`0ae95f0`](https://github.com/enboxorg/enbox/commit/0ae95f0cefebab4a9ac591da16dcaf4453bab198) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat(dwn-clients,auth): preserve extensible `ServerInfo` metadata and support `customRegistrationHandlers` on `RegistrationOptions`
- Updated dependencies [[`0ae95f0`](https://github.com/enboxorg/enbox/commit/0ae95f0cefebab4a9ac591da16dcaf4453bab198), [`3565251`](https://github.com/enboxorg/enbox/commit/3565251a7401b282178f9a71851ca5182683bcea), [`a82e113`](https://github.com/enboxorg/enbox/commit/a82e113bf85bf1e0ed8c998ae7d71b42922fe746)]:
  - @enbox/dwn-clients@0.4.43
  - @enbox/dwn-sdk-js@0.4.35
  - @enbox/agent@0.8.57
  - @enbox/connect@0.1.32

## 0.6.104

### Patch Changes

- Updated dependencies [[`b0b2f44`](https://github.com/enboxorg/enbox/commit/b0b2f44355530cbf12530024fbee7123bcfe824b)]:
  - @enbox/dwn-sdk-js@0.4.34
  - @enbox/agent@0.8.56
  - @enbox/connect@0.1.31
  - @enbox/dwn-clients@0.4.42

## 0.6.103

### Patch Changes

- [#1910](https://github.com/enboxorg/enbox/pull/1910) [`7110a14`](https://github.com/enboxorg/enbox/commit/7110a1486b290d63dd71622704df1514a38377b2) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat(auth): add `AuthManager.syncRemoteGrants()` and `'grants-updated'` event for out-of-band remote delegate grant synchronization

## 0.6.102

### Patch Changes

- [#1875](https://github.com/enboxorg/enbox/pull/1875) [`a071979`](https://github.com/enboxorg/enbox/commit/a0719798d5b65021736e1778a438972c57344b99) Thanks [@LiranCohen](https://github.com/LiranCohen)! - perf(agent): add activeOnly filtering to fetchGrants and skip expired-grant revocation reads in permission catalogs, sync scope resolution, and auth session scope derivation

- [#1874](https://github.com/enboxorg/enbox/pull/1874) [`abf965b`](https://github.com/enboxorg/enbox/commit/abf965b474dd1be252b15722ae7c5679b8af9d8c) Thanks [@LiranCohen](https://github.com/LiranCohen)! - perf(auth): use ensureIdentityOptions on session restore and bound local DWN discovery probe timeouts

- [#1900](https://github.com/enboxorg/enbox/pull/1900) [`99f99a0`](https://github.com/enboxorg/enbox/commit/99f99a05a4c235e667a7f6516f811bba8dd59aed) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat(connect): replace legacy relay PIN with pre-approval ECDH SAS 3-of-9 emoji+word verification
- Updated dependencies [[`32f566d`](https://github.com/enboxorg/enbox/commit/32f566de215ebfc23e3a4b6cdf91d2cdea63ff15), [`a071979`](https://github.com/enboxorg/enbox/commit/a0719798d5b65021736e1778a438972c57344b99), [`facb10a`](https://github.com/enboxorg/enbox/commit/facb10af8ca9d4332758c0c30a391e6b7a82bc18), [`1d02b19`](https://github.com/enboxorg/enbox/commit/1d02b19555f256ecb9f7df5a47048425c549a6d7), [`76078db`](https://github.com/enboxorg/enbox/commit/76078db6866380acef5e406e94a21a3b1621f301), [`99f99a0`](https://github.com/enboxorg/enbox/commit/99f99a05a4c235e667a7f6516f811bba8dd59aed), [`703e885`](https://github.com/enboxorg/enbox/commit/703e885530ef558a4a2b7588dd61fc6d3417a43e), [`13e63bc`](https://github.com/enboxorg/enbox/commit/13e63bc7f146cd147e9da8738f9a9e40801ad704), [`5de059d`](https://github.com/enboxorg/enbox/commit/5de059da37cc71720350095d83b10e5b2d313a8e)]:
  - @enbox/agent@0.8.55
  - @enbox/crypto@0.1.13
  - @enbox/connect@0.1.30
  - @enbox/dwn-sdk-js@0.4.33
  - @enbox/dids@0.1.16
  - @enbox/dwn-clients@0.4.41

## 0.6.101

### Patch Changes

- [#1843](https://github.com/enboxorg/enbox/pull/1843) [`f2145cb`](https://github.com/enboxorg/enbox/commit/f2145cb8f9a3af2384760c9f60edcbf350f3b44a) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix(auth): start background sync when restoring agent-only vault sessions

## 0.6.100

### Patch Changes

- [#1835](https://github.com/enboxorg/enbox/pull/1835) [`06fc1a4`](https://github.com/enboxorg/enbox/commit/06fc1a48672fd26e12ff29acaf2e3f533faa9329) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Support composed module extensions on followed foreign contexts and extract opinionated shared-context management into `@enbox/contexts`.
  
  - `@enbox/dwn-sdk-js`, `@enbox/agent` & `@enbox/auth`: Unify root and consumer replication state in `FollowedSyncSource.modules`, support descendant `$ref` attachments in `resolveModuleContextRoot` and `resolveModuleRoleScope`, add `ensureFollowedSourceModules`, bound transitive foreign `uses` loading, refresh delegate grant catalogs once per verification pass, recover cleanly when an accepted root role is replaced, preserve global sync target-plan caching when optional consumer modules are unavailable, and remove store/session format version markers.
  - `@enbox/api` & `@enbox/browser`: Keep `defineModule()` pure without injecting hidden `enboxContextInvitation` or `enboxContextFollow` structure paths. Expose unopinionated `TypedEnbox.scope()`, `TypedEnbox.ensureReady()`, `TypedEnbox.roleDelivery`, `TypedEnbox.graph`, `Enbox.signal`, `StoreContext.enbox()`, and `ModuleContextAttachmentPath` while consolidating advanced graph/role-scope extension primitives onto `@enbox/api/advanced` and moving managed shared contexts, invitations, membership, and follow journals to `@enbox/contexts`.

- [#1839](https://github.com/enboxorg/enbox/pull/1839) [`3347d41`](https://github.com/enboxorg/enbox/commit/3347d418132f9c84bd7879627b80d41f40492baf) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Persist bounded `applicationId` on connect session grant metadata, snapshot connect inputs uniformly via `structuredClone`, remove local-DWN discovery compat wrappers and storage format version tags, enforce strict `stopSync` timeout validation, and drop `syncNextV1` sublevel naming and legacy quarantine checks.
- Updated dependencies [[`06fc1a4`](https://github.com/enboxorg/enbox/commit/06fc1a48672fd26e12ff29acaf2e3f533faa9329), [`3347d41`](https://github.com/enboxorg/enbox/commit/3347d418132f9c84bd7879627b80d41f40492baf), [`24ad6cf`](https://github.com/enboxorg/enbox/commit/24ad6cffa1110bad6b65e71d7f29c1cdcc47cf6d), [`30fd691`](https://github.com/enboxorg/enbox/commit/30fd691b5e045e302860d030fdaf3e2758aa07dc), [`ef110b2`](https://github.com/enboxorg/enbox/commit/ef110b2d7d8dc8f7be6fdd0a090ca36999d99bdf)]:
  - @enbox/dwn-sdk-js@0.4.32
  - @enbox/agent@0.8.54
  - @enbox/connect@0.1.29
  - @enbox/dids@0.1.15
  - @enbox/dwn-clients@0.4.40

## 0.6.99

### Patch Changes

- [#1829](https://github.com/enboxorg/enbox/pull/1829) [`c9ac9f4`](https://github.com/enboxorg/enbox/commit/c9ac9f49cc6211bd605896acc09629bc9d570d38) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Resolve application owner sync scopes through module dependencies and retained configuration history, preserving explicit scopes and delegate grants. Restore hosted providers before a cold connection can install packaged configurations, and make explicit sync wait for in-flight link initialization. Add end-to-end coverage for encrypted composition, delegation, offline replay, and live recovery.

- [#1825](https://github.com/enboxorg/enbox/pull/1825) [`d389231`](https://github.com/enboxorg/enbox/commit/d389231a2a1e877e92cce0e555d4c4278f308687) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add module inheritance and composition through one canonical dependency graph.
  Resolve deep and chained attachments, shared roles and actor references to their
  owning modules and physical record contexts. Preserve imported contracts across
  same-URI updates, including retained records, and integrate canonical coordinates
  with encrypted audiences, delegation, replication and delivery.
  
  Typed modules use `defineModule({ definition, codecs, dependencies })`, exact local
  codecs and explicit typed dependency artifacts. Installation prepares providers in
  dependency order, reuses compatible installed providers and never grants provider
  data access implicitly. Codegen supports explicit local dependency registries.

- [#1826](https://github.com/enboxorg/enbox/pull/1826) [`6c99fa1`](https://github.com/enboxorg/enbox/commit/6c99fa1675db5b1411a23cccb2b96164b549bcdb) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Replace the protocol vocabulary with data modules across signed messages, storage,
  SDKs, connect, sync, encryption identifiers, packages, and tooling. This is a
  coordinated breaking cutover requiring fresh stores, sessions, configurations,
  records, grants, and encryption material. Old wire formats and package aliases
  are not supported.
  
  The codegen package exports `generateModuleCode` to generate TypeScript source
  from a DWN module definition and its schemas.
- Updated dependencies [[`c9ac9f4`](https://github.com/enboxorg/enbox/commit/c9ac9f49cc6211bd605896acc09629bc9d570d38), [`d389231`](https://github.com/enboxorg/enbox/commit/d389231a2a1e877e92cce0e555d4c4278f308687), [`70bdbb3`](https://github.com/enboxorg/enbox/commit/70bdbb37350d2ad42381d4637ef96326320d4f69), [`6c99fa1`](https://github.com/enboxorg/enbox/commit/6c99fa1675db5b1411a23cccb2b96164b549bcdb)]:
  - @enbox/agent@0.8.53
  - @enbox/dwn-sdk-js@0.4.31
  - @enbox/connect@0.1.28
  - @enbox/dwn-clients@0.4.39

## 0.6.98

### Patch Changes

- [#1822](https://github.com/enboxorg/enbox/pull/1822) [`0d5c7cc`](https://github.com/enboxorg/enbox/commit/0d5c7cce7a49ad4a69b38745084b653f37c1b2d8) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add owner-authentication approval and relay/popup client adapters without creating a DWN delegate session. Combined Connect approval can return a transaction-bound owner proof alongside explicitly requested grants, while verifying the requester origin independently of display metadata.
  
  Expose the authentication types and error through the auth and browser entrypoints. Delegation-only client, handler, and modal options accept only connect or refresh request modes; identity-only authentication uses its dedicated entrypoint.
- Updated dependencies [[`0d5c7cc`](https://github.com/enboxorg/enbox/commit/0d5c7cce7a49ad4a69b38745084b653f37c1b2d8), [`0d5c7cc`](https://github.com/enboxorg/enbox/commit/0d5c7cce7a49ad4a69b38745084b653f37c1b2d8)]:
  - @enbox/connect@0.1.27
  - @enbox/agent@0.8.52

## 0.6.97

### Patch Changes

- Updated dependencies [[`16cada7`](https://github.com/enboxorg/enbox/commit/16cada7d104fe214feb47a94d681e6f3af301a1e), [`b5cfb04`](https://github.com/enboxorg/enbox/commit/b5cfb04f43ef948721e34777d4f6553e9d1b6ee6)]:
  - @enbox/agent@0.8.51
  - @enbox/dwn-sdk-js@0.4.30
  - @enbox/connect@0.1.26
  - @enbox/dwn-clients@0.4.38

## 0.6.96

### Patch Changes

- [#1796](https://github.com/enboxorg/enbox/pull/1796) [`fd72aca`](https://github.com/enboxorg/enbox/commit/fd72aca045cf33b6fb53f4e9f7a7c926dc706d0a) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Use the canonical AgentSession class and AgentSessionIdentity type throughout authentication and connection APIs. Re-export both directly through auth and browser entrypoints, removing the AuthSession and IdentityInfo aliases and the intermediate wallet grant-processing re-export.
  
  Remove obsolete delegate cache keys, single-object retry compatibility, forwarding-only lifecycle helpers, and the internal delegate-state wrapper. Reject unreadable retry journals and invalid persisted sessions without erasing their evidence.
  
  Persist each session's complete owner/delegate binding and revocation metadata in one atomic record, replacing the separate restoration and identity markers. Journal replaced delegates' revocations under their original binding, retain their signing keys for retry, and reject journal overflow before replacing valid persisted state. Preserve matching restored sessions' revocation metadata while refresh approvals replace it.
  
  Preserve another context's current approval when a stale manager disconnects. Resolve restore and headless identity preferences from the same canonical record. Complete journal-proven interrupted teardown before disconnect, restore maintenance, or public retry can consume its durable intent.
  
  Preserve successful fresh approvals while retrying older grants for the same delegate. Treat retry evidence as current disconnect intent only when it contains the current approval's complete revocation map.

- [#1794](https://github.com/enboxorg/enbox/pull/1794) [`766251f`](https://github.com/enboxorg/enbox/commit/766251fea59a90842706ff58815f8422e2f05635) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Preserve current registration credentials across rotations and shared requests, serialize caller-owned persistence callbacks so older work cannot overwrite rotated credentials, fence credential writes and authorization callbacks after teardown, and prepare explicit recovery bootstrap endpoints before publication. Credential erasure cancels captured registrations across managers sharing an agent and waits for started encrypted writes before deleting their credentials, while allowing fresh authorization afterward.

- [#1793](https://github.com/enboxorg/enbox/pull/1793) [`24056f4`](https://github.com/enboxorg/enbox/commit/24056f4ce680dcba4318b040bafdc5732d62e9b7) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Drain and remove an identity's durable sync registration before deleting its keys and metadata. Serialize deletion with auth lifecycle changes and retain delegate signing keys while grant revocations are pending.

- [#1794](https://github.com/enboxorg/enbox/pull/1794) [`766251f`](https://github.com/enboxorg/enbox/commit/766251fea59a90842706ff58815f8422e2f05635) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Erase old plaintext registration credentials when creating the auth manager, including for locked vaults without registration enabled. Remove registration-only storage plumbing; encrypted credentials are not read or changed by this best-effort cleanup.

- [#1794](https://github.com/enboxorg/enbox/pull/1794) [`766251f`](https://github.com/enboxorg/enbox/commit/766251fea59a90842706ff58815f8422e2f05635) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add explicit managed-owner DWN tenant registration with shared provider authorization, structured partial failures, concurrent-request coalescing and encrypted credential merging. Make encrypted token persistence the default, remove plaintext token storage helpers and fallback, and stop registering existing or foreign-owner tenants during unlock/import/recovery. Requested creation-time and replacement registration failures reject instead of silently continuing.
  
  Remove duplicate success/failure callbacks and unused persisted token-exchange URL metadata. Caller-owned token persistence callbacks are awaited. Lifecycle changes and failed connection attempts cancel pending registration work, preventing later credential writes and tenant registration.

- [#1794](https://github.com/enboxorg/enbox/pull/1794) [`766251f`](https://github.com/enboxorg/enbox/commit/766251fea59a90842706ff58815f8422e2f05635) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Normalize saved and caller-managed registration credential endpoint URLs consistently with registration requests, including stable, linear-time normalization of repeated trailing slashes. Reject conflicting credentials for the same normalized endpoint before authorization or network requests.

- [#1794](https://github.com/enboxorg/enbox/pull/1794) [`766251f`](https://github.com/enboxorg/enbox/commit/766251fea59a90842706ff58815f8422e2f05635) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Prepare explicit vault recovery bootstrap tenants before publishing their endpoints or pulling recovery data. Keep failed bootstraps unpublished and require an explicit phrase-restore retry before an ordinary vault connection can commit a session. Add native recovery-bootstrap deferral while preserving standalone vault publication and established recovery routes.
  
  Retain generated owner recovery phrases and required registration policy inside the encrypted vault record until setup and session persistence succeed. Resume failed agent or identity tenant preparation on retry, and reject ordinary session restoration while owner setup or recovery publication remains incomplete. Read current encrypted vault state when checking or completing setup across contexts.

- [#1793](https://github.com/enboxorg/enbox/pull/1793) [`24056f4`](https://github.com/enboxorg/enbox/commit/24056f4ce680dcba4318b040bafdc5732d62e9b7) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Wait for subscription closes retained after stops or source removal before unregistering an identity, and share stored identity deletion ordering across explicit and delegated cleanup.
  
  Preserve delegate keys when disconnect or revocation retirement cannot immediately settle local sync work.
  
  Fence retained identity task groups and initialization retries before re-registering after a timed-out stop or sibling unregister, allowing fresh foreground role operations while keeping old captured runners closed.

- [#1800](https://github.com/enboxorg/enbox/pull/1800) [`672a966`](https://github.com/enboxorg/enbox/commit/672a96673e9f7532137d22023db8c1b70e730f3a) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Require Bun 1.4.4 or newer for the patched TLS runtime and update browser test dependencies.

- [#1794](https://github.com/enboxorg/enbox/pull/1794) [`766251f`](https://github.com/enboxorg/enbox/commit/766251fea59a90842706ff58815f8422e2f05635) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Preserve existing tenant registration when explicit phrase-recovery endpoints already match the DID route, and avoid redundant endpoint resolution after a successful recovery update.
  
  Require the owning manager's lifecycle guards for internal registration and recovery operations instead of permitting unguarded fallbacks.
  
  Use the flow operation signal directly for tenant registration so vault and recovery flows share their lifecycle context without adapter objects.
  
  Prepare recovered delegates with their own signing DID and active local grant scope before pulling protocol data. Prefer recovered local owners and keep the first usable delegate registration for each external owner. Skip delegated data recovery when local grants are unavailable, and keep recovery without an explicit identity scope limited to metadata.
- Updated dependencies [[`766251f`](https://github.com/enboxorg/enbox/commit/766251fea59a90842706ff58815f8422e2f05635), [`24056f4`](https://github.com/enboxorg/enbox/commit/24056f4ce680dcba4318b040bafdc5732d62e9b7), [`766251f`](https://github.com/enboxorg/enbox/commit/766251fea59a90842706ff58815f8422e2f05635), [`c85f38e`](https://github.com/enboxorg/enbox/commit/c85f38e7d2df1c25f8c36d67a12e42cb3f824362), [`766251f`](https://github.com/enboxorg/enbox/commit/766251fea59a90842706ff58815f8422e2f05635), [`866e42a`](https://github.com/enboxorg/enbox/commit/866e42ae39bfed95ad4210529217a5bc2e4fda8b), [`f650717`](https://github.com/enboxorg/enbox/commit/f650717296941d8aca8894cb903c0c6cb627b4c3), [`24056f4`](https://github.com/enboxorg/enbox/commit/24056f4ce680dcba4318b040bafdc5732d62e9b7), [`24056f4`](https://github.com/enboxorg/enbox/commit/24056f4ce680dcba4318b040bafdc5732d62e9b7), [`672a966`](https://github.com/enboxorg/enbox/commit/672a96673e9f7532137d22023db8c1b70e730f3a)]:
  - @enbox/dwn-clients@0.4.37
  - @enbox/agent@0.8.50
  - @enbox/dids@0.1.14
  - @enbox/crypto@0.1.12
  - @enbox/common@0.1.9
  - @enbox/connect@0.1.25
  - @enbox/dwn-sdk-js@0.4.29

## 0.6.95

### Patch Changes

- [#1726](https://github.com/enboxorg/enbox/pull/1726) [`0bcd330`](https://github.com/enboxorg/enbox/commit/0bcd330cb59649e6fcf3a858f636d286a9c26bf3) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add immutable per-instance DID DHT gateway configuration across creation, resolution, publication, auth, anonymous reads, and browser DRLs, and keep failed DID updates out of local cache and storage.

- Updated dependencies [[`7c3ce8d`](https://github.com/enboxorg/enbox/commit/7c3ce8d476bb40d20b843a652c1dc4e9717b0347), [`c92a759`](https://github.com/enboxorg/enbox/commit/c92a759524472fedb266f5eb25760d8ee1359898), [`2d1501b`](https://github.com/enboxorg/enbox/commit/2d1501b4e1f80061ea65f980e3595dc12850277c), [`05b4177`](https://github.com/enboxorg/enbox/commit/05b41776e92bd1f42462726d7a7d4bb2a0fcb9de), [`d435c4f`](https://github.com/enboxorg/enbox/commit/d435c4fadbeb64aae824a4c1f0497ebc49c378b3), [`da63515`](https://github.com/enboxorg/enbox/commit/da6351568741aa6e5c194eb0600e3f0ab2a1185e), [`a72a98c`](https://github.com/enboxorg/enbox/commit/a72a98c4988d5ee5b777dff0aa41a99f03ce7c64), [`1bf3e9e`](https://github.com/enboxorg/enbox/commit/1bf3e9e1d0b12f4967050ef4006305cebda6840d), [`0bcd330`](https://github.com/enboxorg/enbox/commit/0bcd330cb59649e6fcf3a858f636d286a9c26bf3), [`aeee9f2`](https://github.com/enboxorg/enbox/commit/aeee9f272825812e6fd0b6ba805b4b9099f20ad2), [`8f06093`](https://github.com/enboxorg/enbox/commit/8f0609317f1097e922db0b8a903ecf3454732827), [`b3e12b1`](https://github.com/enboxorg/enbox/commit/b3e12b10323dd0f8d4ed22e44a2a487111ff7862), [`2da799e`](https://github.com/enboxorg/enbox/commit/2da799e4e3e415c139e33538253ee149fc78fc5e), [`50ce84d`](https://github.com/enboxorg/enbox/commit/50ce84dba5c8a2200e32e81345b540dea8fb8ff1), [`5d91f62`](https://github.com/enboxorg/enbox/commit/5d91f62132d7424e21768647e763848aa0d9abef), [`6dd55d7`](https://github.com/enboxorg/enbox/commit/6dd55d7515d0ed816779527394ebd4216ec70333), [`fe33c65`](https://github.com/enboxorg/enbox/commit/fe33c65633c11a8c4b10f11d2751a0406b9c7a0f), [`5d4c035`](https://github.com/enboxorg/enbox/commit/5d4c035563429242cb50b19907091701e373ec9b), [`3bf7330`](https://github.com/enboxorg/enbox/commit/3bf733059dff8f5ff92ce793b59ef26456bcc055), [`4472609`](https://github.com/enboxorg/enbox/commit/44726093a9c29d9b2644b81e7a4ce095e27cb5f6), [`c832a6e`](https://github.com/enboxorg/enbox/commit/c832a6e90a5a234f7b7f0453344056e7cb020fc4), [`75b3906`](https://github.com/enboxorg/enbox/commit/75b390632e288629d269c66b6fcc8d04b253f140), [`a91f6f3`](https://github.com/enboxorg/enbox/commit/a91f6f3e7e54ce88dd893bb4cbab6b84be40c71f)]:
  - @enbox/dwn-sdk-js@0.4.28
  - @enbox/dwn-clients@0.4.36
  - @enbox/dids@0.1.13
  - @enbox/agent@0.8.49
  - @enbox/connect@0.1.24

## 0.6.94

### Patch Changes

- [#1712](https://github.com/enboxorg/enbox/pull/1712) [`aebf4da`](https://github.com/enboxorg/enbox/commit/aebf4dab5d00039b4f28c44cd90aa7f9f9b5e66e) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat(auth): report when recovery durably commits the replacement vault password

- Updated dependencies [[`7a2a6f1`](https://github.com/enboxorg/enbox/commit/7a2a6f19e8910b2c71ae5f3f3827f012484f4f5d), [`cd8d78d`](https://github.com/enboxorg/enbox/commit/cd8d78d79116d4ec6bd1472e031f62e61345d30d)]:
  - @enbox/agent@0.8.48

## 0.6.93

### Patch Changes

- [#1702](https://github.com/enboxorg/enbox/pull/1702) [`39408a9`](https://github.com/enboxorg/enbox/commit/39408a970038382e52691be69549799917857d9a) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Start initial sync catch-up in the background after auth session state is committed so slow or unavailable DWNs do not delay session restore, vault setup, portable import, delegated connect finalization, or identity switching. Background startup is session-owned so a later lock still stops a startup that outlives its session.

- [#1700](https://github.com/enboxorg/enbox/pull/1700) [`ca7fa4d`](https://github.com/enboxorg/enbox/commit/ca7fa4de2e6c0086fb669b84598d73279201a634) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Bound sync-registration repair waits during session restore so stale sync lifecycle work cannot leave interactive unlocks pending indefinitely.

- [#1699](https://github.com/enboxorg/enbox/pull/1699) [`8156aa2`](https://github.com/enboxorg/enbox/commit/8156aa22db89acd0db16538c95096bf9fe354ab6) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Make password-provider fallback explicit so cancellation and real authorization failures stop instead of being hidden by another provider.

- Updated dependencies [[`cbda9fb`](https://github.com/enboxorg/enbox/commit/cbda9fbe9a5470bba9414cf0c96daa06626425d4), [`4d29472`](https://github.com/enboxorg/enbox/commit/4d29472f14bce382c9bf7f1a1c5dd1032deaf4f7), [`968f418`](https://github.com/enboxorg/enbox/commit/968f41864548327a96a34712e5d16a572a9fc2c3), [`7093953`](https://github.com/enboxorg/enbox/commit/70939538b13844bb892939d45b47f19daafb5093), [`325c2f1`](https://github.com/enboxorg/enbox/commit/325c2f1133d669c55e808890d833d49eb1908898), [`1e0e963`](https://github.com/enboxorg/enbox/commit/1e0e963675ad9bc7d88d724c852d2a034cbcf0bc), [`73dff1d`](https://github.com/enboxorg/enbox/commit/73dff1dfba71ca1b0cce76aa9649323d7455a89f), [`a5250c4`](https://github.com/enboxorg/enbox/commit/a5250c45129a91f345a5c38bbbc1186ce198e32e)]:
  - @enbox/agent@0.8.47
  - @enbox/dwn-clients@0.4.35
  - @enbox/dwn-sdk-js@0.4.27
  - @enbox/common@0.1.8
  - @enbox/connect@0.1.23
  - @enbox/crypto@0.1.11
  - @enbox/dids@0.1.12

## 0.6.92

### Patch Changes

- [#1670](https://github.com/enboxorg/enbox/pull/1670) [`2e44c90`](https://github.com/enboxorg/enbox/commit/2e44c903854b45ab538052aa30df0a3f58471676) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Park delegated sync after confirmed wallet approval expiry or revocation, preserving registrations and followed contexts until fresh approval resumes them. Resolve shared feed authorization once per identity before planning its endpoints.

- [#1668](https://github.com/enboxorg/enbox/pull/1668) [`ab6cbfd`](https://github.com/enboxorg/enbox/commit/ab6cbfdd236af8fbf291a6307ac1e56e64f4c1e9) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Preserve transient DID gateway failures through endpoint discovery, signing-method lookup, and local key and grant reads. Defer dependent sync and connection-monitor work until its next recovery attempt, keeping confirmed authorization and trusted cached DID documents available during an outage while retaining diagnostics for unexpected failures. Keep redirect and URL-handling failures distinct from transport failures so they cannot trigger retained DID fallback.

- Updated dependencies [[`21ec003`](https://github.com/enboxorg/enbox/commit/21ec00321e797487b5529884c542e7de95531b87), [`24f00aa`](https://github.com/enboxorg/enbox/commit/24f00aad3b6f43e4c1b7aaa39a73f8cd3d721841), [`e17d307`](https://github.com/enboxorg/enbox/commit/e17d307d268cbcc3a773490b618b56589298314a), [`d39687a`](https://github.com/enboxorg/enbox/commit/d39687a09c617a3d7e1feba0a66344a0c369a29b), [`2e44c90`](https://github.com/enboxorg/enbox/commit/2e44c903854b45ab538052aa30df0a3f58471676), [`ab6cbfd`](https://github.com/enboxorg/enbox/commit/ab6cbfdd236af8fbf291a6307ac1e56e64f4c1e9), [`19f8374`](https://github.com/enboxorg/enbox/commit/19f83745aee9e274cd33f71f0c9fe0b382180396), [`162060d`](https://github.com/enboxorg/enbox/commit/162060d8ce8d62d4caeeff22f04bf7e566ef4e0f), [`77e689c`](https://github.com/enboxorg/enbox/commit/77e689ce1a35b0408ea53bfef0631f8438299810), [`994f448`](https://github.com/enboxorg/enbox/commit/994f4484e605ad8e626652b4d69b7d240eda032f), [`9caf4de`](https://github.com/enboxorg/enbox/commit/9caf4de88a726c433c8be69c9dd003f539b979c8), [`d34582d`](https://github.com/enboxorg/enbox/commit/d34582da959f2da5b1dc92eab210deddfb77e03b)]:
  - @enbox/agent@0.8.46
  - @enbox/dwn-sdk-js@0.4.26
  - @enbox/dwn-clients@0.4.34
  - @enbox/common@0.1.7
  - @enbox/dids@0.1.11
  - @enbox/connect@0.1.22
  - @enbox/crypto@0.1.10

## 0.6.91

### Patch Changes

- [#1651](https://github.com/enboxorg/enbox/pull/1651) [`b7182d7`](https://github.com/enboxorg/enbox/commit/b7182d7b120ea616a9e55802a90760aee7ba3301) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: make delegated-session revocation cleanup durable and fail closed

- Updated dependencies [[`e87c522`](https://github.com/enboxorg/enbox/commit/e87c522e786c13bb86fc5ef539d205dfcc848223), [`8936a7c`](https://github.com/enboxorg/enbox/commit/8936a7cb1312706689e7480757a948dba417a988)]:
  - @enbox/agent@0.8.45

## 0.6.90

### Patch Changes

- Updated dependencies [[`5d1c013`](https://github.com/enboxorg/enbox/commit/5d1c0138151b886f52e113070038336da2856490)]:
  - @enbox/dwn-clients@0.4.33
  - @enbox/agent@0.8.44

## 0.6.89

### Patch Changes

- Updated dependencies [[`b9b6e84`](https://github.com/enboxorg/enbox/commit/b9b6e84c9614adc81d63896491b2bc927e34547d)]:
  - @enbox/agent@0.8.43

## 0.6.88

### Patch Changes

- Updated dependencies [[`8f4715d`](https://github.com/enboxorg/enbox/commit/8f4715d461862ea11ab560b75338ebdcd87b79bf)]:
  - @enbox/agent@0.8.42

## 0.6.87

### Patch Changes

- [#1637](https://github.com/enboxorg/enbox/pull/1637) [`1af0250`](https://github.com/enboxorg/enbox/commit/1af0250c6632002121d43cc3a8d37ce20db1bc84) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: add request-time app identity hints, compatible session metadata, one-hour grant defaults, provider-selected lifetimes, and recoverable profile-locked reconnect routes

- Updated dependencies [[`1af0250`](https://github.com/enboxorg/enbox/commit/1af0250c6632002121d43cc3a8d37ce20db1bc84)]:
  - @enbox/dwn-sdk-js@0.4.25
  - @enbox/connect@0.1.21
  - @enbox/agent@0.8.41
  - @enbox/dwn-clients@0.4.32

## 0.6.86

### Patch Changes

- [#1626](https://github.com/enboxorg/enbox/pull/1626) [`7435259`](https://github.com/enboxorg/enbox/commit/743525922b963264c909f25c6a98d688807b5fb0) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Replace separate sync identity registration and update operations with an idempotent options setter, atomic routing refreshes, cross-context registration wakes, and idempotent removal.

- [#1634](https://github.com/enboxorg/enbox/pull/1634) [`1eabea1`](https://github.com/enboxorg/enbox/commit/1eabea135a67906fb9730c58244f40077e312bec) Thanks [@LiranCohen](https://github.com/LiranCohen)! - refactor: simplify application lifecycle, observable views, sync status, and package re-exports.

  `createConnectionStore()` now requires an application manifest and exposes one
  `ConnectionStore` type; protocol-less callers should compose `AuthManager` with
  `Enbox.fromSession()`. The store no longer exposes its internally owned auth
  manager. Connected snapshots are phase-discriminated and expose identity facts
  through `snapshot.session`. Record and context views now implement the shared
  `ObservableStore` contract with `getSnapshot()` instead of `getState()`. The
  application-level `Enbox.getDwnEndpointStatus()` convenience and the
  `ApplicationConnectionStore*` and listener aliases are removed.

  `ConnectionStore.connect()` now transparently refreshes a surviving delegated
  session when wallet reapproval is required, so applications no longer inspect
  the underlying auth manager to choose between connect and refresh. Sync policy
  is now configured when the store is created rather than per `connect()` call.

  The agent consolidates sync status projection and persistence internals and
  removes `clearDeadLetter()`, `clearAllDeadLetters()`, and the redundant
  `getRemoteSyncStatus()` wrapper; dead letters heal automatically and remote
  rows are available through `getIdentitySyncStatus(did).remotes`. Browser and
  CLI entrypoints now re-export their complete environment-safe API and auth
  surfaces.

- Updated dependencies [[`54cb801`](https://github.com/enboxorg/enbox/commit/54cb80166846b3395cd3543ae8a1c387ae5857d3), [`7435259`](https://github.com/enboxorg/enbox/commit/743525922b963264c909f25c6a98d688807b5fb0), [`7435259`](https://github.com/enboxorg/enbox/commit/743525922b963264c909f25c6a98d688807b5fb0), [`1eabea1`](https://github.com/enboxorg/enbox/commit/1eabea135a67906fb9730c58244f40077e312bec), [`85dfa69`](https://github.com/enboxorg/enbox/commit/85dfa69369c3ff28c41320a7a79336b2416735b1)]:
  - @enbox/dwn-sdk-js@0.4.24
  - @enbox/agent@0.8.40
  - @enbox/connect@0.1.20
  - @enbox/dwn-clients@0.4.31

## 0.6.85

### Patch Changes

- [#1614](https://github.com/enboxorg/enbox/pull/1614) [`2cf5cfc`](https://github.com/enboxorg/enbox/commit/2cf5cfcaf8046fe4895233e45ff5760e083bf6bc) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Resolve and cache DID-advertised DWN endpoints, expose friendly endpoint status with an opt-in service-config wake, and preserve authoritative endpoints during recovery unless explicitly replaced. Connection snapshots now expose an immediate `disconnecting` phase, and owned `Enbox.disconnect()` calls surface teardown failures.

  Remove the obsolete `getDwnEndpointUrlsForTarget()` local/remote union API and `remoteEndpointsOnly` request marker; callers now use DID-advertised endpoints and explicitly compose any known local endpoint they need.

  Use `AuthManager.restoreFromPhrase()` as the single phrase-recovery entry point; generic `connect()` and `connectVault()` no longer accept a recovery phrase.

- Updated dependencies [[`aa471e4`](https://github.com/enboxorg/enbox/commit/aa471e429731ae612f92e5df65a95c1c36036f79), [`175222e`](https://github.com/enboxorg/enbox/commit/175222e679ab2c1c7cf293eaea8a59dab906e4f2), [`2cf5cfc`](https://github.com/enboxorg/enbox/commit/2cf5cfcaf8046fe4895233e45ff5760e083bf6bc)]:
  - @enbox/dwn-clients@0.4.30
  - @enbox/dids@0.1.10
  - @enbox/agent@0.8.39
  - @enbox/connect@0.1.19
  - @enbox/dwn-sdk-js@0.4.23

## 0.6.84

### Patch Changes

- Updated dependencies [[`2eee007`](https://github.com/enboxorg/enbox/commit/2eee007892807d44dad8ce828afe19aee7dfe18d)]:
  - @enbox/dwn-sdk-js@0.4.22
  - @enbox/agent@0.8.38
  - @enbox/connect@0.1.18
  - @enbox/dwn-clients@0.4.29

## 0.6.83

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

- Updated dependencies [[`aa2f44c`](https://github.com/enboxorg/enbox/commit/aa2f44c13245b76e3494974a63a94e6416b26ee5)]:
  - @enbox/agent@0.8.37
  - @enbox/common@0.1.6
  - @enbox/dwn-sdk-js@0.4.21
  - @enbox/connect@0.1.17
  - @enbox/crypto@0.1.9
  - @enbox/dids@0.1.9
  - @enbox/dwn-clients@0.4.28

## 0.6.82

### Patch Changes

- Updated dependencies [[`87129bd`](https://github.com/enboxorg/enbox/commit/87129bd86cd1c3a0c0c7d288407f063e3ef5a030), [`23b11e8`](https://github.com/enboxorg/enbox/commit/23b11e899f8f463ea897a6af17858ae639b34c48), [`41ce181`](https://github.com/enboxorg/enbox/commit/41ce181a981b17cc82d50bc496b0a2cab97df820), [`cf909fd`](https://github.com/enboxorg/enbox/commit/cf909fd4f6394d81e87e0a24d6f46ea1bb76a1a1), [`cb112bc`](https://github.com/enboxorg/enbox/commit/cb112bcbc0b4e0f545ad5852a6c5fcd10fd0103b), [`23b11e8`](https://github.com/enboxorg/enbox/commit/23b11e899f8f463ea897a6af17858ae639b34c48), [`e6b1c06`](https://github.com/enboxorg/enbox/commit/e6b1c0636c3c63a9fba2dd154db38f147358c460), [`16b7cbc`](https://github.com/enboxorg/enbox/commit/16b7cbc5e7d5f69dc0b87738c0cc6e69951ce649)]:
  - @enbox/agent@0.8.36
  - @enbox/dwn-sdk-js@0.4.20
  - @enbox/connect@0.1.16
  - @enbox/dwn-clients@0.4.27

## 0.6.81

### Patch Changes

- [#1492](https://github.com/enboxorg/enbox/pull/1492) [`fb7ca10`](https://github.com/enboxorg/enbox/commit/fb7ca10fdc7b58a2e97d59658063033805491a9a) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add typed application manifests and structural protocol-request normalization. Applications can retain `TypedProtocol` codecs locally while projecting only raw definitions and explicit permission policies into delegated auth requests.

- Updated dependencies [[`00dafdf`](https://github.com/enboxorg/enbox/commit/00dafdf88c517df248639680dc89616e9f42616d), [`c625d63`](https://github.com/enboxorg/enbox/commit/c625d6398feff887d2051bba6e5d5e306eaa3fdf), [`d818618`](https://github.com/enboxorg/enbox/commit/d8186183f76b5556c26dd94a3ece5fc3db411a44), [`659372d`](https://github.com/enboxorg/enbox/commit/659372de22c2cf7481fa4d28ba2b6380483e93a4), [`2a4223a`](https://github.com/enboxorg/enbox/commit/2a4223a8255c7c9c6efc1245021fd620f11902ba), [`9511e65`](https://github.com/enboxorg/enbox/commit/9511e6566d92bb7b89e8c35fe3f0602c3a313e4b), [`d257e04`](https://github.com/enboxorg/enbox/commit/d257e04b5001f596d28691c942ca5d0bf25c2c22), [`8b0dc99`](https://github.com/enboxorg/enbox/commit/8b0dc99476d7981a2f2bd97fabbf0ecbe4754d33)]:
  - @enbox/dwn-sdk-js@0.4.19
  - @enbox/agent@0.8.35
  - @enbox/connect@0.1.15
  - @enbox/dwn-clients@0.4.26

## 0.6.80

### Patch Changes

- Updated dependencies [[`ddff1e1`](https://github.com/enboxorg/enbox/commit/ddff1e18e854053a901ba601cb4102ead4b6e36c), [`ddff1e1`](https://github.com/enboxorg/enbox/commit/ddff1e18e854053a901ba601cb4102ead4b6e36c), [`f8a7ff1`](https://github.com/enboxorg/enbox/commit/f8a7ff1f9a40af66e1bdeb313e1131d7cbe12a48), [`ddff1e1`](https://github.com/enboxorg/enbox/commit/ddff1e18e854053a901ba601cb4102ead4b6e36c)]:
  - @enbox/agent@0.8.34
  - @enbox/dwn-sdk-js@0.4.18
  - @enbox/connect@0.1.14
  - @enbox/dwn-clients@0.4.25

## 0.6.79

### Patch Changes

- [#1435](https://github.com/enboxorg/enbox/pull/1435) [`e07585c`](https://github.com/enboxorg/enbox/commit/e07585ce0e7ffcb65a32c51e1da22d48588339e0) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add `records.observe()` as the single high-level reactive Records primitive. It
  publishes bounded immutable query snapshots, treats local subscription events
  as wake hints, coalesces rematerialization, and reports loading, ready, stale,
  or error currentness from the existing sync registration and link state.

  Sessions now carry an owner-controlled `AbortSignal`; lock, disconnect,
  shutdown, identity replacement, and successful grant refresh fence resources
  bound to the previous authorization. Refresh reuses the delegate identity but
  installs a new session lifetime; a failed or denied refresh leaves the existing
  session active. `AuthManager` installs the exact active session before publishing
  the wake-only `session-start` event; consumers read the authoritative manager
  session instead of reconstructing a capability from event metadata, and the
  redundant `AuthSessionInfo` projection is removed. A view publishes one terminal
  error before closing when that lifetime ends. Successful automatic refresh makes
  `ConnectionStore` publish a replacement `Enbox`; direct session consumers
  recreate resources from the replacement `AuthManager.session`.

  Sync registration changes and ephemeral pull currentness are now observable.
  Replication-link snapshots combine durable checkpoints with current controller
  status, connectivity, and whether every accepted remote-feed wake is covered
  by a completed pull pass; checkpoint events remain progress-only.

- Updated dependencies [[`ca04167`](https://github.com/enboxorg/enbox/commit/ca04167e6e6e61eea56eedd5eb7acbc3b909fd4c), [`fe5f985`](https://github.com/enboxorg/enbox/commit/fe5f9859438ce1e9663cfc7bda1b5c6eb82b7774), [`f804103`](https://github.com/enboxorg/enbox/commit/f80410366f4e3798018618f2f15ed014fd3796e8), [`23d84a4`](https://github.com/enboxorg/enbox/commit/23d84a4cd94d169423d9fbe5c84b5e7bd803b134), [`2c78d33`](https://github.com/enboxorg/enbox/commit/2c78d3371c3cb26fea33245866326b9e43df528e), [`e07585c`](https://github.com/enboxorg/enbox/commit/e07585ce0e7ffcb65a32c51e1da22d48588339e0), [`fe5f985`](https://github.com/enboxorg/enbox/commit/fe5f9859438ce1e9663cfc7bda1b5c6eb82b7774), [`50c40fd`](https://github.com/enboxorg/enbox/commit/50c40fd50950d5a25c0d5c342f55b078adf247e9), [`7a6abfd`](https://github.com/enboxorg/enbox/commit/7a6abfd92ca2cb019f5a7aa5260d12d06c59ce8d), [`713c757`](https://github.com/enboxorg/enbox/commit/713c7577c2ece2f59929f5f226abdf6cf40a7e1c)]:
  - @enbox/common@0.1.5
  - @enbox/dwn-sdk-js@0.4.17
  - @enbox/agent@0.8.33
  - @enbox/connect@0.1.13
  - @enbox/crypto@0.1.8
  - @enbox/dids@0.1.8
  - @enbox/dwn-clients@0.4.24

## 0.6.78

### Patch Changes

- Updated dependencies [[`4043f46`](https://github.com/enboxorg/enbox/commit/4043f46136cf23f08eb092976f1cb12cbb600ca7), [`bd3ea12`](https://github.com/enboxorg/enbox/commit/bd3ea128fdad3c28e2291028b054640ecfc159e2), [`61ceb57`](https://github.com/enboxorg/enbox/commit/61ceb575144c0eea39cee6938ce2f2c474c8b6f2), [`64115f8`](https://github.com/enboxorg/enbox/commit/64115f8d9fbfb37bf16cb04603556a0873de6b53), [`4426e72`](https://github.com/enboxorg/enbox/commit/4426e72a213fffbf420ce776fb2adb31c9c4f9b3), [`82e2f62`](https://github.com/enboxorg/enbox/commit/82e2f628fd6441eb4ca81be0b13952d11fbe6cba), [`a0aa94e`](https://github.com/enboxorg/enbox/commit/a0aa94e727320063dbb806aab57979abbbfb82b1), [`c603c33`](https://github.com/enboxorg/enbox/commit/c603c333387644b2d250cc4e778be1ebb14581ff), [`bd3ea12`](https://github.com/enboxorg/enbox/commit/bd3ea128fdad3c28e2291028b054640ecfc159e2), [`87afa05`](https://github.com/enboxorg/enbox/commit/87afa055a2aa23e7981f83dbff1ff2add138ea94), [`4062e4a`](https://github.com/enboxorg/enbox/commit/4062e4ab7e588c11a7f2fcfe302ac5cf048e4624), [`686c918`](https://github.com/enboxorg/enbox/commit/686c918e33d11af23314a2be421d3b66028020a1), [`7a437b2`](https://github.com/enboxorg/enbox/commit/7a437b2bed8cdb88b30eec86fb6420801845a352), [`06793a4`](https://github.com/enboxorg/enbox/commit/06793a4ddb8577b6f73c59db001e89fa2499f18c)]:
  - @enbox/agent@0.8.32
  - @enbox/dwn-clients@0.4.23
  - @enbox/dwn-sdk-js@0.4.16
  - @enbox/connect@0.1.12

## 0.6.77

### Patch Changes

- Updated dependencies [[`bad337e`](https://github.com/enboxorg/enbox/commit/bad337e27a7f5e1029780401a419bc5c313c03ff), [`7267cf1`](https://github.com/enboxorg/enbox/commit/7267cf1e406484d3361d926368a97e2b0353a9a3), [`6688e32`](https://github.com/enboxorg/enbox/commit/6688e327e27d52a55d6daabdcfe1195f2954a67a)]:
  - @enbox/agent@0.8.31
  - @enbox/dwn-sdk-js@0.4.15
  - @enbox/connect@0.1.11
  - @enbox/dwn-clients@0.4.22

## 0.6.76

### Patch Changes

- [#1373](https://github.com/enboxorg/enbox/pull/1373) [`da812fc`](https://github.com/enboxorg/enbox/commit/da812fcfd501f4135682683f2960793c0ad37d26) Thanks [@poindex-bot](https://github.com/poindex-bot)! - refactor: the sync engine is live-only — poll mode removed. startSync starts live sync; `interval` now sets the periodic settle-check cadence. Userland polling remains trivial via the public one-shot sync(): setInterval(() => { agent.sync.sync().catch(console.error); }, ms).

- Updated dependencies [[`257fa11`](https://github.com/enboxorg/enbox/commit/257fa11e014b59a758e93dcdeb8dec9b6deb989b), [`da812fc`](https://github.com/enboxorg/enbox/commit/da812fcfd501f4135682683f2960793c0ad37d26), [`83020bd`](https://github.com/enboxorg/enbox/commit/83020bdcf86e4db86f00f877c88427fc7e36f7bc), [`8b9ab70`](https://github.com/enboxorg/enbox/commit/8b9ab7017d5ac9d37920249c54d75264cad1fe99), [`3804b5d`](https://github.com/enboxorg/enbox/commit/3804b5dc1ddb94cd7beaff7045345efd474f6965), [`b334497`](https://github.com/enboxorg/enbox/commit/b33449751d36dd5c3bfddce7d208c75a9418bf50), [`08c6912`](https://github.com/enboxorg/enbox/commit/08c69121ecdfcfe2adc7758e7242d28b894caa95)]:
  - @enbox/agent@0.8.30

## 0.6.75

### Patch Changes

- Updated dependencies [[`9dd09a6`](https://github.com/enboxorg/enbox/commit/9dd09a6d76a98eb54da813b1a3dc9b648527f7f3), [`33a4dea`](https://github.com/enboxorg/enbox/commit/33a4deab2e15b46d545154cbca2836ef0af0f7ca), [`535922a`](https://github.com/enboxorg/enbox/commit/535922a5c7c4312bac6155cfa34cff38bf458080)]:
  - @enbox/agent@0.8.29
  - @enbox/dwn-clients@0.4.21
  - @enbox/dwn-sdk-js@0.4.14
  - @enbox/connect@0.1.10

## 0.6.74

### Patch Changes

- [#1313](https://github.com/enboxorg/enbox/pull/1313) [`8d59d0b`](https://github.com/enboxorg/enbox/commit/8d59d0b39e7d0cfefdb4a416da669aa77a69cda7) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: preserve stateful provider-auth callback behavior during DWN registration

- [#1355](https://github.com/enboxorg/enbox/pull/1355) [`cd6940e`](https://github.com/enboxorg/enbox/commit/cd6940e28434cac31587bd2745ce3411d670bfa3) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: add a framework-agnostic connection store and a typed connect-denied error

  - `@enbox/auth`: connect, refresh, and wallet-connect denials now throw a typed `ConnectDeniedError` (messages unchanged); branch on the new `isConnectDeniedError()` predicate instead of string-matching error messages.
  - `@enbox/api`: new `createConnectionStore()` — a headless, subscribable store that composes `AuthManager` + `Enbox` into one observable state machine (`initializing | disconnected | connecting | connected | error`), with `getSnapshot()`/`subscribe()` for `useSyncExternalStore`-style bindings, in-flight guards, delegated connection monitoring, and `dispose()` teardown.
  - `@enbox/browser`: re-exports `createConnectionStore`, its types, `ConnectDeniedError`, and `isConnectDeniedError`.

- [#1308](https://github.com/enboxorg/enbox/pull/1308) [`9889d7d`](https://github.com/enboxorg/enbox/commit/9889d7dcaf9fb53d2da7efea08b8d3c3f173932e) Thanks [@poindex-bot](https://github.com/poindex-bot)! - refactor: reduce cognitive complexity in connect/session functions (Sonar S3776)

  Behavior-preserving extract-method refactoring of 7 auth functions flagged for
  excessive cognitive complexity (CC 17–34), bringing each to the ≤15 threshold. Each
  extraction lifts a contiguous logical unit (a validation pass, a branch handler, a
  retry/fallback block) into a named helper called at the exact same point; no
  validation/auth/security check was reordered, weakened, or removed, and no error
  type/message changed.

  - `AuthManager._pollConnectionMonitor` — status-handling and error-handling extracted.
  - `connect/lifecycle.ts` `registerSyncScopeForIdentity` / `processDelegateGrantsForExistingIdentity`
    — the shared "register-or-fallback-to-update" and "unregister-tolerating-not-registered"
    blocks factored into helpers (identical error-message checks preserved).
  - `connect/status.ts` `computeConnectionStatus` — timestamp resolution, grant grouping,
    newest-group selection, and status derivation extracted.
  - `connect/restore.ts` `restoreSession` / `retryOrphanedRevocations` — password resolution,
    retry maintenance, identity resolution, and revocation bookkeeping extracted.
  - `registration.ts` `registerWithDwnEndpoints` — token loading, per-endpoint dispatch,
    provider-auth resolution/refresh, and token persistence extracted (CSRF check and the
    nested provider-auth conditionals preserved without inversion).

  The worst offender — `auth-manager.ts` `_getConnectionMonitorStatus` (CC 143) — is
  intentionally deferred to a dedicated follow-up.

  Verified: `@enbox/auth` build + lint clean; all 570 auth tests pass.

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

- [#1331](https://github.com/enboxorg/enbox/pull/1331) [`d6f72b4`](https://github.com/enboxorg/enbox/commit/d6f72b4ec9f50fd86f288021416c7f22a61c60ed) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: resolve open SonarCloud reliability findings (medium impact)

  - `@enbox/dwn-server-admin-ui`: add an explicit `type="button"` to every
    standalone action `<button>` (none are inside a `<form>`), so clicking them
    can never trigger an implicit form submission (Sonar S9011).
  - `@enbox/auth`: replace the regex-based `<code><separator><detail>` parser in
    `connect/status.ts` with an equivalent hand-written scan. The previous regex
    nested a quantified group inside an optional alternative
    (`\s+(?:[:-]\s*)?`), which Sonar's static analysis flags as capable of
    super-linear backtracking (S8786) even though empirical testing showed no
    actual quadratic blowup. The replacement is provably linear and was verified
    byte-for-byte equivalent to the old regex across 200k fuzzed inputs.

  Also fixes the same button-type issue in two `apps/docs` components
  (non-published, no changeset needed for `@enbox/docs`).

- [#1302](https://github.com/enboxorg/enbox/pull/1302) [`12ce706`](https://github.com/enboxorg/enbox/commit/12ce706f9412d8405f130c2fd56c3c8f898db8c1) Thanks [@poindex-bot](https://github.com/poindex-bot)! - fix: resolve Sonar reliability findings

  - **dwn-sdk-js** (S7746): drop the redundant `Promise.resolve()` wrapper in the async `Secp256r1.sign()`.
  - **auth** (S8786): rewrite the `normalizeErrorText` status-prefix regex with first-character-disjoint separator alternation, eliminating super-linear backtracking. Behavior-preserving (verified equivalent across 36 inputs).
  - **browser** (S2310, S1994): remove loop-counter mutations in the QR encoder — derive the shifted timing column instead of reassigning the counter, and use a `while` + toggle for pad-byte generation. Output is module-for-module identical to the reference encoder.

- [#1336](https://github.com/enboxorg/enbox/pull/1336) [`c7d1b82`](https://github.com/enboxorg/enbox/commit/c7d1b8265a73134cd55a6330b29d1ede137302c4) Thanks [@poindex-bot](https://github.com/poindex-bot)! - feat(agent): per-delivery sync events, scoped one-shot sync, coalesced concurrency, and per-link replication status; feat(auth): explicit sync mode option

  Sync engine (`@enbox/agent`):

  - New `delivery:applied` sync event, emitted once per **freshly** applied message a live-pull delivery admits — the delivered root AND any fetched dependency (parent, role record, initial write) the closure admitted alongside it — each with a routing descriptor (`interface`, `method`, `protocol`, `protocolPath`, `recordId`, `contextId`, `author`, `messageTimestamp`) so apps can invalidate exactly the affected state without re-querying. Echoes of messages the store already held (`Duplicate`/`Superseded` applies) do not emit — `admitClosure` now reports `freshEntries` (message + CID) alongside `appliedCids`.
  - `sync(direction?, options?)` accepts `options.did` to scope a one-shot run to a single registered identity's replication targets (an app-triggered "pull my inbox now" no longer re-reconciles every identity). An unregistered DID rejects.
  - Concurrent `sync()` calls now coalesce into one queued follow-up run instead of throwing `Sync operation is already in progress` — joined requests merge (differing directions widen to both, differing scopes widen to unscoped) and share the follow-up's outcome. A runtime transition (`stopSync`/`clear`/`close`/mode switch) while the follow-up is still queued cancels it, rejecting joiners with the new exported `SyncRunCancelledError` — a resolved `sync()` always means a run covering the request completed.
  - New `getReplicationLinks(tenantDid?)` returns read-only per-link snapshots (scope, status, connectivity, checkpoint positions, last activity). All links `'live'` is the per-identity caught-up signal for hot-added identities; `startSync()` resolving covers identities registered before start (now documented).
  - End-to-end regression coverage for the peer-authored inbox pattern: an `anyone`-create record written by a foreign author into the tenant's remote DWN is delivered through live sync in real time, wakes local `MessagesSubscribe` subscribers, and emits `delivery:applied` — including for identities hot-added after `startSync()`.

  Auth (`@enbox/auth`):

  - `SyncOption` now accepts `'live'` and `{ mode: 'live' | 'poll', interval? }` in addition to `'off'`. The bare interval string form (which silently selects poll mode and gives up real-time delivery) is deprecated and logs a one-time warning; behaviour is otherwise unchanged.

- Updated dependencies [[`c4ee0bc`](https://github.com/enboxorg/enbox/commit/c4ee0bc057fb5b2278926fe1d9d1add618acc08d), [`6ad8f08`](https://github.com/enboxorg/enbox/commit/6ad8f08b2b87a9915ddbc6b289284a2b6635fbbd), [`16c8ea4`](https://github.com/enboxorg/enbox/commit/16c8ea46380d303fb20eeec7047b5f1f286f661f), [`3e6d5fe`](https://github.com/enboxorg/enbox/commit/3e6d5fe51f3ae16db0c08174132bcdc828f15c93), [`e83cb4b`](https://github.com/enboxorg/enbox/commit/e83cb4b05e7f184e515ccd547f5ac1c346fea045), [`f41a755`](https://github.com/enboxorg/enbox/commit/f41a755adfe769ad1ca5b00b7275059f2ed2305e), [`73a76e1`](https://github.com/enboxorg/enbox/commit/73a76e1099ebfb6b8e399431541a43d14d3df5ec), [`8f6cc7d`](https://github.com/enboxorg/enbox/commit/8f6cc7de740771a15a7eb1732d0597b2082fb347), [`d5c8e83`](https://github.com/enboxorg/enbox/commit/d5c8e8300ffb30ba89580ea0a37c3f9513470572), [`3309d87`](https://github.com/enboxorg/enbox/commit/3309d87efdea35ca784917b3b0ec05362a4a7c81), [`7f4c4e7`](https://github.com/enboxorg/enbox/commit/7f4c4e7b485f47b8cf0d6c40d60054363f4c56e3), [`a40eb11`](https://github.com/enboxorg/enbox/commit/a40eb11831bd9e669ed1a6b5dca58274be82d9de), [`e33cf82`](https://github.com/enboxorg/enbox/commit/e33cf820fec511d09676f5ea5473fa6db8727c5f), [`4430d0d`](https://github.com/enboxorg/enbox/commit/4430d0df16b34215f3db6965960e07a67f6d8441), [`6151a52`](https://github.com/enboxorg/enbox/commit/6151a5249e4cee07673cff0290cdbcb03d80db86), [`a4fb419`](https://github.com/enboxorg/enbox/commit/a4fb419d9475b9d21e518028411ef149c47cbdc9), [`757cff1`](https://github.com/enboxorg/enbox/commit/757cff17cbb8bec36f806eec1a8ee3606f3c9ae2), [`2b50952`](https://github.com/enboxorg/enbox/commit/2b5095252fc621d6ea35db5a330759009c2a88e2), [`f6c1c59`](https://github.com/enboxorg/enbox/commit/f6c1c59962f56e39327461b5536b0fefb5b099a7), [`451fd02`](https://github.com/enboxorg/enbox/commit/451fd024b25158be1290d589e2a13a199bb1b58c), [`eabdec5`](https://github.com/enboxorg/enbox/commit/eabdec5c9efe2580ec3412edd07f8f2f0a3e5b67), [`537c16f`](https://github.com/enboxorg/enbox/commit/537c16f2406e29edf6f2f867c2fba35915104165), [`28407c2`](https://github.com/enboxorg/enbox/commit/28407c2fe21b5dab27a42c1ccef6786be6b8c211), [`1e8c7bb`](https://github.com/enboxorg/enbox/commit/1e8c7bb3e6b2df88ca3a6630c4bbdf408bedaefb), [`e22ac1d`](https://github.com/enboxorg/enbox/commit/e22ac1d30c09f7bce3bc4e634a4d5c7cdf95603e), [`12ce706`](https://github.com/enboxorg/enbox/commit/12ce706f9412d8405f130c2fd56c3c8f898db8c1), [`4c32046`](https://github.com/enboxorg/enbox/commit/4c320469d38f4f67c51ad6b82edca397fc0bd4c2), [`4498e5a`](https://github.com/enboxorg/enbox/commit/4498e5ad249bb38e24047d1665b6a19849f5c8a9), [`132cd4a`](https://github.com/enboxorg/enbox/commit/132cd4ad25c428991e60ea52f2871457169e9072), [`48fde39`](https://github.com/enboxorg/enbox/commit/48fde39d5857f8b7bb70ddbfc857ad276e49d27c), [`74dd445`](https://github.com/enboxorg/enbox/commit/74dd445b283e476eb3c26d6fbd3f193c32fa924e), [`a3c42d7`](https://github.com/enboxorg/enbox/commit/a3c42d777b9bb23448c3b8fd58f26c100ee42dd0), [`76be6bb`](https://github.com/enboxorg/enbox/commit/76be6bba0e0f7a3ae25ee1829915974581960982), [`9e4be6d`](https://github.com/enboxorg/enbox/commit/9e4be6de0206e0c3e2cbd5e235405cffef75e1bc), [`b964d48`](https://github.com/enboxorg/enbox/commit/b964d48ab993934337c348f6655e9923bfa409f3), [`f6c1c59`](https://github.com/enboxorg/enbox/commit/f6c1c59962f56e39327461b5536b0fefb5b099a7), [`c7d1b82`](https://github.com/enboxorg/enbox/commit/c7d1b8265a73134cd55a6330b29d1ede137302c4), [`d564725`](https://github.com/enboxorg/enbox/commit/d564725121d6488eea74790cb5279b505ff09dc9), [`f6c1c59`](https://github.com/enboxorg/enbox/commit/f6c1c59962f56e39327461b5536b0fefb5b099a7), [`f6c1c59`](https://github.com/enboxorg/enbox/commit/f6c1c59962f56e39327461b5536b0fefb5b099a7), [`d275b31`](https://github.com/enboxorg/enbox/commit/d275b31fb738a8f2aa2744dd14a4090481d2c9f4), [`418030a`](https://github.com/enboxorg/enbox/commit/418030a14cd84a889a57aefe0237e5a2f2c39395), [`5b4e0d3`](https://github.com/enboxorg/enbox/commit/5b4e0d305ab9c142111ba8ec553a4d4bd18a8ff7), [`dd311d4`](https://github.com/enboxorg/enbox/commit/dd311d4459a8da2b1c6e0b233c10a5fa299e6548), [`f6c1c59`](https://github.com/enboxorg/enbox/commit/f6c1c59962f56e39327461b5536b0fefb5b099a7), [`024cd55`](https://github.com/enboxorg/enbox/commit/024cd5592e5cecfbdea348747deb34da9ba21b94), [`b5f49ac`](https://github.com/enboxorg/enbox/commit/b5f49ace4e6ab9e1caf23afb2cdd8735d44985b3)]:
  - @enbox/agent@0.8.28
  - @enbox/dwn-sdk-js@0.4.13
  - @enbox/dwn-clients@0.4.20
  - @enbox/crypto@0.1.7
  - @enbox/dids@0.1.7
  - @enbox/connect@0.1.9
  - @enbox/common@0.1.4

## 0.6.73

### Patch Changes

- Updated dependencies [[`3a7325a`](https://github.com/enboxorg/enbox/commit/3a7325ad994b585b7fa0b98e2c8eed78d9b38131)]:
  - @enbox/agent@0.8.27
  - @enbox/dwn-clients@0.4.19

## 0.6.72

### Patch Changes

- Updated dependencies [[`f18cece`](https://github.com/enboxorg/enbox/commit/f18ceceeae21b85aa9898decffe479f6fb729bff)]:
  - @enbox/connect@0.1.8
  - @enbox/agent@0.8.26

## 0.6.71

### Patch Changes

- Updated dependencies [[`0a5cc42`](https://github.com/enboxorg/enbox/commit/0a5cc42c1d8920e6ba9326d6331b3b119c9e7892)]:
  - @enbox/connect@0.1.7
  - @enbox/agent@0.8.25

## 0.6.70

### Patch Changes

- [#1274](https://github.com/enboxorg/enbox/pull/1274) [`949fa2d`](https://github.com/enboxorg/enbox/commit/949fa2d1fa01e6aea41862b77cee64b42ca73c83) Thanks [@poindex-bot](https://github.com/poindex-bot)! - Add delegated connect-session status, expiry error helpers, opt-in monitoring, and same-delegate grant refresh across the auth and browser APIs. Refresh requests now carry an explicit wallet UI signal, reuse the existing delegate keys on popup and relay transports, and select fresh active grants over expired or superseded grants. Connect results now fail closed when grants come from the wrong owner, exceed the requested scope, or contain no usable requested grant.

- Updated dependencies [[`949fa2d`](https://github.com/enboxorg/enbox/commit/949fa2d1fa01e6aea41862b77cee64b42ca73c83)]:
  - @enbox/agent@0.8.24
  - @enbox/connect@0.1.6

## 0.6.69

### Patch Changes

- Updated dependencies [[`1341db0`](https://github.com/enboxorg/enbox/commit/1341db0976494bd0ec572fc61de3e480dfbbd081)]:
  - @enbox/crypto@0.1.6
  - @enbox/agent@0.8.23
  - @enbox/connect@0.1.5
  - @enbox/dids@0.1.6
  - @enbox/dwn-clients@0.4.18
  - @enbox/dwn-sdk-js@0.4.12

## 0.6.68

### Patch Changes

- Updated dependencies [[`48e3db8`](https://github.com/enboxorg/enbox/commit/48e3db8764e67e8e719cb0557fa7bf739768d9ca)]:
  - @enbox/dwn-sdk-js@0.4.11
  - @enbox/agent@0.8.22
  - @enbox/connect@0.1.4
  - @enbox/dwn-clients@0.4.17

## 0.6.67

### Patch Changes

- Updated dependencies [[`fbbad6f`](https://github.com/enboxorg/enbox/commit/fbbad6f735e4cebba3671fe42b989c381b553919)]:
  - @enbox/connect@0.1.3
  - @enbox/agent@0.8.21

## 0.6.66

### Patch Changes

- Updated dependencies [[`672a13f`](https://github.com/enboxorg/enbox/commit/672a13fd33dde00afdf8fd4fe2de649f06a1b93f)]:
  - @enbox/agent@0.8.20

## 0.6.65

### Patch Changes

- Updated dependencies [[`7e5f7ec`](https://github.com/enboxorg/enbox/commit/7e5f7ec504c8c4f552348c6a091fad389a408a45)]:
  - @enbox/connect@0.1.2
  - @enbox/agent@0.8.19

## 0.6.64

### Patch Changes

- Updated dependencies [[`95ff115`](https://github.com/enboxorg/enbox/commit/95ff11501400dbd0786f14e769d50b833a8a871d)]:
  - @enbox/agent@0.8.18

## 0.6.63

### Patch Changes

- Updated dependencies [[`a61819a`](https://github.com/enboxorg/enbox/commit/a61819abe3e53751782e50df9a1b26e52e65463f)]:
  - @enbox/agent@0.8.17

## 0.6.62

### Patch Changes

- [#1237](https://github.com/enboxorg/enbox/pull/1237) [`1a71f03`](https://github.com/enboxorg/enbox/commit/1a71f03093598f604445910ad1df1fb64e5685f4) Thanks [@poindex-bot](https://github.com/poindex-bot)! - feat: unify the connect handshake behind a single kernel. New `@enbox/connect` package: one JWE envelope (ECDH-ES/X25519 + XC20P, PIN folded into the KDF so it never transits), one request/response schema, JWT signing, wallet URI, relay transport, and `ConnectClient`/`ConnectProvider` state machines. The agent gains `executeConnectApproval` — the single transport-agnostic wallet-side approval ceremony — replacing `EnboxConnectProtocol` (deleted, including its hand-rolled compact-JWE serializer). Auth's relay client and the browser popup flow now ride the kernel; the browser P-256 ECDH + AES-GCM postMessage stack is deleted and both popup directions are now signed and encrypted with pinned-origin checks throughout.

- Updated dependencies [[`998232d`](https://github.com/enboxorg/enbox/commit/998232da2c4124b18bd014ffa6494156fd31cad7), [`1a71f03`](https://github.com/enboxorg/enbox/commit/1a71f03093598f604445910ad1df1fb64e5685f4), [`2501b96`](https://github.com/enboxorg/enbox/commit/2501b96d643124baebe7632ee369e893789c938b)]:
  - @enbox/crypto@0.1.5
  - @enbox/agent@0.8.16
  - @enbox/connect@0.1.1
  - @enbox/dwn-sdk-js@0.4.10
  - @enbox/dwn-clients@0.4.16
  - @enbox/dids@0.1.5

## 0.6.61

### Patch Changes

- [#1228](https://github.com/enboxorg/enbox/pull/1228) [`d1bc6e3`](https://github.com/enboxorg/enbox/commit/d1bc6e3be5ae95792c7378aff53824e67fbb952a) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Harden local-node ejection with authenticated stable drains, safe outage fallback, persisted consent, native token discovery, and durable local storage.

- [#1217](https://github.com/enboxorg/enbox/pull/1217) [`1e316ee`](https://github.com/enboxorg/enbox/commit/1e316eeca6a29453364cbc931c9407b36a1282f9) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: add browser local-node probing, pairing persistence, and token-authenticated DWN transports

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

- Updated dependencies [[`378f3d4`](https://github.com/enboxorg/enbox/commit/378f3d4b07a011e9f56852cfc0a4e9da8cd13bd4), [`d7f0a87`](https://github.com/enboxorg/enbox/commit/d7f0a87b211c7eb3fb2ee1e048a51b2deab2305a), [`49449ad`](https://github.com/enboxorg/enbox/commit/49449ade45463baa3ac2190c5455b7dba1f1e39b), [`d1bc6e3`](https://github.com/enboxorg/enbox/commit/d1bc6e3be5ae95792c7378aff53824e67fbb952a), [`c12b323`](https://github.com/enboxorg/enbox/commit/c12b3239ce03bf29bcd2b3a37c8c650c7b29ace1), [`98f4348`](https://github.com/enboxorg/enbox/commit/98f4348bfbfb7d5ddbc91787f4187958998ba011), [`1e316ee`](https://github.com/enboxorg/enbox/commit/1e316eeca6a29453364cbc931c9407b36a1282f9), [`55581c7`](https://github.com/enboxorg/enbox/commit/55581c71dc1ea7bc8715f92c56ba71692f7bc33e), [`cb7b51c`](https://github.com/enboxorg/enbox/commit/cb7b51c1ad3576fc8851e4ec41e55e46e5cb187f), [`acd3d4e`](https://github.com/enboxorg/enbox/commit/acd3d4eb54e32cee199759c06db0cbe699780d41), [`5ac59ff`](https://github.com/enboxorg/enbox/commit/5ac59fff9e1e2804def54b6b63cf49b75199b57c)]:
  - @enbox/agent@0.8.15
  - @enbox/dwn-clients@0.4.15
  - @enbox/common@0.1.3
  - @enbox/dids@0.1.4
  - @enbox/dwn-sdk-js@0.4.9
  - @enbox/crypto@0.1.4

## 0.6.60

### Patch Changes

- [#1202](https://github.com/enboxorg/enbox/pull/1202) [`d7467fe`](https://github.com/enboxorg/enbox/commit/d7467fef30d809e25bd0c840338301b9b9d912e0) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: carry the wallet connect request pointer and encryption key in the URI fragment

  `EnboxConnectProtocol` now exposes `buildWalletConnectUri` and `parseWalletConnectUri`, which place the relay `request_uri` and the single-use `encryption_key` in the URI **fragment** rather than the query string. The fragment never leaves the local channel (it is not sent to the wallet's web server on the deep-link path), so the single-use symmetric key protecting the pushed request cannot surface in server or CDN logs. `WalletConnect.initClient` builds the wallet URI through the new helper; consumers that read connect parameters from a wallet URI should parse them with `parseWalletConnectUri`.

- Updated dependencies [[`d7467fe`](https://github.com/enboxorg/enbox/commit/d7467fef30d809e25bd0c840338301b9b9d912e0)]:
  - @enbox/agent@0.8.14

## 0.6.59

### Patch Changes

- [#1187](https://github.com/enboxorg/enbox/pull/1187) [`96ea6cb`](https://github.com/enboxorg/enbox/commit/96ea6cbda08a4bb6540d8a4e2664278f82d6fba8) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: restore the active identity (not a stale delegate), remove revoked delegates on disconnect, and surface authorization failures in delegate protocol ensure

  restoreSession preferred any connected identity over the persisted active marker, so a leftover delegate from a disconnected session (grants revoked) shadowed the current one and every call failed with 401. Disconnect now also removes the dead delegate identity locally after clean revocation (kept while revocations are queued for retry), and TypedEnbox reports the query status when the wallet's protocol definition cannot be fetched instead of misreporting a revoked grant as a missing protocol.

- Updated dependencies [[`6b5b978`](https://github.com/enboxorg/enbox/commit/6b5b9786ee931f8d80d84e5f2865166c39568eb6)]:
  - @enbox/agent@0.8.13
  - @enbox/dwn-sdk-js@0.4.8
  - @enbox/dwn-clients@0.4.14

## 0.6.58

### Patch Changes

- [#1185](https://github.com/enboxorg/enbox/pull/1185) [`60a9abb`](https://github.com/enboxorg/enbox/commit/60a9abb62e3c16368793f17b9ee0e735938ae804) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: stop sync before revoking session grants and park links on revoked/expired authorization

  Disconnect revoked delegated grants while live sync still ran under them, so the engine treated the self-inflicted 401s as repairable failures — error stacks and pointless retries on every successful delegate disconnect. AuthManager.disconnect() now stops sync first (revocation delivery is direct RPC and unaffected), and SyncEngineLevel classifies GrantAuthorizationGrantRevoked/GrantAuthorizationGrantExpired/MessagesSubscribeDeliveryAuthorizationFailed as terminal: the link parks (paused) with one concise log line instead of repair-retrying, which also quiets wallet-initiated revocation while a tool is running.

- [#1183](https://github.com/enboxorg/enbox/pull/1183) [`0dd7dff`](https://github.com/enboxorg/enbox/commit/0dd7dffff90360b0d0e6d82574b3b9a33a872ab0) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: validate connect grants (grantee, scope subset) in the shared connect path for every transport

  The grantee-matches-delegate and granted-scopes-subset checks lived in the CLI handler only, so browser popup and direct relay connects imported whatever a wallet returned. The validation now runs in AuthManager's handler flow and in walletConnect, and @enbox/cli drops its private copy.

- Updated dependencies [[`60a9abb`](https://github.com/enboxorg/enbox/commit/60a9abb62e3c16368793f17b9ee0e735938ae804)]:
  - @enbox/agent@0.8.12

## 0.6.57

### Patch Changes

- [#1180](https://github.com/enboxorg/enbox/pull/1180) [`e4f3a08`](https://github.com/enboxorg/enbox/commit/e4f3a0878b59dddcfed83512969c5dac68fd2979) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: release sockets and store handles on shutdown so CLI processes exit

  WebSocket RPC connections are pooled process-wide with heartbeat timers and were never closed, keeping the event loop alive after AuthManager.shutdown() resolved; the agent's DWN stores, DID resolver cache, and vault/secret stores also stayed open, wedging same-dataPath reopens and cross-process writes. Adds WebSocketDwnRpcClient.closeAllConnections() and a close() contract to EnboxRpc, a full EnboxUserAgent.shutdown() lifecycle, and delegates AuthManager.shutdown() to it.

- Updated dependencies [[`e4f3a08`](https://github.com/enboxorg/enbox/commit/e4f3a0878b59dddcfed83512969c5dac68fd2979)]:
  - @enbox/dwn-clients@0.4.13
  - @enbox/agent@0.8.11

## 0.6.56

### Patch Changes

- [#1159](https://github.com/enboxorg/enbox/pull/1159) [`617edf4`](https://github.com/enboxorg/enbox/commit/617edf4168bd454fdd76ec0aba243f28b4dc9331) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: add a CLI relay connect handler package

- [#1173](https://github.com/enboxorg/enbox/pull/1173) [`6914270`](https://github.com/enboxorg/enbox/commit/69142706fa47c74304d357cc7865112dc0e46bff) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add pre-supplied delegate DID support to relay connect flows so CLI clients can keep delegate private keys local while wallets grant to the requested DID.

- Updated dependencies [[`617edf4`](https://github.com/enboxorg/enbox/commit/617edf4168bd454fdd76ec0aba243f28b4dc9331), [`6914270`](https://github.com/enboxorg/enbox/commit/69142706fa47c74304d357cc7865112dc0e46bff), [`9211810`](https://github.com/enboxorg/enbox/commit/921181002eacc4fdec2264c1334cc7e91b3b0781)]:
  - @enbox/agent@0.8.10

## 0.6.55

### Patch Changes

- [#1152](https://github.com/enboxorg/enbox/pull/1152) [`d006765`](https://github.com/enboxorg/enbox/commit/d00676570a8645ab440e017695351828354a2251) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: publish browser-conditioned entrypoints without Node global shim requirements

- [#1151](https://github.com/enboxorg/enbox/pull/1151) [`25a0d8c`](https://github.com/enboxorg/enbox/commit/25a0d8ca35157762aad360459bb81800e6e2d688) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: replace delegate response key delivery with sealed audience control records

- Updated dependencies [[`d006765`](https://github.com/enboxorg/enbox/commit/d00676570a8645ab440e017695351828354a2251), [`7ddb0d6`](https://github.com/enboxorg/enbox/commit/7ddb0d677065483968ef9d80773e3fd81048f4ad), [`37895ff`](https://github.com/enboxorg/enbox/commit/37895ff511258ed48d10660b1f73ce597e818921), [`cda1d31`](https://github.com/enboxorg/enbox/commit/cda1d31b4c8a7df444beadd0271ff50a3482fa00), [`5de6973`](https://github.com/enboxorg/enbox/commit/5de6973f98216a3732800a6ec461520b47171902), [`6660507`](https://github.com/enboxorg/enbox/commit/6660507d9fe4d1157c9afa2f870bd3f54b92c9f6), [`c33b1ae`](https://github.com/enboxorg/enbox/commit/c33b1ae23c152c9f27fb740fd650199acc958ad2), [`042879e`](https://github.com/enboxorg/enbox/commit/042879ea1e05d45b99ab35e23f1ab2f730afa757), [`efa5171`](https://github.com/enboxorg/enbox/commit/efa5171b36aa0f46e957e74506323f9cbd4d8dc7), [`97dced6`](https://github.com/enboxorg/enbox/commit/97dced6b0eb80fccbd71ea5a8a1c250ba40153bb), [`c6feb1c`](https://github.com/enboxorg/enbox/commit/c6feb1c1b80ef2646308c3499476802d12af702e), [`78cd3e5`](https://github.com/enboxorg/enbox/commit/78cd3e5b8412b308077f318b58bf5fd3db63d996), [`6bb25d3`](https://github.com/enboxorg/enbox/commit/6bb25d3f5cfa8dadbd3ae7cfe36f9c5d24bd554c), [`a9106f1`](https://github.com/enboxorg/enbox/commit/a9106f17c94aee5f236cd5a8e81d93b70da53f58), [`3825320`](https://github.com/enboxorg/enbox/commit/38253204113d8d6110a4f97c8f0bfa2b79f16850), [`23ae738`](https://github.com/enboxorg/enbox/commit/23ae7389a4c14aedf360c5b3b3bbdd8c274ef53a), [`b38dd5e`](https://github.com/enboxorg/enbox/commit/b38dd5ec24129a37e8e2bb17b3173144ac9bb863), [`ed62ddc`](https://github.com/enboxorg/enbox/commit/ed62ddc55aeb364000ef5eda2c0ae9fb16da73cc), [`60f194e`](https://github.com/enboxorg/enbox/commit/60f194ea16cd8938635ee15e648b2c315ae366a7), [`96bc5f5`](https://github.com/enboxorg/enbox/commit/96bc5f5c2d80f0cb543042e3f41f5c2d4156c3d3), [`f0a65e9`](https://github.com/enboxorg/enbox/commit/f0a65e917fe4b694ecb555f7e639607c5f5c41e6), [`c921621`](https://github.com/enboxorg/enbox/commit/c92162135f165c1e06423d72180994b27434bc4c), [`25a0d8c`](https://github.com/enboxorg/enbox/commit/25a0d8ca35157762aad360459bb81800e6e2d688), [`cd08e9a`](https://github.com/enboxorg/enbox/commit/cd08e9a2dfbf060244744d88bfdf5b4b6c6b3852), [`d3e267e`](https://github.com/enboxorg/enbox/commit/d3e267e3ca259432e477715cba1b9c50db5fdb97), [`425cc9d`](https://github.com/enboxorg/enbox/commit/425cc9d6835f0cc75e90050ac23ceac65ebc3f46), [`57c66a3`](https://github.com/enboxorg/enbox/commit/57c66a34079625793c8b26028f29d1eb63b969ef)]:
  - @enbox/agent@0.8.9
  - @enbox/dids@0.1.3
  - @enbox/dwn-sdk-js@0.4.7
  - @enbox/common@0.1.2
  - @enbox/crypto@0.1.3
  - @enbox/dwn-clients@0.4.12

## 0.6.54

### Patch Changes

- Updated dependencies [[`f06e984`](https://github.com/enboxorg/enbox/commit/f06e984f0a512fa1e53729e31e186328595af1a1), [`d8726ea`](https://github.com/enboxorg/enbox/commit/d8726eae2002fc45e479d850b1fefd1af70bbb80)]:
  - @enbox/dwn-sdk-js@0.4.6
  - @enbox/agent@0.8.8
  - @enbox/dwn-clients@0.4.11

## 0.6.53

### Patch Changes

- [#1077](https://github.com/enboxorg/enbox/pull/1077) [`4863c1a`](https://github.com/enboxorg/enbox/commit/4863c1a17f132d7ffd8a8c2ac46472f8585d7d37) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: implement DWN encryption v1 records, protocol keys, and delegate key delivery

- Updated dependencies [[`2333413`](https://github.com/enboxorg/enbox/commit/23334132ac1b6441e249e4482535df6a049f87d4), [`b96eb50`](https://github.com/enboxorg/enbox/commit/b96eb508d7a9ebd6ec7a7a15fec62e7e26d12a18), [`03740b9`](https://github.com/enboxorg/enbox/commit/03740b975d39f74337d1f292ba9115dd799ad6e7), [`4863c1a`](https://github.com/enboxorg/enbox/commit/4863c1a17f132d7ffd8a8c2ac46472f8585d7d37), [`bae4e73`](https://github.com/enboxorg/enbox/commit/bae4e730197e389f1458aac70f3a8e664432b7c9), [`e27f4f6`](https://github.com/enboxorg/enbox/commit/e27f4f647189535ffe32a9f6a16c5859afadb3fc)]:
  - @enbox/agent@0.8.7
  - @enbox/dwn-sdk-js@0.4.5
  - @enbox/crypto@0.1.2
  - @enbox/dwn-clients@0.4.10
  - @enbox/dids@0.1.2

## 0.6.52

### Patch Changes

- Updated dependencies [[`41233ae`](https://github.com/enboxorg/enbox/commit/41233ae542882a1245734d0bdf9435dfab919793)]:
  - @enbox/agent@0.8.6

## 0.6.51

### Patch Changes

- [#1072](https://github.com/enboxorg/enbox/pull/1072) [`25fd7d4`](https://github.com/enboxorg/enbox/commit/25fd7d433055809f4d96543807f0669ab036383f) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add bounded, display-only connect session metadata to permission grants and default connect-created grants to a hard 24-hour expiration.

- Updated dependencies [[`25fd7d4`](https://github.com/enboxorg/enbox/commit/25fd7d433055809f4d96543807f0669ab036383f)]:
  - @enbox/dwn-sdk-js@0.4.4
  - @enbox/agent@0.8.5
  - @enbox/dwn-clients@0.4.9

## 0.6.50

### Patch Changes

- [#1070](https://github.com/enboxorg/enbox/pull/1070) [`6bd4199`](https://github.com/enboxorg/enbox/commit/6bd419937c06ff1edf27c148896157e7310631d1) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Use `Records.Read` as the canonical read-like records permission for read, query, subscribe, and count operations. Connect requests now emit only read/write/delete record permissions, reject obsolete record query/subscribe/count grant scopes, and keep protocol configuration wallet-owned instead of delegating `Protocols.Configure` to apps. Delegate `TypedEnbox` auto-configuration imports the wallet's signed protocol configuration locally instead of requiring a delegated configure grant.

- Updated dependencies [[`6bd4199`](https://github.com/enboxorg/enbox/commit/6bd419937c06ff1edf27c148896157e7310631d1)]:
  - @enbox/dwn-sdk-js@0.4.3
  - @enbox/agent@0.8.4
  - @enbox/dwn-clients@0.4.8

## 0.6.49

### Patch Changes

- Updated dependencies [[`7ee6ff9`](https://github.com/enboxorg/enbox/commit/7ee6ff98bd01a673aab23f46d69db1b90f8ccd91)]:
  - @enbox/agent@0.8.3

## 0.6.48

### Patch Changes

- [#1053](https://github.com/enboxorg/enbox/pull/1053) [`5a2498f`](https://github.com/enboxorg/enbox/commit/5a2498f49582db6a51e50fd0c78bb3d622460d84) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: surface recovered identity sync registration failures

- Updated dependencies [[`05f5621`](https://github.com/enboxorg/enbox/commit/05f56216adcbdba09ae039238055a4591674ef88), [`4d96b19`](https://github.com/enboxorg/enbox/commit/4d96b19e36be398dde948e783b9240d93ec57aa2)]:
  - @enbox/dwn-sdk-js@0.4.2
  - @enbox/agent@0.8.2
  - @enbox/dwn-clients@0.4.7

## 0.6.47

### Patch Changes

- [#1051](https://github.com/enboxorg/enbox/pull/1051) [`7baefc6`](https://github.com/enboxorg/enbox/commit/7baefc69fcae948ce93b9fa4ee69aea050ac2f2b) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: preserve and repair agent DID recovery sync scope

## 0.6.46

### Patch Changes

- [#1043](https://github.com/enboxorg/enbox/pull/1043) [`44941d3`](https://github.com/enboxorg/enbox/commit/44941d381f784aa6c22430c0ab6ee57c0ac22670) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Require nested protocol Query, Count, and Subscribe filters to pin the direct parent contextId, make permission revocation filtering opt-in with scalar per-grant checks, and route delegated sync scope derivation through the permissions API.

- [#1035](https://github.com/enboxorg/enbox/pull/1035) [`25821ed`](https://github.com/enboxorg/enbox/commit/25821eda3a551cc9b2f6605e2716a9705ebf3f63) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Remove legacy sync index, wire, and sparse-tree surfaces now that replication uses durable message feeds and scoped fingerprints.

- Updated dependencies [[`12413b1`](https://github.com/enboxorg/enbox/commit/12413b121b5387a1eb03faee4651b3770e1b2f6e), [`db83e50`](https://github.com/enboxorg/enbox/commit/db83e508fbc8e1628ef736c46a590aad6dec432a), [`777bd26`](https://github.com/enboxorg/enbox/commit/777bd26c428c6f1562fed743831f085b683541d5), [`69c6367`](https://github.com/enboxorg/enbox/commit/69c6367a2c597ba858eed0eb28de099ab491199e), [`15817c9`](https://github.com/enboxorg/enbox/commit/15817c96e407175f4c8fb4a56a784bc56aa9959a), [`09f7002`](https://github.com/enboxorg/enbox/commit/09f700217297b8101f4689f5e8a84c8a910f2def), [`0e4f67c`](https://github.com/enboxorg/enbox/commit/0e4f67c0c76c5d56603a5d5115ee7253d90fa0c9), [`970aa97`](https://github.com/enboxorg/enbox/commit/970aa972013c61d9acc6a077f2f5ec2ae72ebf54), [`18bf512`](https://github.com/enboxorg/enbox/commit/18bf51241aaad1628255a2c56e28ed5f7450a069), [`228d8dc`](https://github.com/enboxorg/enbox/commit/228d8dcd2d211f7953b86e7e7c4358d9fdb27827), [`211049b`](https://github.com/enboxorg/enbox/commit/211049bd7727c80b701e8d6be243a5c464b8bc81), [`79a860d`](https://github.com/enboxorg/enbox/commit/79a860d2a007c4eb9092d46221bda61fbb0e8348), [`5c1e8dc`](https://github.com/enboxorg/enbox/commit/5c1e8dc6bdfee56dce59d9aa963e74c7b4e7ce77), [`44941d3`](https://github.com/enboxorg/enbox/commit/44941d381f784aa6c22430c0ab6ee57c0ac22670), [`4ed695f`](https://github.com/enboxorg/enbox/commit/4ed695f18e4f9b2a4a2a68ca47fb39e4933e35b2), [`e781263`](https://github.com/enboxorg/enbox/commit/e78126309fc09e20be025ac2bf793632234a58f3), [`05c3203`](https://github.com/enboxorg/enbox/commit/05c3203e5e1cec054754200388e8470785d356a7), [`6a8907d`](https://github.com/enboxorg/enbox/commit/6a8907de94386b714a96ac9409af26dec974cb87), [`8928c5d`](https://github.com/enboxorg/enbox/commit/8928c5dfb6b5d8e44db016222bdb9acb8941f099), [`25821ed`](https://github.com/enboxorg/enbox/commit/25821eda3a551cc9b2f6605e2716a9705ebf3f63), [`543b834`](https://github.com/enboxorg/enbox/commit/543b8340b8ef8914d52bc79fe8dbe0231e44d801), [`9b51592`](https://github.com/enboxorg/enbox/commit/9b51592a00c9e5cec0d8f01bb7b41168ffee3549), [`49e2a4b`](https://github.com/enboxorg/enbox/commit/49e2a4be2db6692219519674e2b2f2b2db5c9c23), [`028dd78`](https://github.com/enboxorg/enbox/commit/028dd78442a2217044595fdd7253982af92a1e57), [`97fffdf`](https://github.com/enboxorg/enbox/commit/97fffdfa827995c75497fe22a2a7631fb7c0a22d), [`a2bfa0d`](https://github.com/enboxorg/enbox/commit/a2bfa0dafff6a60d3b0343fcade2c6e4d7d871cf), [`f90c4b8`](https://github.com/enboxorg/enbox/commit/f90c4b8a77007337b9ec7711c14885759efab383), [`4129d17`](https://github.com/enboxorg/enbox/commit/4129d1712503ad67010630f729ef37d4ea8fc27b)]:
  - @enbox/agent@0.8.1
  - @enbox/dwn-sdk-js@0.4.1
  - @enbox/dwn-clients@0.4.6

## 0.6.45

### Patch Changes

- [#1003](https://github.com/enboxorg/enbox/pull/1003) [`817e816`](https://github.com/enboxorg/enbox/commit/817e8162ed0393402d05ad903a3fd976f84fa8fc) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Stop registering local and recovered identities for full-DWN sync unless an explicit identity sync protocol scope is provided.

## 0.6.44

### Patch Changes

- Updated dependencies [[`fee3aa0`](https://github.com/enboxorg/enbox/commit/fee3aa0d7862380707fbd3fbe6c8bd85090543b5), [`7c0f246`](https://github.com/enboxorg/enbox/commit/7c0f2462dc390683943d0266be5696ef1da1dbbd), [`3639aa0`](https://github.com/enboxorg/enbox/commit/3639aa0b0de11d4bcfdd5afbe4ab7f3baeb5c93a), [`8a5b999`](https://github.com/enboxorg/enbox/commit/8a5b999b75a49867b9460fa9eec83667a9953361)]:
  - @enbox/agent@0.8.0
  - @enbox/dwn-sdk-js@0.4.0
  - @enbox/dwn-clients@0.4.5

## 0.6.43

### Patch Changes

- Updated dependencies [[`5908941`](https://github.com/enboxorg/enbox/commit/590894124552537f9088638b7a3527d4f7f3fda9)]:
  - @enbox/dwn-sdk-js@0.3.9
  - @enbox/agent@0.7.10
  - @enbox/dwn-clients@0.4.4

## 0.6.42

### Patch Changes

- Updated dependencies [[`4837d72`](https://github.com/enboxorg/enbox/commit/4837d725a96739c2c5fae892018087b238577e8a)]:
  - @enbox/agent@0.7.9

## 0.6.41

### Patch Changes

- Updated dependencies [[`6aaab40`](https://github.com/enboxorg/enbox/commit/6aaab40bffd77b09d05275f2d786b8091c336188), [`edd4b0f`](https://github.com/enboxorg/enbox/commit/edd4b0f27685de001bcff3cb9ca75410708043b0), [`22dffaa`](https://github.com/enboxorg/enbox/commit/22dffaa13cceb18935a20508fb131f5bb83993dd), [`e0badc8`](https://github.com/enboxorg/enbox/commit/e0badc848e26b23e45fbdf79b53cb49bbf0afcc2), [`1a9ba9d`](https://github.com/enboxorg/enbox/commit/1a9ba9db3aa09e7dd73e22e6f555c63eba978fb1), [`923b14f`](https://github.com/enboxorg/enbox/commit/923b14ffc986a7c98ee11a73d979d5d869579881), [`151ab89`](https://github.com/enboxorg/enbox/commit/151ab894a7a2f18a7805a6b984b137dcef009e19), [`650f630`](https://github.com/enboxorg/enbox/commit/650f6306d42b6aaece08a811c437a59f4eb896b3), [`c801dc7`](https://github.com/enboxorg/enbox/commit/c801dc7045a109f210a1a6d7306f3e215bca9db7), [`eea8c4a`](https://github.com/enboxorg/enbox/commit/eea8c4a10d41fd034773c2d543d1c400cc6d2926), [`2910f50`](https://github.com/enboxorg/enbox/commit/2910f503f62b6a0d1fda09666defad44475fd97c), [`67947ca`](https://github.com/enboxorg/enbox/commit/67947ca12d3e5e1343f3ade8dd8c6e261ad41ac3), [`d89d29e`](https://github.com/enboxorg/enbox/commit/d89d29ec27de665afe6a12619d3aa3ae73be48d3), [`5bcc5ac`](https://github.com/enboxorg/enbox/commit/5bcc5ac00a2c478c09737e725d6df50d4d017c2f), [`92011b6`](https://github.com/enboxorg/enbox/commit/92011b6938b0e59eabf3b7ee3849f6e5f339c7a3), [`e7946e7`](https://github.com/enboxorg/enbox/commit/e7946e7e7e517be5c1c1b9c643f6e01305252ef9), [`37cac82`](https://github.com/enboxorg/enbox/commit/37cac82c0f3476f1e76eeae22665b1656a4c687e), [`31111b6`](https://github.com/enboxorg/enbox/commit/31111b651716e2a56f68fba93a43891e38c82161), [`6222ba9`](https://github.com/enboxorg/enbox/commit/6222ba9c90552e891cd4797196835544bd437a38), [`485bc75`](https://github.com/enboxorg/enbox/commit/485bc757375824265de3c294a00db9ab826620c8)]:
  - @enbox/agent@0.7.8
  - @enbox/dwn-sdk-js@0.3.8
  - @enbox/dwn-clients@0.4.3

## 0.6.40

### Patch Changes

- [#952](https://github.com/enboxorg/enbox/pull/952) [`540babf`](https://github.com/enboxorg/enbox/commit/540babff775a2943ec9688027b95c1825c29c72b) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add a dedicated recovery-phrase restore path that preserves existing vault data when the phrase matches, rejects mismatched local vaults without replacing them, and exposes a wallet-friendly `restoreFromPhrase()` API. Remove the deprecated phrase import and local-connect aliases so vault recovery has one public API, while preserving delegate sync-scope repair inside the restore flow.

- Updated dependencies [[`540babf`](https://github.com/enboxorg/enbox/commit/540babff775a2943ec9688027b95c1825c29c72b)]:
  - @enbox/agent@0.7.7

## 0.6.39

### Patch Changes

- Updated dependencies [[`3dafab2`](https://github.com/enboxorg/enbox/commit/3dafab2cf0c7ba2880c6446143df3e30929dac02)]:
  - @enbox/dwn-sdk-js@0.3.7
  - @enbox/agent@0.7.6
  - @enbox/dwn-clients@0.4.2

## 0.6.38

### Patch Changes

- Updated dependencies [[`c1fefdb`](https://github.com/enboxorg/enbox/commit/c1fefdb1f8caec7a421ea4c2465d4d2c96a33f76)]:
  - @enbox/agent@0.7.5

## 0.6.37

### Patch Changes

- [#945](https://github.com/enboxorg/enbox/pull/945) [`9a713ce`](https://github.com/enboxorg/enbox/commit/9a713ce549e1dfe07121baa6a2837abb9b0b71a7) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Fix three sync issues that caused cascading errors during identity creation and seed phrase recovery:

  - **Push retry for protocol dependencies**: Protocol dependency 400 errors (`ComposedProtocolNotInstalled`, `ProtocolNotFound`) are now classified as transient and retried instead of permanently dead-lettered. This makes out-of-order protocol pushes self-healing.
  - **Push stream buffering**: `pushMessages()` now buffers data streams before sending, preventing `ReadableStream is disturbed` errors when the underlying HTTP fetch retries.
  - **Recovery KeyDeliveryProtocol**: `recoverIdentitiesFromRemote()` installs the KeyDeliveryProtocol for the agent DID before the first sync pull, so encrypted JwkProtocol records (private keys) can be committed by the closure resolver.

- Updated dependencies [[`9a713ce`](https://github.com/enboxorg/enbox/commit/9a713ce549e1dfe07121baa6a2837abb9b0b71a7)]:
  - @enbox/agent@0.7.4

## 0.6.36

### Patch Changes

- Updated dependencies [[`e58dd0a`](https://github.com/enboxorg/enbox/commit/e58dd0a517fe1fbb6c8e7c862904493b02353293)]:
  - @enbox/agent@0.7.3

## 0.6.35

### Patch Changes

- [#939](https://github.com/enboxorg/enbox/pull/939) [`749c657`](https://github.com/enboxorg/enbox/commit/749c657136988b07084d79ae3506e7c4c72c65aa) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Seed phrase recovery now happens automatically inside `vaultConnect()` and `importFromPhrase()`. When a recovery phrase is provided and no identities exist locally, the SDK pulls identity metadata, keys, and profile data from the remote DWN in a two-phase sequence. Wallets no longer need to manually orchestrate stop/pull/register/pull/push/restart after connecting with a recovery phrase.

## 0.6.34

### Patch Changes

- [#937](https://github.com/enboxorg/enbox/pull/937) [`0ece8cc`](https://github.com/enboxorg/enbox/commit/0ece8cc4254bedc9fc6762b05ed0b49b43b8ca27) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Register agent DID for sync in vault connect and import-from-phrase flows to enable seed phrase recovery. Rename `localConnect` to `vaultConnect` and `LocalConnectOptions` to `VaultConnectOptions` (old names preserved as deprecated aliases). Export `IdentityProtocolDefinition` and `JwkProtocolDefinition` from `@enbox/agent`.

- Updated dependencies [[`0ece8cc`](https://github.com/enboxorg/enbox/commit/0ece8cc4254bedc9fc6762b05ed0b49b43b8ca27)]:
  - @enbox/agent@0.7.2

## 0.6.33

### Patch Changes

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

- Updated dependencies [[`400c70a`](https://github.com/enboxorg/enbox/commit/400c70ac2e7ed82a0adad86f3688e682f488bd62), [`03899ca`](https://github.com/enboxorg/enbox/commit/03899ca7d20ad48b874f7e6253381f19cd7c3480), [`3dcfbcb`](https://github.com/enboxorg/enbox/commit/3dcfbcbf836d4cf85d5c7c23801ee13d1b7ba978)]:
  - @enbox/dids@0.1.1
  - @enbox/agent@0.7.1
  - @enbox/common@0.1.1
  - @enbox/dwn-clients@0.4.1
  - @enbox/dwn-sdk-js@0.3.6
  - @enbox/crypto@0.1.1

## 0.6.32

### Patch Changes

- Updated dependencies [[`cd3c75e`](https://github.com/enboxorg/enbox/commit/cd3c75eec76fb39ede10def54c74cb7923c57999)]:
  - @enbox/agent@0.7.0
  - @enbox/dwn-clients@0.4.0

## 0.6.31

### Patch Changes

- Updated dependencies [[`55f20c8`](https://github.com/enboxorg/enbox/commit/55f20c83218b97f5091aad8d450bfc32e8958c77)]:
  - @enbox/agent@0.6.8

## 0.6.30

### Patch Changes

- Updated dependencies [[`75c7d00`](https://github.com/enboxorg/enbox/commit/75c7d00bb37aac5e1b1286cfebfec2c8772678f0)]:
  - @enbox/dwn-sdk-js@0.3.5
  - @enbox/agent@0.6.7
  - @enbox/dwn-clients@0.3.3

## 0.6.29

### Patch Changes

- [#871](https://github.com/enboxorg/enbox/pull/871) [`b35f5cb`](https://github.com/enboxorg/enbox/commit/b35f5cb8eb726dd26bcb83b2082d3190a83a36f7) Thanks [@LiranCohen](https://github.com/LiranCohen)! - perf: eliminate startup and reload bottlenecks

  - Cache vault `getDid()` result (avoids JWE decrypt + BearerDid.import on every call)
  - Eliminate duplicate X25519 context key derivation in `postWriteKeyDelivery()`
  - Parallelize grant processing, vault encryptions, storage writes, and post-write operations
  - Cache sync targets with 30s TTL (avoids DID resolution on every sync tick)
  - Cache `encryptionRequired` / `hasEncryptedTypes` at construction time
  - Replace protocol init TtlCache with permanent Set
  - Skip unnecessary `lock()` in `unlock()` when already locked

- [#904](https://github.com/enboxorg/enbox/pull/904) [`149e0b7`](https://github.com/enboxorg/enbox/commit/149e0b79ded21a7f558ecd8e2c5e6268b4d6ba2e) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix(auth): close gaps in wildcard delegate grant handling (#897)

  - Clear stale sync registration in `importFromPhrase`/`importFromPortable`
    when a delegate has zero active grants (matches behavior in `restoreSession`
    and `importDelegateAndSetupSync`).
  - Extract `toSyncIdentityProtocols()` helper in `connect/lifecycle.ts` and use
    it across all sync-registration call sites in `connect/lifecycle.ts`,
    `connect/restore.ts`, `connect/import.ts`, and `auth-manager.ts`, eliminating
    duplicated `'all' | string[] → 'all' | [string, ...string[]]` narrowing
    casts.
  - Update stale docstring on `AuthManager._deriveProtocolsFromGrants` to
    reflect the current `'all' | string[]` return type.
  - Add test coverage for: mixed wildcard+scoped grants, expired wildcard
    grant, revoked wildcard grant, `Messages.Subscribe`/`Messages.Sync`
    unscoped grant rejection, `importFromPhrase`/`importFromPortable` wildcard
    and zero-grant flows, and `toSyncIdentityProtocols` narrowing.

- Updated dependencies [[`1240bb1`](https://github.com/enboxorg/enbox/commit/1240bb167ffedc051f5a1e4beb08463080d18ae0), [`b35f5cb`](https://github.com/enboxorg/enbox/commit/b35f5cb8eb726dd26bcb83b2082d3190a83a36f7)]:
  - @enbox/agent@0.6.6

## 0.6.28

### Patch Changes

- Updated dependencies [[`578362d`](https://github.com/enboxorg/enbox/commit/578362d85a18ab1a3ea806d305edfc74196a1f0d)]:
  - @enbox/dwn-sdk-js@0.3.4
  - @enbox/agent@0.6.5
  - @enbox/dwn-clients@0.3.2

## 0.6.27

### Patch Changes

- [#867](https://github.com/enboxorg/enbox/pull/867) [`b9c667f`](https://github.com/enboxorg/enbox/commit/b9c667f6dc7994b257fefd19ed6db35a19477d98) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: exclude permissions protocol from delegate sync targets

  processConnectedGrants was including the DWN permissions protocol
  in connectedProtocols because submitConnectResponse creates a
  revocation grant scoped to PermissionsProtocol.uri. This caused the
  sync engine to register the permissions protocol as a sync target,
  which then failed with "No permissions found for MessagesSync".

  Permission records are already included in each protocol's sync stream
  via PermissionsProtocol.constructAdditionalMessageFilter() in the DWN
  SDK — no separate sync target is needed.

## 0.6.26

### Patch Changes

- [#865](https://github.com/enboxorg/enbox/pull/865) [`7452b53`](https://github.com/enboxorg/enbox/commit/7452b53b7e574a220f5bc98bbc80c8a033bfd5db) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: restore path updates stale sync registration, handle QR connect denial

  - Session restore now derives the protocol list from stored grants and
    updates the sync registration before starting sync. This fixes stale
    `protocols: []` (global sync) registrations from prior sessions that
    caused the sync engine to attempt the permissions protocol and fail.
  - WalletConnect.initClient recognizes `DENIED` token from the relay
    callback, returning undefined immediately instead of prompting for PIN.
  - Updated denial error message to "Connection was denied by the wallet."

## 0.6.25

### Patch Changes

- [#863](https://github.com/enboxorg/enbox/pull/863) [`e582ab0`](https://github.com/enboxorg/enbox/commit/e582ab05e6f242ee99e00dc0e94853ee2dcc5e51) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: scope delegate sync to granted protocols instead of global sync

  The sync engine was attempting to sync all protocols (including the DWN
  permissions protocol) for delegate sessions. This happened because:

  1. `switchIdentity` / session restore registered delegates with
     `protocols: []` (global sync) instead of deriving the protocol list
     from stored grants.
  2. `importDelegateAndSetupSync` correctly passed `connectedProtocols`,
     but if the identity was already registered from a prior session with
     `protocols: []`, the stale registration persisted.

  Now:

  - `switchIdentity` derives the protocol list from stored grants by
    querying the delegate's DWN for grant records and extracting
    `scope.protocol` (excluding the permissions protocol itself).
  - `importDelegateAndSetupSync` falls back to `updateIdentityOptions`
    when the identity is already registered, ensuring the protocol
    list is always current.

## 0.6.24

### Patch Changes

- Updated dependencies [[`2b89675`](https://github.com/enboxorg/enbox/commit/2b896756caf48c627ad7a48ca960dd8730fb8c1e)]:
  - @enbox/dwn-sdk-js@0.3.3
  - @enbox/agent@0.6.4
  - @enbox/dwn-clients@0.3.1

## 0.6.23

### Patch Changes

- Updated dependencies [[`57b1b52`](https://github.com/enboxorg/enbox/commit/57b1b52dcf80f2a4e995d649bb64c9e0b9eac9d8)]:
  - @enbox/agent@0.6.3

## 0.6.22

### Patch Changes

- [#850](https://github.com/enboxorg/enbox/pull/850) [`140bd84`](https://github.com/enboxorg/enbox/commit/140bd8474d0a333fe0b5428e1835d8176d269293) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: encrypt delegate decryption keys at rest using the vault CEK

  Delegate decryption keys (DelegateDecryptionKey[] and DelegateContextKey[])
  were previously stored as plaintext JSON in localStorage, making them
  accessible to any XSS attack on the dapp origin. These keys contain
  HD-derived X25519 private key material capable of decrypting all
  protocol-encrypted records within the granted scope.

  Keys are now encrypted as compact JWE (AES-256-GCM with the vault's
  content encryption key) before persisting to storage. On session restore,
  they are decrypted after the vault is unlocked. Backward-compatible with
  sessions that stored keys as plaintext JSON (detected via JWE format check).

  Added IdentityVault.encryptData/decryptData interface methods and
  HdIdentityVault implementation.

- [#853](https://github.com/enboxorg/enbox/pull/853) [`928f72f`](https://github.com/enboxorg/enbox/commit/928f72fb81beb7a979908e323ebe6510358b31b6) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: install key-delivery protocol on delegate's local DWN during connect

  The sync engine's closure validator requires the key-delivery protocol to be
  installed locally for any encrypted protocol. Without it, sync links for
  encrypted records transition to `repairing` state with
  ClosureEncryptionDependencyMissing warnings. The key-delivery protocol is now
  installed on the delegate's local DWN during importDelegateAndSetupSync.

  Also exports KeyDeliveryProtocolDefinition from @enbox/agent.

- Updated dependencies [[`140bd84`](https://github.com/enboxorg/enbox/commit/140bd8474d0a333fe0b5428e1835d8176d269293), [`928f72f`](https://github.com/enboxorg/enbox/commit/928f72fb81beb7a979908e323ebe6510358b31b6)]:
  - @enbox/agent@0.6.2

## 0.6.21

### Patch Changes

- Updated dependencies [[`d3ae193`](https://github.com/enboxorg/enbox/commit/d3ae193f546443e0a3ceb059cd721aaae2844ae3)]:
  - @enbox/agent@0.6.1

## 0.6.20

### Patch Changes

- Updated dependencies [[`963d366`](https://github.com/enboxorg/enbox/commit/963d366de71e9e6c077e0ed1ad11904e8a587c92), [`f7b4c79`](https://github.com/enboxorg/enbox/commit/f7b4c79f5a11a4d3de7836bb1ee56e47c90faf3b), [`28fd8ed`](https://github.com/enboxorg/enbox/commit/28fd8ed952df6ea032f246180370169758a1b0f8)]:
  - @enbox/agent@0.6.0
  - @enbox/dwn-clients@0.3.0

## 0.6.19

### Patch Changes

- Updated dependencies [[`1c567c0`](https://github.com/enboxorg/enbox/commit/1c567c008e60738e7fbbba5f511cf201c96f183e)]:
  - @enbox/agent@0.5.16

## 0.6.18

### Patch Changes

- [#804](https://github.com/enboxorg/enbox/pull/804) [`98eb9be`](https://github.com/enboxorg/enbox/commit/98eb9be0c616da886db5d43e3186874e050d44c2) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: add delete to default connect permissions and quiet singleton push warnings

  Adds `'delete'` to `DEFAULT_PERMISSIONS` in `@enbox/auth` so apps using
  bare protocol definitions in `auth.connect()` get `Records.Delete` grants
  by default. Downgrades `RecordLimitExceeded` sync push warnings to debug
  level in `@enbox/agent` — these are expected in multi-device singleton
  convergence scenarios.

- Updated dependencies [[`98eb9be`](https://github.com/enboxorg/enbox/commit/98eb9be0c616da886db5d43e3186874e050d44c2)]:
  - @enbox/agent@0.5.15

## 0.6.17

### Patch Changes

- Updated dependencies [[`6b77eee`](https://github.com/enboxorg/enbox/commit/6b77eeed4d0ae4b99b14631b41eb7ebaf0dd9587)]:
  - @enbox/agent@0.5.14

## 0.6.16

### Patch Changes

- Updated dependencies [[`f268675`](https://github.com/enboxorg/enbox/commit/f268675af32dc383795c94841d163e25f881186e)]:
  - @enbox/dwn-sdk-js@0.3.2
  - @enbox/agent@0.5.13
  - @enbox/dwn-clients@0.2.6

## 0.6.15

### Patch Changes

- Updated dependencies [[`43d805e`](https://github.com/enboxorg/enbox/commit/43d805e51b63c358f1c9c1a51623d0c5f44446fe)]:
  - @enbox/agent@0.5.12

## 0.6.14

### Patch Changes

- Updated dependencies [[`5818860`](https://github.com/enboxorg/enbox/commit/5818860e2bca5201ff368d4748393efb1544d7a2)]:
  - @enbox/dwn-sdk-js@0.3.1
  - @enbox/dwn-clients@0.2.5
  - @enbox/agent@0.5.11

## 0.6.13

### Patch Changes

- Updated dependencies [[`3199425`](https://github.com/enboxorg/enbox/commit/319942541442670d8f1fd203adc522781d3cee72)]:
  - @enbox/agent@0.5.10

## 0.6.12

### Patch Changes

- Updated dependencies [[`802a7a9`](https://github.com/enboxorg/enbox/commit/802a7a9a1e402d4800d1c2c8176b7e5bdce36b95)]:
  - @enbox/dwn-sdk-js@0.3.0
  - @enbox/agent@0.5.9
  - @enbox/dwn-clients@0.2.4

## 0.6.11

### Patch Changes

- Updated dependencies [[`3ce537a`](https://github.com/enboxorg/enbox/commit/3ce537a4f5e5137b6cedf65af50c33ddbdf6a6a2)]:
  - @enbox/agent@0.5.8

## 0.6.10

### Patch Changes

- [#755](https://github.com/enboxorg/enbox/pull/755) [`e269cbf`](https://github.com/enboxorg/enbox/commit/e269cbf58cf7c29fc0e1e7865ecfa7f42ea54122) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix(auth): await startSyncIfEnabled so sync is fully initialized before connect returns

  fix(agent): replace broken tryGetCidSync with async Message.getCid in local push handler

  Two fixes for live and poll sync:

  1. startSyncIfEnabled was fire-and-forget at all 6 call sites, causing a
     race where sync started before grants were persisted. Now awaited.

  2. tryGetCidSync attempted to compute a SHA-256 CID synchronously via a
     fire-and-forget microtask — the CID was always undefined, causing every
     local write event to be silently dropped. Replaced with an async handler
     that awaits Message.getCid() directly.

- Updated dependencies [[`e269cbf`](https://github.com/enboxorg/enbox/commit/e269cbf58cf7c29fc0e1e7865ecfa7f42ea54122)]:
  - @enbox/agent@0.5.7

## 0.6.9

### Patch Changes

- [#754](https://github.com/enboxorg/enbox/pull/754) [`c8360c3`](https://github.com/enboxorg/enbox/commit/c8360c3856eebec89d717003fe3e0e21a9f182fe) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix: eliminate silent error swallowing anti-patterns across agent and auth

  Comprehensive audit of all try/catch blocks that silently swallow errors.
  Five fixes:

  1. **Security**: Password provider errors now log the error before falling
     through to the insecure default, so developers can distinguish "provider
     threw" from "no provider configured".

  2. **Correctness**: Remote protocol definition fetch now only treats
     "not found" responses as missing protocols. Transient errors (network,
     auth) are rethrown so the caller does not silently skip encryption.

  3. **Data integrity**: Identity deletion now propagates DID/key deletion
     errors instead of deleting the identity record anyway, which would
     leave orphaned cryptographic key material.

  4. **Debuggability**: Corrupt sync identity options in LevelDB now log a
     warning before falling back to global sync.

  5. **Correctness**: `registerIdentity` during session restore now only
     catches "already registered" errors; other errors (LevelDB failures)
     are rethrown.

- Updated dependencies [[`682fb85`](https://github.com/enboxorg/enbox/commit/682fb858343319e3a4da54b08017382596896d6a), [`c8360c3`](https://github.com/enboxorg/enbox/commit/c8360c3856eebec89d717003fe3e0e21a9f182fe)]:
  - @enbox/agent@0.5.6

## 0.6.8

### Patch Changes

- [#748](https://github.com/enboxorg/enbox/pull/748) [`3910ebb`](https://github.com/enboxorg/enbox/commit/3910ebb5b25d29161359d7ffa426ac85534f16a6) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix(auth): store delegate grants in both delegate and connected DID partitions

  fix(agent): propagate permission grant errors instead of swallowing them

  Permission grants are now stored in both the delegateDid's and connectedDid's
  local DWN partitions during the connect flow. Previously grants were only
  stored in the delegateDid partition, but the DWN needs them in the connectedDid
  partition to authorize delegate operations (MessagesRead, MessagesSync) against
  that tenant. This caused sync push to silently skip all messages.

  Grant lookup failures in the sync engine now throw instead of being silently
  swallowed. When a delegateDid is present, the grant is mandatory — returning
  undefined caused downstream operations to proceed without authorization and
  fail silently.

- Updated dependencies [[`3910ebb`](https://github.com/enboxorg/enbox/commit/3910ebb5b25d29161359d7ffa426ac85534f16a6)]:
  - @enbox/agent@0.5.5

## 0.6.7

### Patch Changes

- Updated dependencies [[`d6b643d`](https://github.com/enboxorg/enbox/commit/d6b643ddab34bf8d82226c368727a3566ae84d48)]:
  - @enbox/agent@0.5.4

## 0.6.6

### Patch Changes

- Updated dependencies [[`0a17914`](https://github.com/enboxorg/enbox/commit/0a17914b84e030ccdfbc44f2d9edd8e4730b46e3)]:
  - @enbox/dwn-sdk-js@0.2.2
  - @enbox/agent@0.5.3
  - @enbox/dwn-clients@0.2.3

## 0.6.5

### Patch Changes

- Updated dependencies [[`8e262f1`](https://github.com/enboxorg/enbox/commit/8e262f18b109a0864adf2b48b155b498c7cac373)]:
  - @enbox/dwn-sdk-js@0.2.1
  - @enbox/agent@0.5.2
  - @enbox/dwn-clients@0.2.2

## 0.6.4

### Patch Changes

- [#738](https://github.com/enboxorg/enbox/pull/738) [`5f3e33e`](https://github.com/enboxorg/enbox/commit/5f3e33edf3dee9268716c8ac8c049da3abf010e4) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix(auth): allow sync: 'off' for delegated connect flows

  Remove the restriction that forced sync to be enabled for
  walletConnect() and handler-based connect(). The sync engine's
  SMT tree walk generates hundreds of HTTP requests during initial
  reconciliation, easily exceeding DWN server rate limits.

  Dapps can now opt out of sync with `sync: 'off'` and rely on
  local DWN operations only. The `startSyncIfEnabled()` helper
  already handles sync: 'off' as a no-op.

## 0.6.3

### Patch Changes

- [#736](https://github.com/enboxorg/enbox/pull/736) [`4c7c71e`](https://github.com/enboxorg/enbox/commit/4c7c71efa25a1eee115ef30424bc6c97189aa8f3) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix(auth): remove redundant sync pull from importDelegateAndSetupSync

  The manual `sync('pull')` call was immediately followed by
  `startSyncIfEnabled()` which runs its own immediate sync cycle.
  This doubled the startup burst and could trigger 429 rate limits
  on the remote DWN server.

## 0.6.2

### Patch Changes

- [#728](https://github.com/enboxorg/enbox/pull/728) [`ef5dc9b`](https://github.com/enboxorg/enbox/commit/ef5dc9b28527538205c0e08032017649ba20964d) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix(auth): add 'configure' to DEFAULT_PERMISSIONS

  Include `ProtocolsConfigure` in the default permission set requested
  during `connect()`. Without this, dapps using the standard `TypedEnbox`
  API fail with "No permissions found for ProtocolsConfigure" because
  `_autoConfigureOnce()` needs a configure grant to install the protocol
  on the delegate's local DWN.

## 0.6.1

### Patch Changes

- Updated dependencies [[`453a795`](https://github.com/enboxorg/enbox/commit/453a7952c8aa2b8f57289cd5c437a21be34abaa7), [`fc923cb`](https://github.com/enboxorg/enbox/commit/fc923cb6a1f6d8e56f616a69d3e61345898d2cf9)]:
  - @enbox/agent@0.5.1
  - @enbox/dwn-clients@0.2.1

## 0.6.0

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

### Patch Changes

- Updated dependencies [[`af0145e`](https://github.com/enboxorg/enbox/commit/af0145e5084ad32105584d9e5e6a131b188ca531)]:
  - @enbox/agent@0.5.0
  - @enbox/dwn-clients@0.2.0
  - @enbox/common@0.1.0
  - @enbox/crypto@0.1.0
  - @enbox/dwn-sdk-js@0.2.0
  - @enbox/dids@0.1.0

## 0.5.0

### Minor Changes

- [#714](https://github.com/enboxorg/enbox/pull/714) [`fd02228`](https://github.com/enboxorg/enbox/commit/fd02228b247aa5de903051155813ce49f210b62c) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Remove port probing and add remote DWN mode

  **@enbox/agent:**

  - Add remote DWN mode: when `localDwnEndpoint` is provided, skip creating an in-process DWN and route all operations through RPC to the local DWN server.
  - Add `processRawMessage()` for the sync engine to store pre-constructed messages via RPC.
  - Add `isRemoteMode` getter on `AgentDwnApi`.
  - Remove `localDwnPortCandidates` and `localDwnHostCandidates` exports (port probing removed).
  - Remove `dwn-record-upgrade` export (disabled, kept as reference).
  - `node` getter now throws in remote mode with a clear error message.

  **@enbox/auth:**

  - Add `discoverLocalDwn()` standalone function that runs before agent creation with zero vault/DWN dependencies.
  - `AuthManager.create()` now runs local DWN discovery before creating the agent, enabling remote mode when a local server is available.
  - Add `localDwnEndpoint` getter on `AuthManager`.
  - Remove `probeLocalDwn()` export (port probing removed).
  - Skip `applyLocalDwnDiscovery()` in connect/restore flows when already in remote mode.

### Patch Changes

- Updated dependencies [[`fd02228`](https://github.com/enboxorg/enbox/commit/fd02228b247aa5de903051155813ce49f210b62c)]:
  - @enbox/agent@0.4.0

## 0.4.0

### Minor Changes

- [#667](https://github.com/enboxorg/enbox/pull/667) [`2d2d4b1`](https://github.com/enboxorg/enbox/commit/2d2d4b1fd1400d1d8983ed17576a329da226b104) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add `lock()`, `switchIdentity()` sync registration, and `onPasswordRequired` callback

  - **`AuthManager.lock()`**: New top-level method that stops sync, clears the active session, locks the vault, and transitions to `'locked'` state. Session storage markers are preserved so `restoreSession()` can reconnect after unlock.
  - **`switchIdentity()` sync registration**: Now calls `sync.registerIdentity()` for the target identity before starting sync, ensuring imported or newly-switched identities are properly registered for DWN synchronization.
  - **`onPasswordRequired` callback**: New optional callback on `RestoreSessionOptions` that is invoked when the vault is locked and a password is needed. This enables interactive password prompts (PIN dialogs, CLI prompts) without pre-supplying a password.

## 0.3.1

### Patch Changes

- Updated dependencies [[`22d724e`](https://github.com/enboxorg/enbox/commit/22d724eb415b3eea71983ab6aecd5810efa8c6bc)]:
  - @enbox/agent@0.3.1

## 0.3.0

### Minor Changes

- [#594](https://github.com/enboxorg/enbox/pull/594) [`d20a8b9`](https://github.com/enboxorg/enbox/commit/d20a8b9299db09290303e679115a5eeb144c2469) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Support custom agent, vault, and local DWN strategy in AuthManager.create()

  - Add `agent`, `agentVault`, and `localDwnStrategy` options to `AuthManagerOptions`
  - When a pre-built `Web5UserAgent` is provided, it is used as-is (escape hatch for custom DWN stores)
  - Re-export `Web5UserAgent` and `HdIdentityVault` classes from `@enbox/agent` so consumers don't need a direct dependency
  - Re-export `LocalDwnStrategy` type
  - 5 new tests covering all custom agent creation paths, 169 total tests passing

- [#584](https://github.com/enboxorg/enbox/pull/584) [`b147be2`](https://github.com/enboxorg/enbox/commit/b147be2d2e5cb20d9265b86bf38cedc42b19b178) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add DWN registration support to all connection flows

  - Expand `RegistrationOptions` with provider-auth callbacks (`onProviderAuthRequired`, `registrationTokens`, `onRegistrationTokens`)
  - Add `ProviderAuthParams`, `ProviderAuthResult`, and `RegistrationTokenData` types
  - Create `registerWithDwnEndpoints()` flow supporting provider-auth-v0 (with token refresh) and PoW fallback
  - Wire registration into `connect()`, `walletConnect()`, `importFromPhrase()`, and `importFromPortable()` flows
  - Add `@enbox/dwn-clients` as a dependency for `DwnRegistrar`
  - Add `rpc.getServerInfo` mock to test helper
  - 17 new tests covering all registration paths, 99.68% line coverage

### Patch Changes

- [#582](https://github.com/enboxorg/enbox/pull/582) [`a48bdd4`](https://github.com/enboxorg/enbox/commit/a48bdd4b6f9261821ad9470ce849699bc045c80f) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add LevelDB-backed `LevelStorage` adapter as the default storage for Node/CLI environments, replacing the in-memory fallback that lost session data on process exit.

- [#628](https://github.com/enboxorg/enbox/pull/628) [`652f5bd`](https://github.com/enboxorg/enbox/commit/652f5bd8f5ac1017405099dee337821a8b731c4b) Thanks [@LiranCohen](https://github.com/LiranCohen)! - BREAKING: Rename Web5-prefixed symbols to Enbox-prefixed across agent and dwn-clients

  - `Web5Agent` → `EnboxAgent`, `Web5UserAgent` → `EnboxUserAgent`, `Web5PlatformAgent` → `EnboxPlatformAgent`
  - `Web5RpcClient` → `EnboxRpcClient`, `Web5Rpc` → `EnboxRpc`, `HttpWeb5RpcClient` → `HttpEnboxRpcClient`, `WebSocketWeb5RpcClient` → `WebSocketEnboxRpcClient`
  - `Web5ConnectAuthRequest` → `EnboxConnectAuthRequest`, `Web5ConnectAuthResponse` → `EnboxConnectAuthResponse`
  - Deprecated aliases preserved for all renamed symbols
  - File renamed: `web5-user-agent.ts` → `enbox-user-agent.ts`
  - All downstream packages updated: @enbox/api, @enbox/auth

- [#643](https://github.com/enboxorg/enbox/pull/643) [`5982088`](https://github.com/enboxorg/enbox/commit/5982088c868ec20cce1949afbe042805d412e60d) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Update remaining Web5 references in JSDoc, comments, and package metadata to Enbox

  - Replace ~60 stale "Web5" references in JSDoc/comments across agent, api, auth, browser, crypto, and dwn-server packages
  - Update package.json descriptions for @enbox/crypto and @enbox/browser
  - Fix typo in dwn-server http-api.ts ("am enbox" → "an enbox")
  - Update code examples in @enbox/auth to use `Enbox.connect()` instead of `new Web5()`

- Updated dependencies [[`652f5bd`](https://github.com/enboxorg/enbox/commit/652f5bd8f5ac1017405099dee337821a8b731c4b), [`ee033b4`](https://github.com/enboxorg/enbox/commit/ee033b41f7e9f1c3f9bbc1dc4e6448b911deafde), [`5982088`](https://github.com/enboxorg/enbox/commit/5982088c868ec20cce1949afbe042805d412e60d)]:
  - @enbox/agent@0.3.0
  - @enbox/dwn-clients@0.1.0
  - @enbox/common@0.0.7
  - @enbox/dids@0.0.9

## 0.2.0

### Minor Changes

- [#579](https://github.com/enboxorg/enbox/pull/579) [`68b0ea9`](https://github.com/enboxorg/enbox/commit/68b0ea9728f95d81fa6d7657df8bc78ba2f83814) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: introduce @enbox/auth — headless authentication & identity SDK

  New package providing composable, multi-identity-aware authentication that replaces `Web5.connect()`. Depends only on `@enbox/agent`, `@enbox/common`, and `@enbox/dids` with zero dependency on `@enbox/api`.

  Key capabilities:

  - `AuthManager` orchestrator with local connect, wallet connect, import, and session restore flows
  - `AuthSession` exposing `agent`, `did`, `delegateDid` primitives (no `web5` getter — that's `@enbox/api`'s layer)
  - Multi-identity support: list, switch, delete, export identities
  - `VaultManager` wrapping `HdIdentityVault` with typed events
  - Platform-agnostic `StorageAdapter` with browser and memory implementations
  - `processConnectedGrants()` reimplemented using agent primitives
