# Decentralized Web Node (DWN) SDK

> **Research Preview** — Enbox is under active development. APIs may change without notice.

[![Coverage](https://img.shields.io/endpoint?url=https://gist.githubusercontent.com/LiranCohen/02d15f39a46173a612a8862ec6d7cfcf/raw/dwn-sdk-js.json)](https://github.com/enboxorg/enbox/actions/workflows/ci.yml)

A TypeScript implementation of the [Enbox DWN specification](https://dwn-spec.enbox.id) (building on DIF DWN) — module-driven personal datastores that users control. See the [Enbox documentation](https://enbox.id/docs) for guides and API reference.

## Overview

This package is the core DWN engine used by the rest of the Enbox stack. It handles message processing, module authorization, record storage, and encryption. Most applications should use [`@enbox/api`](../api/) rather than this package directly.

## Installation

```bash
bun add @enbox/dwn-sdk-js @enbox/dids
```

## Usage

```ts
import type { ModuleDefinition, PrivateKeyJwk } from '@enbox/dwn-sdk-js';

import { DidJwk } from '@enbox/dids';
import { DataStoreLevel, MessageStoreLevel, ResumableTaskStoreLevel } from '@enbox/dwn-sdk-js/stores/level';
import { DataStream, Dwn, ModulesConfigure, PrivateKeySigner, RecordsWrite } from '@enbox/dwn-sdk-js';

const dwn = await Dwn.create({
  dataStore          : new DataStoreLevel(),
  messageStore       : new MessageStoreLevel(),
  resumableTaskStore : new ResumableTaskStoreLevel({}),
});

// Create a tenant DID and a signer for its key
const tenant = await DidJwk.create();
const { privateKeys } = await tenant.export();
const signer = new PrivateKeySigner({
  privateJwk : privateKeys![0] as PrivateKeyJwk,
  keyId      : tenant.document.verificationMethod![0].id,
  algorithm  : 'EdDSA',
});

// Every record belongs to a module, so install one first
const definition: ModuleDefinition = {
  module    : 'https://example.com/modules/blog',
  published : true,
  types     : { post: { dataFormats: ['application/json'] } },
  structure : { post: {} },
};
const modulesConfigure = await ModulesConfigure.create({ definition, signer });
await dwn.processMessage(tenant.uri, modulesConfigure.message);

// Create and process a RecordsWrite message
const data = new TextEncoder().encode(JSON.stringify({ title: 'Hello, World!' }));
const recordsWrite = await RecordsWrite.create({
  data,
  dataFormat : 'application/json',
  module     : definition.module,
  modulePath : 'post',
  published  : true,
  signer,
});
const result = await dwn.processMessage(tenant.uri, recordsWrite.message, { dataStream: DataStream.fromBytes(data) });
console.log(result.status); // { code: 202, detail: 'Accepted' }

await dwn.close();
```

Level-backed store implementations are exported from `@enbox/dwn-sdk-js/stores/level` so applications that only need message and module APIs do not load the Level store module graph by default. Shared blockstore helpers used by alternative store implementations are available from `@enbox/dwn-sdk-js/stores/blockstore`.

### Context role preference

`resolveModuleContextRoles(graph, contextPath)` returns the root's
direct-child role paths granting `read`, in `$actions` array order. That order
declares client following preference for this exact root; object property order
does not affect it. It does not change DWN authorization, imply role inheritance,
or modify role assignments. The high-level shared-context API derives its role
candidates from this same resolved module graph.

See [context role preference](../../apps/docs/content/docs/packages/dwn-sdk-js.mdx#context-role-preference)
for the definition convention and a notebook example with editor and viewer roles.

### Custom Tenant Gating

By default all DIDs are allowed as tenants. Provide a custom `TenantGate` to restrict access:

```ts
import { ActiveTenantCheckResult, Dwn, TenantGate } from '@enbox/dwn-sdk-js';

class CustomTenantGate implements TenantGate {
  public async isActiveTenant(did: string): Promise<ActiveTenantCheckResult> {
    // custom logic
  }
}

const dwn = await Dwn.create({ messageStore, dataStore, resumableTaskStore, tenantGate: new CustomTenantGate() });
```

### Custom Signer

Use `PrivateKeySigner` if you have a key available, or implement the `MessageSigner` interface to integrate with an external signing service, HSM, etc.:

```ts
import type { MessageSigner } from '@enbox/dwn-sdk-js';

class CustomSigner implements MessageSigner {
  public keyId = 'did:example:alice#key1';
  public algorithm = 'EdDSA';
  public async sign(content: Uint8Array): Promise<Uint8Array> {
    // custom signing logic
  }
}
```

## Architecture

<img src="./images/dwn-architecture.png" alt="DWN architecture diagram" width="700">

> The diagram is a conceptual view; actual component names in source may differ.

## Development

```bash
# Build
bun run build

# Test
bun run test:node

# Test with grep filter (from this package directory)
GREP="ModulesConfigure" bun run test:node-grep

# Lint
bun run lint
```

## License

Apache-2.0
