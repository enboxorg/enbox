# Expenses

Spending the user reports: what it was for, how much, when, category and merchant.

Module URI: `https://enbox.id/modules/expenses/v1`

Import `ExpensesModule`, `ExpensesDefinition`, `ExpensesCodecs`, and `ExpensesSchemas` from `@enbox/modules/expenses`. `ExpensesCatalog` includes the actual writable paths, bundled schemas, and examples.

## Artifacts

- [Complete raw definition](definition.json)
- [Authoring source](source/definition.ts)
- [Directory metadata](catalog.json)
- [Complete record examples](examples.json)

| Path | Representation | Data policy | Record policy |
| --- | --- | --- | --- |
| `expense` | [JSON Schema](schemas/expense.json) | Encrypted | Mutable |

## Dependencies and ownership

This module has no structural module dependencies. Payload links retain their targets' ownership and permissions.

The definition's `published` flag describes definition discovery. Record access is governed by the definition's explicit actions. Roles are assigned by the owner; a role's recipient is in the signed DWN descriptor, and its data is `{}`. Without assigned roles or grants, private paths remain owner-only. Record-specific action lists remain authoritative.

## Actions

The owner retains tenant authority. These rules describe additional authority. `update`, `delete`, and `prune` act on the signer's own authored records; their `co-` variants allow acting on other authors' records. A `who: recipient` rule is scoped to that record's recipient: `co-delete` on a role assignment allows self-removal, never removal of another recipient. Self-removal uses the actor rule without invoking `moduleRole`. Viewers are read-only apart from leaving their own membership.

| Path | Additional authority |
| --- | --- |
| `expense` | Owner only |

Immutable records reject updates. A singleton uses `$recordLimit` projection semantics; it does not reject every competing create. Pruning follows actual descendants, including composed descendants; data links do not cascade.

## Capture contract

**Identity:** Match the amount, day and description; a repeated statement of the same spend is not a second expense.

**Workflow:** Record each reported spend with its amount, day and category; link a receipt or posted transaction when one exists.

**Exclude:** A bill that is still owed, a planned budget limit, or a statement row imported for a specific account.

## Use

Start with an authenticated Enbox session and include this module in the application's module manifest. Dependency artifacts are carried by the typed module and installed before consumers.

```ts
import { ExpensesModule } from '@enbox/modules/expenses';

const records = enbox.using(ExpensesModule).records;
await records.create('expense', {
  data: {
  "description": "Dinner with Sam",
  "amount": {
    "amount": "42.50",
    "currency": "USD"
  },
  "spentOn": "2026-01-15",
  "category": "Dining out",
  "merchant": "Corner Bistro"
},
});
```

The JSON codecs validate on encode and decode. Examples are illustrative data; imported claims remain subject to their original provenance. See the [package guide](../../README.md) for shared reference, money, source, and access semantics.
