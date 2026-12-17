# Documents

General personal contracts, agreements, certificates, diplomas, legal filings, and amendments.

Module URI: `https://enbox.id/modules/documents/v1`

Import `DocumentsModule`, `DocumentsDefinition`, `DocumentsCodecs`, and `DocumentsSchemas` from `@enbox/modules/documents`. `DocumentsCatalog` includes the actual writable paths, bundled schemas, and examples.

## Artifacts

- [Complete raw definition](definition.json)
- [Authoring source](source/definition.ts)
- [Directory metadata](catalog.json)
- [Complete record examples](examples.json)

| Path | Representation | Data policy | Record policy |
| --- | --- | --- | --- |
| `document` | [JSON Schema](schemas/document.json) | Encrypted | Mutable |
| `document/amendment` | [JSON Schema](schemas/amendment.json) | Encrypted | Mutable |
| `document/editor` | [JSON Schema](schemas/editor.json) | Plaintext | Membership |
| `document/viewer` | [JSON Schema](schemas/viewer.json) | Plaintext | Membership |

## Dependencies and ownership

This module has no structural module dependencies. Payload links retain their targets' ownership and permissions.

The definition's `published` flag describes definition discovery. Record access is governed by the definition's explicit actions. Roles are assigned by the owner; a role's recipient is in the signed DWN descriptor, and its data is `{}`. Without assigned roles or grants, private paths remain owner-only. Record-specific action lists remain authoritative.

## Actions

The owner retains tenant authority. These rules describe additional authority. `update`, `delete`, and `prune` act on the signer's own authored records; their `co-` variants allow acting on other authors' records. A `who: recipient` rule is scoped to that record's recipient: `co-delete` on a role assignment allows self-removal, never removal of another recipient. Self-removal uses the actor rule without invoking `moduleRole`. Viewers are read-only apart from leaving their own membership.

| Path | Additional authority |
| --- | --- |
| `document` | role document/editor: read, co-update<br>role document/viewer: read |
| `document/amendment` | role document/editor: create, read, co-update, co-delete<br>role document/viewer: read |
| `document/editor` | recipient of document/editor: read<br>recipient of this record: co-delete |
| `document/viewer` | recipient of document/viewer: read<br>recipient of this record: co-delete |

Immutable records reject updates. A singleton uses `$recordLimit` projection semantics; it does not reject every competing create. Pruning follows actual descendants, including composed descendants; data links do not cascade.

## Capture contract

**Identity:** Match the document title, issuer/counterparty, or reference number.

**Workflow:** Store formal personal documents and link underlying binary scans via Files; record addenda and renewals as document/amendment children.

**Exclude:** Government ID issuances (Identity Documents), medical records (Medical Records), insurance policies (Insurance), or residential leases (Housing).

## Use

Start with an authenticated Enbox session and include this module in the application's module manifest. Dependency artifacts are carried by the typed module and installed before consumers.

```ts
import { DocumentsModule } from '@enbox/modules/documents';

const records = enbox.using(DocumentsModule).records;
await records.create('document', {
  data: {
  "title": "Consulting Services Agreement",
  "kind": "contract",
  "issuer": "Northwind Studio LLC",
  "counterparties": [
    "Northwind Studio LLC"
  ],
  "referenceNumber": "MSA-2026-014",
  "effectiveOn": "2026-01-15",
  "expiresOn": "2027-01-14",
  "state": "active"
},
});
```

The JSON codecs validate on encode and decode. Examples are illustrative data; imported claims remain subject to their original provenance. See the [package guide](../../README.md) for shared reference, money, source, and access semantics.
