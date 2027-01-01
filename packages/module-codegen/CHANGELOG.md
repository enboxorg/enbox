# @enbox/module-codegen

## 0.1.22

### Patch Changes

- Updated dependencies [[`1f4b8c2`](https://github.com/enboxorg/enbox/commit/1f4b8c23b61477c9dfc2c62eb05fecb39aca34ba)]:
  - @enbox/dwn-sdk-js@0.5.5

## 0.1.21

### Patch Changes

- Updated dependencies [[`033fe1b`](https://github.com/enboxorg/enbox/commit/033fe1b525d8b226d6cbf3ab194811e13e44b5e7)]:
  - @enbox/common@0.1.12
  - @enbox/dwn-sdk-js@0.5.4

## 0.1.20

### Patch Changes

- Updated dependencies [[`bedaee8`](https://github.com/enboxorg/enbox/commit/bedaee81950ce8464a30567d686fc1ec19ab2bc9)]:
  - @enbox/dwn-sdk-js@0.5.3

## 0.1.19

### Patch Changes

- [#1982](https://github.com/enboxorg/enbox/pull/1982) [`05640da`](https://github.com/enboxorg/enbox/commit/05640da7a34f9828415d97ff51eb07ec19543764) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Share wallet well-known discovery and clean up public exports and dependencies across `@enbox/connect`, `@enbox/browser`, `@enbox/cli`, and `@enbox/module-codegen`:
  
  - `@enbox/connect`: add `WALLET_WELL_KNOWN_PATH`, `WalletWellKnownDocument`, `FetchWalletWellKnownOptions`, and `fetchWalletWellKnown` with `http:`/`https:` URL scheme validation on `connectServerUrl`, re-exported by `@enbox/browser` (with `WALLET_WELL_KNOWN_PATH` also re-exported by `@enbox/cli`).
  - `@enbox/browser`: replace the wildcard `web-features` re-export with explicit public exports (`activatePolyfills`, `clearDrlCache`, `deactivatePolyfills` and their public types) so internal DRL helpers are no longer exposed, and deduplicate HTTP URL, plain-object, and timer-limit helpers via `@enbox/common`.
  - `@enbox/cli`: remove unused `@enbox/agent` runtime dependency and infer `ConnectHandler.requestAccess` parameters instead of importing `@enbox/dids` directly.
  - `@enbox/module-codegen`: reuse `isPlainObject` from `@enbox/common`.
- Updated dependencies [[`822deda`](https://github.com/enboxorg/enbox/commit/822deda679dedf4a572414db41175121aef76a05), [`4613f5a`](https://github.com/enboxorg/enbox/commit/4613f5a65e846b2d297a079a45215e92366706d1), [`7c123ff`](https://github.com/enboxorg/enbox/commit/7c123ff1b4e5c045fd8b564f28557024e642c8be), [`67051fc`](https://github.com/enboxorg/enbox/commit/67051fc2587e38242452649de452af62a9b73236), [`bb962c7`](https://github.com/enboxorg/enbox/commit/bb962c728ba2fa32440fb77335723ce8767d9465), [`90bfc62`](https://github.com/enboxorg/enbox/commit/90bfc628a17f0a7049fc12ad7188767ebdefa75f), [`1faa5a3`](https://github.com/enboxorg/enbox/commit/1faa5a347d2b85c0045a6298c2863dfdf867c34a), [`fe20ae9`](https://github.com/enboxorg/enbox/commit/fe20ae945aacd30ee43f2b763ccc66a242797f8c), [`e1b4b26`](https://github.com/enboxorg/enbox/commit/e1b4b26303dbd723bfb4108df28188914cf9752f), [`b4199fc`](https://github.com/enboxorg/enbox/commit/b4199fccc9d2ce922c7fb2b618c64746ee8b78c2), [`56fbb27`](https://github.com/enboxorg/enbox/commit/56fbb27419549d28be5fdc586680cb9eda1e3a5e), [`4c62e81`](https://github.com/enboxorg/enbox/commit/4c62e8163adde9754d820554b555c8451d7afeda), [`258da7a`](https://github.com/enboxorg/enbox/commit/258da7a4e9a0afcbca32eab737bda5a88ff61c45), [`73d73b8`](https://github.com/enboxorg/enbox/commit/73d73b8065959c11f7f57031ed1437dcaef93545), [`af302b6`](https://github.com/enboxorg/enbox/commit/af302b67ee1f4a6f979d32848300e4e27763b6d6), [`75cbe32`](https://github.com/enboxorg/enbox/commit/75cbe32ca5e9061caee3a41059f412e414d47a2d)]:
  - @enbox/dwn-sdk-js@0.5.2
  - @enbox/common@0.1.11

## 0.1.18

### Patch Changes

- [#1936](https://github.com/enboxorg/enbox/pull/1936) [`7293399`](https://github.com/enboxorg/enbox/commit/72933999dca48ea493c9b18777cb6f68bba37f7f) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Require Bun 1.4.5 or newer, upgrade runtime dependencies to their latest supported releases, replace deprecated packages (`prom-client` with `@prometheus-io/client`, `preact-router` with `preact-iso`), move `ajv` to a build-time dev dependency in `@enbox/dwn-sdk-js`, and remove all lockfile overrides.
- Updated dependencies [[`7293399`](https://github.com/enboxorg/enbox/commit/72933999dca48ea493c9b18777cb6f68bba37f7f)]:
  - @enbox/common@0.1.10
  - @enbox/dwn-sdk-js@0.5.1

## 0.1.17

### Patch Changes

- Updated dependencies [[`70a50f9`](https://github.com/enboxorg/enbox/commit/70a50f9aa991e14a73a0d71a51f29871c96d7b68), [`f276e7c`](https://github.com/enboxorg/enbox/commit/f276e7cf51d6ed53237e8794172048fd89b9ec00)]:
  - @enbox/dwn-sdk-js@0.5.0

## 0.1.16

### Patch Changes

- Updated dependencies [[`3565251`](https://github.com/enboxorg/enbox/commit/3565251a7401b282178f9a71851ca5182683bcea), [`a82e113`](https://github.com/enboxorg/enbox/commit/a82e113bf85bf1e0ed8c998ae7d71b42922fe746)]:
  - @enbox/dwn-sdk-js@0.4.35

## 0.1.15

### Patch Changes

- [#1913](https://github.com/enboxorg/enbox/pull/1913) [`b0b2f44`](https://github.com/enboxorg/enbox/commit/b0b2f44355530cbf12530024fbee7123bcfe824b) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat(modules): add optional top-level `metadata` (`title`, `description`, `agentGuidance`) to `ModuleDefinition` with metadata-aware policy equality, Connect metadata preservation, and `TypedEnbox.configure({ updateMetadata })`
- Updated dependencies [[`b0b2f44`](https://github.com/enboxorg/enbox/commit/b0b2f44355530cbf12530024fbee7123bcfe824b)]:
  - @enbox/dwn-sdk-js@0.4.34

## 0.1.14

### Patch Changes

- Updated dependencies [[`703e885`](https://github.com/enboxorg/enbox/commit/703e885530ef558a4a2b7588dd61fc6d3417a43e), [`13e63bc`](https://github.com/enboxorg/enbox/commit/13e63bc7f146cd147e9da8738f9a9e40801ad704), [`5de059d`](https://github.com/enboxorg/enbox/commit/5de059da37cc71720350095d83b10e5b2d313a8e)]:
  - @enbox/dwn-sdk-js@0.4.33

## 0.1.13

### Patch Changes

- Updated dependencies [[`06fc1a4`](https://github.com/enboxorg/enbox/commit/06fc1a48672fd26e12ff29acaf2e3f533faa9329), [`3347d41`](https://github.com/enboxorg/enbox/commit/3347d418132f9c84bd7879627b80d41f40492baf), [`24ad6cf`](https://github.com/enboxorg/enbox/commit/24ad6cffa1110bad6b65e71d7f29c1cdcc47cf6d), [`ef110b2`](https://github.com/enboxorg/enbox/commit/ef110b2d7d8dc8f7be6fdd0a090ca36999d99bdf)]:
  - @enbox/dwn-sdk-js@0.4.32

## 0.1.12

### Patch Changes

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
- Updated dependencies [[`d389231`](https://github.com/enboxorg/enbox/commit/d389231a2a1e877e92cce0e555d4c4278f308687), [`70bdbb3`](https://github.com/enboxorg/enbox/commit/70bdbb37350d2ad42381d4637ef96326320d4f69), [`6c99fa1`](https://github.com/enboxorg/enbox/commit/6c99fa1675db5b1411a23cccb2b96164b549bcdb)]:
  - @enbox/dwn-sdk-js@0.4.31

## 0.1.11

### Patch Changes

- [#1813](https://github.com/enboxorg/enbox/pull/1813) [`b5cfb04`](https://github.com/enboxorg/enbox/commit/b5cfb04f43ef948721e34777d4f6553e9d1b6ee6) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Update the schema compiler to remove the vulnerable transitive glob dependency
  from codegen installations.

## 0.1.10

### Patch Changes

- [#1801](https://github.com/enboxorg/enbox/pull/1801) [`866e42a`](https://github.com/enboxorg/enbox/commit/866e42ae39bfed95ad4210529217a5bc2e4fda8b) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Correct public record and agent store declarations for strict TypeScript consumers, including exact optional properties. Run the DWN server executable with Bun and resolve installed server and codegen versions from their package manifests.

- [#1800](https://github.com/enboxorg/enbox/pull/1800) [`672a966`](https://github.com/enboxorg/enbox/commit/672a96673e9f7532137d22023db8c1b70e730f3a) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Require Bun 1.4.4 or newer for the patched TLS runtime and update browser test dependencies.
- Updated dependencies [[`672a966`](https://github.com/enboxorg/enbox/commit/672a96673e9f7532137d22023db8c1b70e730f3a)]:
  - @enbox/common@0.1.9

## 0.1.9

### Patch Changes

- [#1789](https://github.com/enboxorg/enbox/pull/1789) [`43ab272`](https://github.com/enboxorg/enbox/commit/43ab272df1be874e62f07a444fac0a3d115170ed) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Update the optional MySQL driver and S3 SDK dependencies to patched releases, including matching peer dependency versions, and align the code generator with the patched esbuild toolchain.

## 0.1.8

### Patch Changes

- Updated dependencies [[`73dff1d`](https://github.com/enboxorg/enbox/commit/73dff1dfba71ca1b0cce76aa9649323d7455a89f)]:
  - @enbox/common@0.1.8

## 0.1.7

### Patch Changes

- Updated dependencies [[`ab6cbfd`](https://github.com/enboxorg/enbox/commit/ab6cbfdd236af8fbf291a6307ac1e56e64f4c1e9), [`19f8374`](https://github.com/enboxorg/enbox/commit/19f83745aee9e274cd33f71f0c9fe0b382180396)]:
  - @enbox/common@0.1.7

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

- Updated dependencies [[`aa2f44c`](https://github.com/enboxorg/enbox/commit/aa2f44c13245b76e3494974a63a94e6416b26ee5)]:
  - @enbox/common@0.1.6

## 0.1.5

### Patch Changes

- [#1510](https://github.com/enboxorg/enbox/pull/1510) [`46c74fd`](https://github.com/enboxorg/enbox/commit/46c74fd26adeb617d79235fe18a97dca0be7194a) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Generate self-contained validators for resolved JSON schemas, support browser-only runtime imports, and emit the published CLI and library entrypoints at their declared paths.

## 0.1.4

### Patch Changes

- [#1493](https://github.com/enboxorg/enbox/pull/1493) [`31ac51e`](https://github.com/enboxorg/enbox/commit/31ac51e94662abb02f65c15739407b96418ffd35) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Require reachable JSON payload schemas to resolve locally as object documents with matching string `$id` values and fragment-only `$ref` values, add deterministic no-follow generated-output checks, and make permissive unresolved generation explicit.

## 0.1.3

### Patch Changes

- [#1463](https://github.com/enboxorg/enbox/pull/1463) [`96c5dbd`](https://github.com/enboxorg/enbox/commit/96c5dbddfb921a4972dc552a4d64ea9c7086b6ad) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Replace phantom schema-map typing with runtime record codecs. Typed records now encode and decode through their protocol declaration, expose application values through `Record.value()`, and use `within` as the single hierarchy selector. Remove the superseded schema-map types, caller-controlled `Record.update()` data-format overrides, generic `RecordData.json<T>()`, and root utilities namespace. Typed protocol declarations reject `$ref` composition until referenced protocol metadata can be supplied explicitly.

  Replace the public `generateTypes()` and `CodegenOptions.emitDefinition` codegen surface with `generateProtocolModule()`, which emits complete codec-backed protocol modules from protocol definitions and declared MIME formats. Expose the codec primitives through the browser and CLI facades.

## 0.1.2

### Patch Changes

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

## 0.1.1

### Patch Changes

- [#1120](https://github.com/enboxorg/enbox/pull/1120) [`c33b1ae`](https://github.com/enboxorg/enbox/commit/c33b1ae23c152c9f27fb740fd650199acc958ad2) Thanks [@LiranCohen](https://github.com/LiranCohen)! - chore: reduce runtime dependency footprint by moving optional backends behind subpath imports and optional peer dependencies, removing unused DID and helper packages, and replacing small CLI/runtime dependencies with built-in implementations.
