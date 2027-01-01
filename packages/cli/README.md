# Enbox CLI

> **Research Preview** — Enbox is under active development. APIs may change without notice.

`@enbox/cli` provides Node/Bun-specific helpers for terminal applications that
need Enbox sessions. See the [Enbox documentation](https://enbox.id/docs) for
guides and API reference.

## Install

```bash
bun add @enbox/cli
```

## Usage

```ts
import {
  CliConnectHandler,
  createConnectionStore,
  defineApplicationManifest,
} from '@enbox/cli';

const application = defineApplicationManifest({
  modules: [{ module: NotesModule, permissions: ['write'] }],
} as const);
const store = createConnectionStore({
  application,
  connectHandler: CliConnectHandler({
    appName          : 'Notes CLI',
    connectServerUrl : 'https://your-dwn.example/connect',
  }),
});

let snapshot = await store.initialize();
if (snapshot.phase === 'disconnected') {
  snapshot = await store.connect();
}
if (snapshot.phase !== 'connected') {
  throw snapshot.error ?? new Error('Connection was not established.');
}

const enbox = snapshot.enbox;

// ...use enbox...

await store.disconnect();
await store.dispose();
```

The handler uses the existing encrypted relay flow:

1. The CLI pushes an encrypted request to the connect relay.
2. The CLI prints a QR code and link for the wallet approval page.
3. Once the wallet opens the request, the CLI displays 3 verification symbols and the user confirms the matching symbols in the wallet before approving.
4. The handler returns the delegated DID and grants to the connection store.

The relay URL resolves from `connectServerUrl`, then `connectServerUrlProvider`,
then the wallet origin's `/.well-known/enbox-connect` document
(`{ "connectServerUrl": "https://dwn.example/connect" }`), then an interactive
prompt. Sessions request a one-hour TTL by default; wallets may clamp it.

Set `openBrowser: true` to open the generated wallet URL on the same machine
instead of printing a QR code.
