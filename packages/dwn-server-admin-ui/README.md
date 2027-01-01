# @enbox/dwn-server-admin-ui

> **Research Preview** — Enbox is under active development. APIs may change without notice.

Bundled Preact single-page Admin UI assets served by
[`@enbox/dwn-server`](../dwn-server/) at `/admin/` when `DWN_ADMIN_TOKEN` is
configured. See the [Enbox DWN Server docs](https://enbox.id/docs/packages/dwn-server)
for admin API and WebAuthn passkey login configuration.

## Usage

This package is consumed internally by `@enbox/dwn-server` and exports the
filesystem path to its built static assets:

```ts
import { adminUiDistPath } from '@enbox/dwn-server-admin-ui';
```

Most operators do not need to install this package directly — it is included
with `@enbox/dwn-server`.

## License

[Apache-2.0](../../LICENSE)
