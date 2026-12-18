---
"@enbox/agent": patch
"@enbox/api": patch
"@enbox/auth": patch
"@enbox/browser": patch
"@enbox/cli": patch
"@enbox/common": patch
"@enbox/connect": patch
"@enbox/crypto": patch
"@enbox/dids": patch
"@enbox/dwn-clients": patch
"@enbox/dwn-sdk-js": patch
"@enbox/dwn-server": patch
"@enbox/dwn-server-admin-ui": patch
"@enbox/dwn-sql-store": patch
"@enbox/local-node": patch
"@enbox/module-codegen": patch
"@enbox/modules": patch
---

Require Bun 1.4.5 or newer, upgrade runtime dependencies to their latest supported releases, replace deprecated packages (`prom-client` with `@prometheus-io/client`, `preact-router` with `preact-iso`), move `ajv` to a build-time dev dependency in `@enbox/dwn-sdk-js`, and remove all lockfile overrides.
