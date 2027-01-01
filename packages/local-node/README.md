# @enbox/local-node

> **Research Preview** — Enbox is under active development. APIs may change without notice.

Shell-agnostic local Decentralized Web Node (DWN) runtime and headless CLI for
running a loopback-bound local DWN paired with browser or desktop Enbox apps.
See the [Enbox documentation](https://enbox.id/docs) for architecture and
hosting guides.

## Installation

```bash
bun add @enbox/local-node
```

## CLI Usage

The package exposes the `enbox-local-node` binary:

```bash
bunx enbox-local-node
```

Supported flags:

- `--port <port>` — bind a single TCP port instead of the shared candidate list (when omitted, binds the first available port in `55500`–`55509`, falling back to `3000`)
- `--host <hostname>` — loopback bind hostname (defaults to `127.0.0.1`)
- `--storage-url <url>` — DWN Level/SQL storage URL (defaults to `@enbox/dwn-server` config)
- `--allow-origin <origin>` — auto-approve a browser origin for dev/CI (repeatable)
- `--no-ws` — disable WebSocket support

## Programmatic Exports

- `LocalNode`, `LocalNodeAlreadyRunningError` — lifecycle controller for a loopback `@enbox/dwn-server` instance
- `TtyPairingBroker`, `AllowOriginPairingBroker` — origin pairing approval policies
- `createLocalNodeDwnServerConfig`, `defaultLocalNodeHostname`, `defaultLocalNodeStorageUrl`
- `LocalNodePairingSessionFile`, `LOCAL_NODE_PAIRING_SESSIONS_FILENAME`

## License

[Apache-2.0](../../LICENSE)
