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
bunx enbox-local-node --port 3000
```

Supported flags:

- `--port <number>` — TCP port to bind (default `3000`)
- `--host <hostname>` — loopback host to bind (default `127.0.0.1`)
- `--storage-url <url>` — storage URL override for local persistence
- `--allow-origin <origin>` — pre-approve a browser origin for local-node pairing (repeatable)
- `--no-ws` — disable WebSocket support

## Programmatic Exports

- `LocalNode`, `LocalNodeAlreadyRunningError` — lifecycle controller for a loopback `@enbox/dwn-server` instance
- `TtyPairingBroker`, `AllowOriginPairingBroker` — origin pairing approval policies
- `createLocalNodeDwnServerConfig`, `defaultLocalNodeHostname`, `defaultLocalNodeStorageUrl`
- `LocalNodePairingSessionFile`, `LOCAL_NODE_PAIRING_SESSIONS_FILENAME`

## License

[Apache-2.0](../../LICENSE)
