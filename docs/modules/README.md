# Personal data modules

The personal data library is implemented in [`@enbox/modules`](../../packages/modules/README.md).
Its typed registry and packaged artifact index (`@enbox/modules/artifacts/index.json`) publish the same module URIs. Each module defines its own record hierarchy, payload schemas, codecs and discovery metadata.

- Browse the [module library](../../packages/modules/README.md#module-library).
- See [JSON interchange profiles](../../packages/modules/INTERCHANGE.md).
- Start with [Groceries](../../packages/modules/modules/groceries/source/definition.ts),
  [Stock Watchlists](../../packages/modules/modules/stock-watchlists/source/definition.ts),
  [Income](../../packages/modules/modules/income/source/definition.ts),
  [Documents](../../packages/modules/modules/documents/source/definition.ts),
  [Identity Documents](../../packages/modules/modules/identity-documents/source/definition.ts),
  or [Credentials](../../packages/modules/modules/credentials/source/definition.ts).
- Try the [household, notebook, and portfolio examples](../../packages/modules/examples/README.md).
- See [composition](../MODULE-COMPOSITION.md) for the engine's `uses`/`$ref` rules.

The package exports a searchable directory with the actual writable paths and
bundled payload schemas. Directory metadata supports discovery; definitions and
schemas determine what a record can contain and which actions are authorized.
