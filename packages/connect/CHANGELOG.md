# @enbox/connect

## 0.1.38

### Patch Changes

- [#2031](https://github.com/enboxorg/enbox/pull/2031) [`1f4b8c2`](https://github.com/enboxorg/enbox/commit/1f4b8c23b61477c9dfc2c62eb05fecb39aca34ba) Thanks [@LiranCohen](https://github.com/LiranCohen)! - docs: fix headless sync and SDK code examples in package READMEs and add missing READMEs for @enbox/connect, @enbox/local-node, and @enbox/dwn-server-admin-ui
- Updated dependencies [[`1f4b8c2`](https://github.com/enboxorg/enbox/commit/1f4b8c23b61477c9dfc2c62eb05fecb39aca34ba)]:
  - @enbox/crypto@0.1.17
  - @enbox/dwn-sdk-js@0.5.5
  - @enbox/dids@0.1.20

## 0.1.37

### Patch Changes

- [#2025](https://github.com/enboxorg/enbox/pull/2025) [`033fe1b`](https://github.com/enboxorg/enbox/commit/033fe1b525d8b226d6cbf3ab194811e13e44b5e7) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Scrub legacy `web5` and `.pages.dev` references across packages, update internal vault store module and schema URIs to remove the legacy `/web5/` path segment, and link package READMEs to canonical `enbox.id` documentation and specifications.
- Updated dependencies [[`033fe1b`](https://github.com/enboxorg/enbox/commit/033fe1b525d8b226d6cbf3ab194811e13e44b5e7)]:
  - @enbox/common@0.1.12
  - @enbox/crypto@0.1.16
  - @enbox/dids@0.1.19
  - @enbox/dwn-sdk-js@0.5.4

## 0.1.36

### Patch Changes

- Updated dependencies [[`bedaee8`](https://github.com/enboxorg/enbox/commit/bedaee81950ce8464a30567d686fc1ec19ab2bc9)]:
  - @enbox/dwn-sdk-js@0.5.3

## 0.1.35

### Patch Changes

- [#1981](https://github.com/enboxorg/enbox/pull/1981) [`258da7a`](https://github.com/enboxorg/enbox/commit/258da7a4e9a0afcbca32eab737bda5a88ff61c45) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Clean up foundation browser bundles, break remaining runtime ESM cycles, deduplicate helpers, and tighten root exports:
  
  - **`@enbox/common`**: removed unused `isDefined` and `FixedLengthArray` exports and the unexported `build:browser` script (`dist/browser.mjs`).
  - **`@enbox/crypto`**: removed `canonicalize` (use `canonicalJsonStringify` from `@enbox/common`), `isCipher`, and the `P256` alias (use `Secp256r1`); stopped exporting internal helpers `_resetWebCryptoAesKwDetection`, `isValidJweHeader`, `generateCek`, and `JweKeyManagement` from the package root; removed the unexported `build:browser` script (`dist/browser.mjs` / `dist/utils.js`); broke the `x25519` <-> `utils` ESM cycle.
  - **`@enbox/dids`**: removed `build:browser`, `exports["."].browser` (`dist/browser.mjs`), and the unused `./utils` subpath (use the standard ESM entrypoint and root `utils` export); stopped re-exporting `DidKeyUtils` and 23 internal `did:dht` DNS/PKARR/BEP44 helpers from the root entrypoint while keeping `identityKeyToIdentifier` and public `did:dht` types exported.
  - **`@enbox/connect`**: removed 5 internal root exports (`signJwt`, `verifyJwt`, `VerifyJwtResult`, `resolveDelegatePortableDid`, `CONNECT_RESPONSE_TTL_SECONDS`), broke the `envelope` <-> `owner-authentication` ESM cycle via `uri.ts`, and replaced local plain-object guards with `isPlainObject` from `@enbox/common`.
  - **`@enbox/agent`**: updated `AgentDidApi.update()` to use `canonicalJsonStringify` from `@enbox/common`.

- [#1982](https://github.com/enboxorg/enbox/pull/1982) [`05640da`](https://github.com/enboxorg/enbox/commit/05640da7a34f9828415d97ff51eb07ec19543764) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Share wallet well-known discovery and clean up public exports and dependencies across `@enbox/connect`, `@enbox/browser`, `@enbox/cli`, and `@enbox/module-codegen`:
  
  - `@enbox/connect`: add `WALLET_WELL_KNOWN_PATH`, `WalletWellKnownDocument`, `FetchWalletWellKnownOptions`, and `fetchWalletWellKnown` with `http:`/`https:` URL scheme validation on `connectServerUrl`, re-exported by `@enbox/browser` (with `WALLET_WELL_KNOWN_PATH` also re-exported by `@enbox/cli`).
  - `@enbox/browser`: replace the wildcard `web-features` re-export with explicit public exports (`activatePolyfills`, `clearDrlCache`, `deactivatePolyfills` and their public types) so internal DRL helpers are no longer exposed, and deduplicate HTTP URL, plain-object, and timer-limit helpers via `@enbox/common`.
  - `@enbox/cli`: remove unused `@enbox/agent` runtime dependency and infer `ConnectHandler.requestAccess` parameters instead of importing `@enbox/dids` directly.
  - `@enbox/module-codegen`: reuse `isPlainObject` from `@enbox/common`.
- Updated dependencies [[`822deda`](https://github.com/enboxorg/enbox/commit/822deda679dedf4a572414db41175121aef76a05), [`4613f5a`](https://github.com/enboxorg/enbox/commit/4613f5a65e846b2d297a079a45215e92366706d1), [`7c123ff`](https://github.com/enboxorg/enbox/commit/7c123ff1b4e5c045fd8b564f28557024e642c8be), [`67051fc`](https://github.com/enboxorg/enbox/commit/67051fc2587e38242452649de452af62a9b73236), [`bb962c7`](https://github.com/enboxorg/enbox/commit/bb962c728ba2fa32440fb77335723ce8767d9465), [`90bfc62`](https://github.com/enboxorg/enbox/commit/90bfc628a17f0a7049fc12ad7188767ebdefa75f), [`1faa5a3`](https://github.com/enboxorg/enbox/commit/1faa5a347d2b85c0045a6298c2863dfdf867c34a), [`fe20ae9`](https://github.com/enboxorg/enbox/commit/fe20ae945aacd30ee43f2b763ccc66a242797f8c), [`e1b4b26`](https://github.com/enboxorg/enbox/commit/e1b4b26303dbd723bfb4108df28188914cf9752f), [`b4199fc`](https://github.com/enboxorg/enbox/commit/b4199fccc9d2ce922c7fb2b618c64746ee8b78c2), [`56fbb27`](https://github.com/enboxorg/enbox/commit/56fbb27419549d28be5fdc586680cb9eda1e3a5e), [`4c62e81`](https://github.com/enboxorg/enbox/commit/4c62e8163adde9754d820554b555c8451d7afeda), [`258da7a`](https://github.com/enboxorg/enbox/commit/258da7a4e9a0afcbca32eab737bda5a88ff61c45), [`73d73b8`](https://github.com/enboxorg/enbox/commit/73d73b8065959c11f7f57031ed1437dcaef93545), [`af302b6`](https://github.com/enboxorg/enbox/commit/af302b67ee1f4a6f979d32848300e4e27763b6d6), [`75cbe32`](https://github.com/enboxorg/enbox/commit/75cbe32ca5e9061caee3a41059f412e414d47a2d), [`df3f44d`](https://github.com/enboxorg/enbox/commit/df3f44d7ff8c2fb631e7584c8b47c24de75a2f94)]:
  - @enbox/dwn-sdk-js@0.5.2
  - @enbox/common@0.1.11
  - @enbox/crypto@0.1.15
  - @enbox/dids@0.1.18

## 0.1.34

### Patch Changes

- [#1936](https://github.com/enboxorg/enbox/pull/1936) [`7293399`](https://github.com/enboxorg/enbox/commit/72933999dca48ea493c9b18777cb6f68bba37f7f) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Require Bun 1.4.5 or newer, upgrade runtime dependencies to their latest supported releases, replace deprecated packages (`prom-client` with `@prometheus-io/client`, `preact-router` with `preact-iso`), move `ajv` to a build-time dev dependency in `@enbox/dwn-sdk-js`, and remove all lockfile overrides.
- Updated dependencies [[`7293399`](https://github.com/enboxorg/enbox/commit/72933999dca48ea493c9b18777cb6f68bba37f7f)]:
  - @enbox/common@0.1.10
  - @enbox/crypto@0.1.14
  - @enbox/dids@0.1.17
  - @enbox/dwn-sdk-js@0.5.1

## 0.1.33

### Patch Changes

- Updated dependencies [[`70a50f9`](https://github.com/enboxorg/enbox/commit/70a50f9aa991e14a73a0d71a51f29871c96d7b68), [`f276e7c`](https://github.com/enboxorg/enbox/commit/f276e7cf51d6ed53237e8794172048fd89b9ec00)]:
  - @enbox/dwn-sdk-js@0.5.0

## 0.1.32

### Patch Changes

- Updated dependencies [[`3565251`](https://github.com/enboxorg/enbox/commit/3565251a7401b282178f9a71851ca5182683bcea), [`a82e113`](https://github.com/enboxorg/enbox/commit/a82e113bf85bf1e0ed8c998ae7d71b42922fe746)]:
  - @enbox/dwn-sdk-js@0.4.35

## 0.1.31

### Patch Changes

- Updated dependencies [[`b0b2f44`](https://github.com/enboxorg/enbox/commit/b0b2f44355530cbf12530024fbee7123bcfe824b)]:
  - @enbox/dwn-sdk-js@0.4.34

## 0.1.30

### Patch Changes

- [#1901](https://github.com/enboxorg/enbox/pull/1901) [`76078db`](https://github.com/enboxorg/enbox/commit/76078db6866380acef5e406e94a21a3b1621f301) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat(connect): add same-device mobile redirect mode and harden postMessage handshake for no-referrer dapps

- [#1900](https://github.com/enboxorg/enbox/pull/1900) [`99f99a0`](https://github.com/enboxorg/enbox/commit/99f99a05a4c235e667a7f6516f811bba8dd59aed) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat(connect): replace legacy relay PIN with pre-approval ECDH SAS 3-of-9 emoji+word verification
- Updated dependencies [[`76078db`](https://github.com/enboxorg/enbox/commit/76078db6866380acef5e406e94a21a3b1621f301), [`99f99a0`](https://github.com/enboxorg/enbox/commit/99f99a05a4c235e667a7f6516f811bba8dd59aed), [`703e885`](https://github.com/enboxorg/enbox/commit/703e885530ef558a4a2b7588dd61fc6d3417a43e), [`13e63bc`](https://github.com/enboxorg/enbox/commit/13e63bc7f146cd147e9da8738f9a9e40801ad704), [`5de059d`](https://github.com/enboxorg/enbox/commit/5de059da37cc71720350095d83b10e5b2d313a8e)]:
  - @enbox/crypto@0.1.13
  - @enbox/dwn-sdk-js@0.4.33
  - @enbox/dids@0.1.16

## 0.1.29

### Patch Changes

- [#1839](https://github.com/enboxorg/enbox/pull/1839) [`3347d41`](https://github.com/enboxorg/enbox/commit/3347d418132f9c84bd7879627b80d41f40492baf) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Persist bounded `applicationId` on connect session grant metadata, snapshot connect inputs uniformly via `structuredClone`, remove local-DWN discovery compat wrappers and storage format version tags, enforce strict `stopSync` timeout validation, and drop `syncNextV1` sublevel naming and legacy quarantine checks.
- Updated dependencies [[`06fc1a4`](https://github.com/enboxorg/enbox/commit/06fc1a48672fd26e12ff29acaf2e3f533faa9329), [`3347d41`](https://github.com/enboxorg/enbox/commit/3347d418132f9c84bd7879627b80d41f40492baf), [`24ad6cf`](https://github.com/enboxorg/enbox/commit/24ad6cffa1110bad6b65e71d7f29c1cdcc47cf6d), [`ef110b2`](https://github.com/enboxorg/enbox/commit/ef110b2d7d8dc8f7be6fdd0a090ca36999d99bdf)]:
  - @enbox/dwn-sdk-js@0.4.32
  - @enbox/dids@0.1.15

## 0.1.28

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

## 0.1.27

### Patch Changes

- [#1822](https://github.com/enboxorg/enbox/pull/1822) [`0d5c7cc`](https://github.com/enboxorg/enbox/commit/0d5c7cce7a49ad4a69b38745084b653f37c1b2d8) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Add versioned owner authentication to Connect, with a separate authentication-only client/result path, strict owner-key proof verification and an optional service-owned replay store. Existing delegation and refresh results remain compatible.
  
  Proof verification requires an explicit expected service audience and issued challenge alongside the stored request. Legacy delegation inputs retain JSON wire semantics when captured, including reactive proxies, while authentication inputs retain strict validation. Signer acquisition failures preserve their diagnostic cause behind the fixed authentication error message.

## 0.1.26

### Patch Changes

- Updated dependencies [[`b5cfb04`](https://github.com/enboxorg/enbox/commit/b5cfb04f43ef948721e34777d4f6553e9d1b6ee6)]:
  - @enbox/dwn-sdk-js@0.4.30

## 0.1.25

### Patch Changes

- [#1800](https://github.com/enboxorg/enbox/pull/1800) [`672a966`](https://github.com/enboxorg/enbox/commit/672a96673e9f7532137d22023db8c1b70e730f3a) Thanks [@LiranCohen](https://github.com/LiranCohen)! - Require Bun 1.4.4 or newer for the patched TLS runtime and update browser test dependencies.
- Updated dependencies [[`766251f`](https://github.com/enboxorg/enbox/commit/766251fea59a90842706ff58815f8422e2f05635), [`c85f38e`](https://github.com/enboxorg/enbox/commit/c85f38e7d2df1c25f8c36d67a12e42cb3f824362), [`672a966`](https://github.com/enboxorg/enbox/commit/672a96673e9f7532137d22023db8c1b70e730f3a)]:
  - @enbox/dids@0.1.14
  - @enbox/crypto@0.1.12
  - @enbox/common@0.1.9
  - @enbox/dwn-sdk-js@0.4.29

## 0.1.24

### Patch Changes

- Updated dependencies [[`7c3ce8d`](https://github.com/enboxorg/enbox/commit/7c3ce8d476bb40d20b843a652c1dc4e9717b0347), [`c92a759`](https://github.com/enboxorg/enbox/commit/c92a759524472fedb266f5eb25760d8ee1359898), [`2d1501b`](https://github.com/enboxorg/enbox/commit/2d1501b4e1f80061ea65f980e3595dc12850277c), [`05b4177`](https://github.com/enboxorg/enbox/commit/05b41776e92bd1f42462726d7a7d4bb2a0fcb9de), [`d435c4f`](https://github.com/enboxorg/enbox/commit/d435c4fadbeb64aae824a4c1f0497ebc49c378b3), [`0bcd330`](https://github.com/enboxorg/enbox/commit/0bcd330cb59649e6fcf3a858f636d286a9c26bf3), [`8f06093`](https://github.com/enboxorg/enbox/commit/8f0609317f1097e922db0b8a903ecf3454732827), [`b3e12b1`](https://github.com/enboxorg/enbox/commit/b3e12b10323dd0f8d4ed22e44a2a487111ff7862), [`5d4c035`](https://github.com/enboxorg/enbox/commit/5d4c035563429242cb50b19907091701e373ec9b)]:
  - @enbox/dwn-sdk-js@0.4.28
  - @enbox/dids@0.1.13

## 0.1.23

### Patch Changes

- Updated dependencies [[`7093953`](https://github.com/enboxorg/enbox/commit/70939538b13844bb892939d45b47f19daafb5093), [`73dff1d`](https://github.com/enboxorg/enbox/commit/73dff1dfba71ca1b0cce76aa9649323d7455a89f)]:
  - @enbox/dwn-sdk-js@0.4.27
  - @enbox/common@0.1.8
  - @enbox/crypto@0.1.11
  - @enbox/dids@0.1.12

## 0.1.22

### Patch Changes

- Updated dependencies [[`24f00aa`](https://github.com/enboxorg/enbox/commit/24f00aad3b6f43e4c1b7aaa39a73f8cd3d721841), [`ab6cbfd`](https://github.com/enboxorg/enbox/commit/ab6cbfdd236af8fbf291a6307ac1e56e64f4c1e9), [`19f8374`](https://github.com/enboxorg/enbox/commit/19f83745aee9e274cd33f71f0c9fe0b382180396), [`77e689c`](https://github.com/enboxorg/enbox/commit/77e689ce1a35b0408ea53bfef0631f8438299810), [`994f448`](https://github.com/enboxorg/enbox/commit/994f4484e605ad8e626652b4d69b7d240eda032f), [`9caf4de`](https://github.com/enboxorg/enbox/commit/9caf4de88a726c433c8be69c9dd003f539b979c8), [`d34582d`](https://github.com/enboxorg/enbox/commit/d34582da959f2da5b1dc92eab210deddfb77e03b)]:
  - @enbox/dwn-sdk-js@0.4.26
  - @enbox/common@0.1.7
  - @enbox/dids@0.1.11
  - @enbox/crypto@0.1.10

## 0.1.21

### Patch Changes

- [#1637](https://github.com/enboxorg/enbox/pull/1637) [`1af0250`](https://github.com/enboxorg/enbox/commit/1af0250c6632002121d43cc3a8d37ce20db1bc84) Thanks [@LiranCohen](https://github.com/LiranCohen)! - feat: add request-time app identity hints, compatible session metadata, one-hour grant defaults, provider-selected lifetimes, and recoverable profile-locked reconnect routes

- Updated dependencies [[`1af0250`](https://github.com/enboxorg/enbox/commit/1af0250c6632002121d43cc3a8d37ce20db1bc84)]:
  - @enbox/dwn-sdk-js@0.4.25

## 0.1.20

### Patch Changes

- Updated dependencies [[`54cb801`](https://github.com/enboxorg/enbox/commit/54cb80166846b3395cd3543ae8a1c387ae5857d3), [`85dfa69`](https://github.com/enboxorg/enbox/commit/85dfa69369c3ff28c41320a7a79336b2416735b1)]:
  - @enbox/dwn-sdk-js@0.4.24

## 0.1.19

### Patch Changes

- Updated dependencies [[`175222e`](https://github.com/enboxorg/enbox/commit/175222e679ab2c1c7cf293eaea8a59dab906e4f2), [`2cf5cfc`](https://github.com/enboxorg/enbox/commit/2cf5cfcaf8046fe4895233e45ff5760e083bf6bc)]:
  - @enbox/dids@0.1.10
  - @enbox/dwn-sdk-js@0.4.23

## 0.1.18

### Patch Changes

- Updated dependencies [[`2eee007`](https://github.com/enboxorg/enbox/commit/2eee007892807d44dad8ce828afe19aee7dfe18d)]:
  - @enbox/dwn-sdk-js@0.4.22

## 0.1.17

### Patch Changes

- Updated dependencies [[`aa2f44c`](https://github.com/enboxorg/enbox/commit/aa2f44c13245b76e3494974a63a94e6416b26ee5)]:
  - @enbox/common@0.1.6
  - @enbox/dwn-sdk-js@0.4.21
  - @enbox/crypto@0.1.9
  - @enbox/dids@0.1.9

## 0.1.16

### Patch Changes

- Updated dependencies [[`e6b1c06`](https://github.com/enboxorg/enbox/commit/e6b1c0636c3c63a9fba2dd154db38f147358c460)]:
  - @enbox/dwn-sdk-js@0.4.20

## 0.1.15

### Patch Changes

- Updated dependencies [[`00dafdf`](https://github.com/enboxorg/enbox/commit/00dafdf88c517df248639680dc89616e9f42616d), [`2a4223a`](https://github.com/enboxorg/enbox/commit/2a4223a8255c7c9c6efc1245021fd620f11902ba), [`9511e65`](https://github.com/enboxorg/enbox/commit/9511e6566d92bb7b89e8c35fe3f0602c3a313e4b), [`d257e04`](https://github.com/enboxorg/enbox/commit/d257e04b5001f596d28691c942ca5d0bf25c2c22), [`8b0dc99`](https://github.com/enboxorg/enbox/commit/8b0dc99476d7981a2f2bd97fabbf0ecbe4754d33)]:
  - @enbox/dwn-sdk-js@0.4.19

## 0.1.14

### Patch Changes

- Updated dependencies [[`f8a7ff1`](https://github.com/enboxorg/enbox/commit/f8a7ff1f9a40af66e1bdeb313e1131d7cbe12a48), [`ddff1e1`](https://github.com/enboxorg/enbox/commit/ddff1e18e854053a901ba601cb4102ead4b6e36c)]:
  - @enbox/dwn-sdk-js@0.4.18

## 0.1.13

### Patch Changes

- Updated dependencies [[`ca04167`](https://github.com/enboxorg/enbox/commit/ca04167e6e6e61eea56eedd5eb7acbc3b909fd4c), [`23d84a4`](https://github.com/enboxorg/enbox/commit/23d84a4cd94d169423d9fbe5c84b5e7bd803b134), [`fe5f985`](https://github.com/enboxorg/enbox/commit/fe5f9859438ce1e9663cfc7bda1b5c6eb82b7774), [`50c40fd`](https://github.com/enboxorg/enbox/commit/50c40fd50950d5a25c0d5c342f55b078adf247e9)]:
  - @enbox/common@0.1.5
  - @enbox/dwn-sdk-js@0.4.17
  - @enbox/crypto@0.1.8
  - @enbox/dids@0.1.8

## 0.1.12

### Patch Changes

- Updated dependencies [[`7a437b2`](https://github.com/enboxorg/enbox/commit/7a437b2bed8cdb88b30eec86fb6420801845a352)]:
  - @enbox/dwn-sdk-js@0.4.16

## 0.1.11

### Patch Changes

- Updated dependencies [[`7267cf1`](https://github.com/enboxorg/enbox/commit/7267cf1e406484d3361d926368a97e2b0353a9a3)]:
  - @enbox/dwn-sdk-js@0.4.15

## 0.1.10

### Patch Changes

- Updated dependencies [[`33a4dea`](https://github.com/enboxorg/enbox/commit/33a4deab2e15b46d545154cbca2836ef0af0f7ca)]:
  - @enbox/dwn-sdk-js@0.4.14

## 0.1.9

### Patch Changes

- [#1315](https://github.com/enboxorg/enbox/pull/1315) [`537c16f`](https://github.com/enboxorg/enbox/commit/537c16f2406e29edf6f2f867c2fba35915104165) Thanks [@poindex-bot](https://github.com/poindex-bot)! - refactor: reduce cognitive complexity across smaller packages (Sonar S3776)

  Behavior-preserving extract-method refactoring of 12 functions (CC 16–29) to the ≤15
  threshold, across five packages:

  - **agent** — DID-resolver-cache `get`, three connect-protocol-preparation functions,
    `AgentDwnApi.sendDwnRpcRequest`, and two `dwn-encryption` reply/decrypter functions.
  - **dids** — `did-dht-dns` `fromDnsPacket` / `toDnsPacket`.
  - **connect** — relay transport `awaitResponse`.
  - **dwn-clients** — `sendDwnRequest` body parsing.
  - **dwn-sql-store** — `processFilter` range handling.

  Each extraction lifts a contiguous block into a named helper called at the same point.
  The boolean transforms (De Morgan negations in `dwn-encryption.maybeDecryptReply`,
  guard inversions, and one loop `continue`→`return`) were each verified algebraically
  exact, so record decryption fires under identical conditions and every check/error/
  order/side-effect is preserved. Notably, `relay-transport.awaitResponse` preserves the
  subtle "onClaimed-callback throw is swallowed, leaving `claimedNotified` set" edge case.

  The `dwn-api.ts` `constructDwnMessage` monster (CC 97) and the S107 parameter-count
  findings are deferred to dedicated follow-ups.

  Verified: build + lint clean across all five; connect (82), dids (320), dwn-clients
  (206), and agent (1357) test suites pass; dwn-sql-store's DB-backed suite runs in CI.

- Updated dependencies [[`4430d0d`](https://github.com/enboxorg/enbox/commit/4430d0df16b34215f3db6965960e07a67f6d8441), [`6151a52`](https://github.com/enboxorg/enbox/commit/6151a5249e4cee07673cff0290cdbcb03d80db86), [`a4fb419`](https://github.com/enboxorg/enbox/commit/a4fb419d9475b9d21e518028411ef149c47cbdc9), [`451fd02`](https://github.com/enboxorg/enbox/commit/451fd024b25158be1290d589e2a13a199bb1b58c), [`eabdec5`](https://github.com/enboxorg/enbox/commit/eabdec5c9efe2580ec3412edd07f8f2f0a3e5b67), [`537c16f`](https://github.com/enboxorg/enbox/commit/537c16f2406e29edf6f2f867c2fba35915104165), [`28407c2`](https://github.com/enboxorg/enbox/commit/28407c2fe21b5dab27a42c1ccef6786be6b8c211), [`1e8c7bb`](https://github.com/enboxorg/enbox/commit/1e8c7bb3e6b2df88ca3a6630c4bbdf408bedaefb), [`e22ac1d`](https://github.com/enboxorg/enbox/commit/e22ac1d30c09f7bce3bc4e634a4d5c7cdf95603e), [`12ce706`](https://github.com/enboxorg/enbox/commit/12ce706f9412d8405f130c2fd56c3c8f898db8c1), [`a3c42d7`](https://github.com/enboxorg/enbox/commit/a3c42d777b9bb23448c3b8fd58f26c100ee42dd0)]:
  - @enbox/dwn-sdk-js@0.4.13
  - @enbox/crypto@0.1.7
  - @enbox/dids@0.1.7
  - @enbox/common@0.1.4

## 0.1.8

### Patch Changes

- [#1278](https://github.com/enboxorg/enbox/pull/1278) [`f18cece`](https://github.com/enboxorg/enbox/commit/f18ceceeae21b85aa9898decffe479f6fb729bff) Thanks [@LiranCohen](https://github.com/LiranCohen)! - fix(connect): answer the token poll with 204 (not 404) while the wallet response is pending

  The relay's `GET /connect/token/{state}.jwt` route now returns `204 No Content`
  (empty body) while the wallet has not yet posted its sealed response, instead of
  `404 Not Found`. The requesting app long-polls this route, so "not ready yet" is
  the steady state of that loop — not an error — and the 404 was surfaced by
  browsers as console noise on every poll. This matches the always-2xx contract the
  sibling `/connect/status` and `/connect/complete` observation routes already use;
  an unknown or already-consumed state reads the same clean 204.

  `@enbox/connect`'s relay transport now treats an empty 2xx (204) as "keep
  polling" and resolves the handshake only on a non-empty body, so it works against
  both current relays (204) and older relays that still answer 404.

  Rollout: ship the `@enbox/connect` change to apps **before** the relay flips to 204. A client that predates this change treats any 2xx as a completed response
  and would misread the empty 204 body as an empty token.

## 0.1.7

### Patch Changes

- [#1276](https://github.com/enboxorg/enbox/pull/1276) [`0a5cc42`](https://github.com/enboxorg/enbox/commit/0a5cc42c1d8920e6ba9326d6331b3b119c9e7892) Thanks [@poindex-bot](https://github.com/poindex-bot)! - fix: abort abandoned relay polling when browser connect sessions are superseded or dismissed

## 0.1.6

### Patch Changes

- [#1274](https://github.com/enboxorg/enbox/pull/1274) [`949fa2d`](https://github.com/enboxorg/enbox/commit/949fa2d1fa01e6aea41862b77cee64b42ca73c83) Thanks [@poindex-bot](https://github.com/poindex-bot)! - Add delegated connect-session status, expiry error helpers, opt-in monitoring, and same-delegate grant refresh across the auth and browser APIs. Refresh requests now carry an explicit wallet UI signal, reuse the existing delegate keys on popup and relay transports, and select fresh active grants over expired or superseded grants. Connect results now fail closed when grants come from the wrong owner, exceed the requested scope, or contain no usable requested grant.

## 0.1.5

### Patch Changes

- Updated dependencies [[`1341db0`](https://github.com/enboxorg/enbox/commit/1341db0976494bd0ec572fc61de3e480dfbbd081)]:
  - @enbox/crypto@0.1.6
  - @enbox/dids@0.1.6
  - @enbox/dwn-sdk-js@0.4.12

## 0.1.4

### Patch Changes

- Updated dependencies [[`48e3db8`](https://github.com/enboxorg/enbox/commit/48e3db8764e67e8e719cb0557fa7bf739768d9ca)]:
  - @enbox/dwn-sdk-js@0.4.11

## 0.1.3

### Patch Changes

- [#1263](https://github.com/enboxorg/enbox/pull/1263) [`fbbad6f`](https://github.com/enboxorg/enbox/commit/fbbad6f735e4cebba3671fe42b989c381b553919) Thanks [@poindex-bot](https://github.com/poindex-bot)! - feat: bidirectional completion signals for the connect handshake. The relay gains an observational completion marker (`POST /connect/complete` + `GET /connect/complete/{state}`, mirroring the claimed marker): clients signal it automatically after successfully opening the wallet's response (`ConnectTransport.confirmComplete`, wired into `ConnectClient` and the browser relay runner, `keepalive` so it survives immediate navigation), and wallets can poll `pollRelayComplete` to flip their pairing screen to a confirmed "connected" state instead of asking the user to dismiss it blind. The popup channel gets the same signal as a payload-less `enbox-connect-ack` postMessage: dapps send it automatically, and wallets can await it via `WalletPostMessageTransport.sendResponseAwaitingAck` to show confirmed success before closing themselves. All signals are best-effort and backward compatible — older relays, wallets, and dapps simply never see them. The relay's connect store now awaits its TTL-cache writes and deletes, closing a race where the PAR response could outrun the request insert (a wallet dereferencing the pointer immediately read a false 404) and hardening the single-use pointer guarantee.

## 0.1.2

### Patch Changes

- [#1253](https://github.com/enboxorg/enbox/pull/1253) [`7e5f7ec`](https://github.com/enboxorg/enbox/commit/7e5f7ec504c8c4f552348c6a091fad389a408a45) Thanks [@poindex-bot](https://github.com/poindex-bot)! - feat(connect): relay claimed signal — apps can show "phone connected" while waiting for approval

  - **dwn-server**: fetching a pushed connect request now records a
    non-consuming `claimed` marker (same TTL), exposed via
    `GET /connect/status/:requestId` → `{ claimed: boolean }`. The marker is
    keyed by the request ID the app already holds, reveals nothing about the
    request (deleted on fetch), and unknown/expired IDs read as `false`.
  - **connect**: `RelayClientTransport` accepts `onClaimed`, fired once from
    the `awaitResponse()` poll loop when the relay reports the claim. Status
    polling only happens when the callback is provided; relays without the
    route degrade silently.
  - **browser**: the connect modal's QR stage morphs to "Phone connected —
    finish there" the moment the wallet fetches the request, and stops
    re-minting the QR so the in-flight approval is never orphaned.

## 0.1.1

### Patch Changes

- [#1237](https://github.com/enboxorg/enbox/pull/1237) [`1a71f03`](https://github.com/enboxorg/enbox/commit/1a71f03093598f604445910ad1df1fb64e5685f4) Thanks [@poindex-bot](https://github.com/poindex-bot)! - feat: unify the connect handshake behind a single kernel. New `@enbox/connect` package: one JWE envelope (ECDH-ES/X25519 + XC20P, PIN folded into the KDF so it never transits), one request/response schema, JWT signing, wallet URI, relay transport, and `ConnectClient`/`ConnectProvider` state machines. The agent gains `executeConnectApproval` — the single transport-agnostic wallet-side approval ceremony — replacing `EnboxConnectProtocol` (deleted, including its hand-rolled compact-JWE serializer). Auth's relay client and the browser popup flow now ride the kernel; the browser P-256 ECDH + AES-GCM postMessage stack is deleted and both popup directions are now signed and encrypted with pinned-origin checks throughout.

- Updated dependencies [[`998232d`](https://github.com/enboxorg/enbox/commit/998232da2c4124b18bd014ffa6494156fd31cad7), [`2501b96`](https://github.com/enboxorg/enbox/commit/2501b96d643124baebe7632ee369e893789c938b)]:
  - @enbox/crypto@0.1.5
  - @enbox/dwn-sdk-js@0.4.10
  - @enbox/dids@0.1.5
