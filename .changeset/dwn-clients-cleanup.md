---
"@enbox/common": patch
"@enbox/dwn-clients": patch
"@enbox/agent": patch
"@enbox/auth": patch
---

refactor(dwn-clients): remove DidRpc, deduplicate transports, and use explicit exports

- `@enbox/common`: export `isPlainObject()`, `normalizeHttpEndpoint()`, and `isHttpUrl()`.
- `@enbox/dwn-clients`:
  - Remove the orphaned `DidRpc` subsystem (`DidRpc`, `DidRpcMethod`, `DidRpcRequest`, `DidRpcResponse`, `RpcStatus`, `EnboxRpcClient.sendDidRequest()`, `HttpEnboxRpcClient`, `WebSocketEnboxRpcClient`) and move optional `close?(): Promise<void>` onto `DwnRpc` (implemented directly on `HttpDwnRpcClient` and `WebSocketDwnRpcClient`).
  - Remove broken `SerializableDwnMessage`, narrow `DwnRpcRequest.message` to `GenericMessage | { toJSON(): GenericMessage }` (matching `DwnReplicationApplyRequest.message`), and remove redundant internal wrappers (`estimatedWsJsonRpcPayloadBytes`, `getBearerTokenForUrl`).
  - Route `EnboxRpcClient.getServerInfo()` through the same endpoint-aware transport selection as `sendDwnRequest()`, and preserve explicit routing query parameters on WebSocket `getServerInfo()` while stripping credentials, hash fragments, trailing path slashes, and private `token`/`localNodeToken` parameters.
  - Replace wildcard re-exports in `src/index.ts` with explicit named exports, pruning internal `rpc-auth` (`normalizeDwnRpcAuthEndpoint`, `getBearerTokenForUrl`, `attachBearerToken`, `withLocalNodeTokenQuery`), `ws-payload-size` (`DEFAULT_MAX_WS_RAW_RECORD_DATA_BYTES`, `WS_JSON_RPC_ENVELOPE_BYTES`, `base64UrlEncodedLength`, `estimatedWsJsonRpcPayloadBytes`, `utf8ByteLength`), and `isTerminalJsonRpcErrorCode` helpers while preserving all public client, wire, framing, server-info, and registration exports (including `parseJson`).
  - Deduplicate internal JSON-RPC error throwing, transport lookup, HTTP registration POSTs, stream reader adaptation, and jittered backoff; hoist `TextDecoder`/`TextEncoder` instances; drop the direct `@enbox/crypto` dependency in favor of native Web Crypto.
- `@enbox/agent`: align `connect-module-preparation.ts`, `sync-admit-closure.ts`, and `sync-messages.ts` with the tightened `DwnRpcRequest.message` type.
- `@enbox/auth`: remove dead `sendDidRequest` delegation from `LocalDwnAuthenticatedRpcClient`.
