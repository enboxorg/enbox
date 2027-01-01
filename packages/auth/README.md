# Enbox Auth

> **Research Preview** - Enbox is under active development. APIs may change without notice.

Headless authentication and session management for Enbox agents. The package
owns vault connection, identity restore/import, wallet connect flows, session
state, and registration token persistence.

## Installation

```bash
bun add @enbox/auth
```

## Usage

```ts
import { AuthManager } from '@enbox/auth';

const auth = await AuthManager.create({
  password            : userPassword,
  dwnEndpoints        : ['https://dev.dwn.enbox.id'],
  identitySyncModules : [NotesModule.definition.module],
  registration        : {
    // Open-auth dev DWN returns `{ code, state }` JSON; interactive login nodes need a UI.
    onProviderAuthRequired: async ({ authorizeUrl }) => {
      const response = await fetch(authorizeUrl);
      if (!response.ok) {
        throw new Error(`DWN registration failed (${response.status}).`);
      }
      return response.json() as Promise<{ code: string; state: string }>;
    },
  },
});
const session = (await auth.restoreSession())
  ?? (await auth.connectVault({ createIdentity: true }));
```

See [Sync a headless app to a remote DWN](https://enbox.id/docs/guides/auth#sync-a-headless-app-to-a-remote-dwn)
for why direct `AuthManager` callers pass both `identitySyncModules` and
`registration`.

For browser dapps, follow the [browser startup guide](https://enbox.id/docs/guides/browser-dapp)
and await `prepareBrowser()` before creating or restoring a session. The
browser entry point also provides `BrowserConnectHandler`:

```ts
import { AuthManager, BrowserConnectHandler } from '@enbox/browser';
```

`@enbox/auth/browser` is a browser-safe subpath for packages that need auth
directly. It exports the browser auth surface plus `PasswordProvider.fromCallback()`
and `PasswordProvider.chain()`.

## Owner sync scope

Set `identitySyncModules` to an exact non-empty module URI array, `'all'` for
a full owner replica, or `{ roots: [ConsumerModule.definition.module] }` to
include dependencies from retained local module configuration history. Root
resolution includes dependencies of older configurations needed to replay
existing records. It runs when auth registers the owner identity; direct
`AuthManager` callers must re-register after importing history that adds
dependencies.

An application-backed `ConnectionStore` supplies and reconciles its own owner
default from the typed module dependencies. Delegate sync scopes continue to
come from approved grants; owner roots never expand delegate access.

## Delegated Module Requests

Handler-based connect accepts raw module definitions and structural
definition carriers such as `TypedModule`. A carrier's application-only
fields are not sent to the wallet:

```ts
await auth.connect({
  connectHandler,
  modules: [
    NotesModule, // default: read, write, delete
    { module: PhotosModule, permissions: ['read'] },
  ],
});
```

The explicit `{ definition: RawDefinition, permissions }` form remains
available. A non-empty `modules` array intentionally selects delegated
handler routing; owner applications should continue to use `connectVault()`.

## Identity-only wallet authentication

`WalletConnect.initAuthentication()` performs a relay-mediated owner login and
returns `{ connectedDid, authentication }`, or `undefined` when denied. Its
options contain a service-issued `authentication` request (`version`, HTTPS
`audience`, and unpredictable `challenge`) and the usual relay, wallet URI, and
SAS verification callbacks. It returns no delegate keys or `AgentSession` and requests no
DWN permissions. Authentication-enabled wallets must trust the request origin;
an arbitrary public relay does not establish that trust.

For combined approval, `WalletConnect.initClient()` accepts the same optional
`authentication` request and returns verified authentication alongside the
delegated credentials. A wallet response that omits the requested proof is
rejected. The service remains responsible for consuming the challenge once;
cryptographic verification alone does not create an account or OAuth session.
Use `onAuthenticationRequest` to durably register the exact generated request
with the service before it reaches the wallet. The callback is awaited, and
failure prevents delivery. The service binds it to its own challenge and OAuth
transaction, then verifies the response against that stored request; it must
not trust browser-reported verification results.

Connect and authenticate inputs are snapshotted with `structuredClone` and
must be cloneable plain data; unwrap reactive proxies before passing them.

Server verification additionally requires `expected: { audience, challenge }`
from service configuration and the issued transaction. A replay store must
reject challenges the service never issued, not merely duplicates. The proof
expires 300 seconds after signing even though its encrypted response envelope
lasts 600 seconds after sealing; delayed delivery can therefore fail
authentication after approval. Reconcile existing grants before retrying a
combined operation. Owner authentication requires HTTPS during local
development too; an HTTP delegation origin does not enable HTTP sign-in.

These adapters do not discover or negotiate wallet authentication capability.
An older wallet rejects identity-only requests, but a combined request can
produce its requested DWN grants before the missing proof causes login to
fail. Use combined mode only with a wallet known to support authentication.
Any combined failure needs outcome reconciliation: grants written before a
late signing failure are not automatically rolled back, and a failed login
must not be retried as a blind new grant-creation transaction.

## Storage

`BrowserStorage`, `MemoryStorage`, and `createDefaultStorage()` are exported by
both `@enbox/auth` and `@enbox/auth/browser` for auth session metadata
persistence.

In browser builds (`@enbox/auth/browser` and the `browser` condition of
`@enbox/auth`), `createDefaultStorage()` uses `BrowserStorage` (`localStorage`)
when available and falls back to ephemeral `MemoryStorage` when `localStorage`
is unavailable (for example, in Web Worker or Service Worker contexts). Pass a
custom `StorageAdapter` to `AuthManager.create({ storage })` if durable
worker-side auth session persistence is required.

`LevelStorage` is exported from the Node root `@enbox/auth` entrypoint only and
is selected by Node `createDefaultStorage()` when `localStorage` is unavailable,
using `level` (`classic-level`) for persistent disk storage in Node/CLI
environments. The underlying `@enbox/agent` runtime continues to use
IndexedDB-backed Level storage in browsers for durable vault, key, and DWN
data across tabs and workers.

## Password Providers

`PasswordProvider.fromEnv()`, `PasswordProvider.fromTty()`, and
`PasswordProvider.fromDevTty()` are Node/CLI helpers exported by the Node root
entry. Browser apps should pass a password directly, import
`PasswordProvider.fromCallback()` from `@enbox/auth/browser`, or collect
credentials through their own UI.

`PasswordProvider.chain()` only tries the next provider when the current one
throws `PasswordProviderUnavailableError` (exported by both auth entrypoints).
Custom providers should use that error when a capability is absent.
Cancellation, invalid credentials, and unexpected failures should throw their
original error so authorization stops instead of silently switching methods.

## License

Apache-2.0
