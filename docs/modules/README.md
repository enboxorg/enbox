# Personal data modules

The personal data library is implemented in [`@enbox/modules`](../../packages/modules/README.md).
Its typed registry and raw artifact index publish the same module URIs. Each module defines its own record hierarchy, payload schemas, codecs and discovery metadata.

- Browse the [module library](../../packages/modules/README.md#module-library).
- Read the [individual artifact index](../../packages/modules/modules/index.json).
- See [JSON interchange profiles](../../packages/modules/INTERCHANGE.md).
- Start with [Groceries](../../packages/modules/modules/groceries/README.md),
  [Stock Watchlists](../../packages/modules/modules/stock-watchlists/README.md),
  [Income](../../packages/modules/modules/income/README.md),
  [Documents](../../packages/modules/modules/documents/README.md),
  [Identity Documents](../../packages/modules/modules/identity-documents/README.md),
  or [Credentials](../../packages/modules/modules/credentials/README.md).
- Try the [household, notebook, and portfolio examples](../../packages/modules/examples/README.md).
- See [composition](../MODULE-COMPOSITION.md) for the engine's `uses`/`$ref` rules.

The package exports a searchable directory with the actual writable paths and
bundled payload schemas. Directory metadata supports discovery; definitions and
schemas determine what a record can contain and which actions are authorized.
