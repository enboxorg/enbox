# @enbox/connect

> **Research Preview** — Enbox is under active development. APIs may change without notice.

Isomorphic implementation of the [Enbox Connect specification](https://connect-spec.enbox.id)
for encrypted wallet-to-app connection handshakes, Short Authentication String
(SAS) verification, owner authentication proofs, and relay/redirect transports.
See the [Enbox documentation](https://enbox.id/docs/api/auth-and-connect) and
[Custom Wallet Integration Guide](https://enbox.id/docs/guides/custom-wallet).

## Installation

```bash
bun add @enbox/connect
```

Most browser apps should install [`@enbox/browser`](../browser/) instead (which
bundles `BrowserConnectHandler` and re-exports wallet-side envelope helpers).
Install `@enbox/connect` directly when building a custom wallet, relay client,
or owner-authentication verifier.

## Key Exports

- **App side:** `ConnectClient`, `RelayClientTransport`,
  `prepareRedirectConnectRequest`, `completeRedirectConnect`,
  `completeRedirectAuthentication`, `fetchWalletWellKnown`
- **Wallet side:** `ConnectProvider` (`openRequest`, `sealApprovedResponse`,
  `sealAuthenticationResponse`, `denyToken`), `assertExpectedProviderDid`,
  `CONNECT_DENIED_TOKEN`, SAS verification symbol helpers
- **Envelope & validation:** `sealRequest`, `sealResponse`, `openResponse`,
  `assertConnectRequest`, `assertConnectResponse`, `assertValidRedirectUri`

## License

[Apache-2.0](../../LICENSE)
