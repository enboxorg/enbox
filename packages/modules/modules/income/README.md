# Income

Income streams, paystubs or payouts, deductions, and tax filings.

Module URI: `https://enbox.id/modules/income/v1`

Import `IncomeModule`, `IncomeDefinition`, `IncomeCodecs`, and `IncomeSchemas` from `@enbox/modules/income`. `IncomeCatalog` includes the actual writable paths, bundled schemas, and examples.

## Artifacts

- [Complete raw definition](definition.json)
- [Authoring source](source/definition.ts)
- [Directory metadata](catalog.json)
- [Complete record examples](examples.json)

| Path | Representation | Data policy | Record policy |
| --- | --- | --- | --- |
| `stream` | [JSON Schema](schemas/stream.json) | Encrypted | Mutable |
| `stream/payment` | [JSON Schema](schemas/payment.json) | Encrypted | Mutable |
| `taxFiling` | [JSON Schema](schemas/tax-filing.json) | Encrypted | Mutable |

## Dependencies and ownership

This module has no structural module dependencies. Payload links retain their targets' ownership and permissions.

The definition's `published` flag describes definition discovery. Record access is governed by the definition's explicit actions. Roles are assigned by the owner; a role's recipient is in the signed DWN descriptor, and its data is `{}`. Without assigned roles or grants, private paths remain owner-only. Record-specific action lists remain authoritative.

## Actions

The owner retains tenant authority. These rules describe additional authority. `update`, `delete`, and `prune` act on the signer's own authored records; their `co-` variants allow acting on other authors' records. A `who: recipient` rule is scoped to that record's recipient: `co-delete` on a role assignment allows self-removal, never removal of another recipient. Self-removal uses the actor rule without invoking `moduleRole`. Viewers are read-only apart from leaving their own membership.

| Path | Additional authority |
| --- | --- |
| `stream` | Owner only |
| `stream/payment` | Owner only |
| `taxFiling` | Owner only |

Immutable records reject updates. A singleton uses `$recordLimit` projection semantics; it does not reject every competing create. Pruning follows actual descendants, including composed descendants; data links do not cascade.

## Capture contract

**Identity:** Match the employer or payer stream, payment date/period, or tax year and jurisdiction.

**Workflow:** Maintain income streams, record received paystubs/payouts under the matching stream, and track tax filings with linked document scans.

**Exclude:** Outgoing expenses, bills owed, or bank account ledger balances.

## Use

Start with an authenticated Enbox session and include this module in the application's module manifest. Dependency artifacts are carried by the typed module and installed before consumers.

```ts
import { IncomeModule } from '@enbox/modules/income';

const records = enbox.using(IncomeModule).records;
await records.create('stream', {
  data: {
  "name": "Cedar Maps Salary",
  "kind": "employment",
  "payer": "Cedar Maps Inc.",
  "expectedAmount": {
    "amount": "6500",
    "currency": "USD"
  },
  "state": "active",
  "startedOn": "2024-03-01"
},
});
```

The JSON codecs validate on encode and decode. Examples are illustrative data; imported claims remain subject to their original provenance. See the [package guide](../../README.md) for shared reference, money, source, and access semantics.
