# @enbox/modules

> **Research Preview** — Enbox is under active development. Module contracts are versioned; APIs may change.

Complete reusable modules for personal DWN data. Each module has its own
source directory under `modules/<id>/` (raw definition, strict JSON Schemas,
discovery metadata, and valid examples), compiled during `bun run build` into
typed exports (`dist/esm/`, `dist/types/`) and packaged raw artifacts
(`dist/artifacts/`, exported at `@enbox/modules/artifacts/*`).

## Installation and use

```bash
bun add @enbox/modules
```

Prefer individual subpaths for applications using a small subset:

```ts
import { defineApplicationManifest } from '@enbox/api';
import { GroceriesModule } from '@enbox/modules/groceries';

const application = defineApplicationManifest({ modules: [GroceriesModule] });
// Register application in your connection store and obtain a connected enbox.
const groceries = enbox.using(GroceriesModule);
const list = await groceries.records.create('list', {
  data: { name: 'Weekly groceries' },
});
const item = await groceries.records.create('list/item', {
  parentContextId: list.contextId,
  data: {
    name: 'Lemons',
    state: 'needed',
    quantity: { value: '2', unit: 'piece' },
  },
});
await item.update({ data: { name: 'Lemons', state: 'purchased' } });
```

Named module exports are also available from the package root. Data-type aliases
at the root are prefixed by the module name, such as `GroceriesItemData`; the
individual subpath exports the local `ItemData` name.

```ts
import { GroceriesModule, type GroceriesItemData } from '@enbox/modules';
import type { ItemData } from '@enbox/modules/groceries';
```

## Domain boundaries and interchange

Every entry in `@enbox/modules` publishes a pure DWN protocol definition (including optional non-normative `metadata` for titles, descriptions, and agent guidance), closed JSON Schemas, typed codecs, and record examples. Application-specific UI categories, capture routing, deduplication, and external data-sharing consent belong in the consuming application rather than in `@enbox/modules`.

Identity Documents owns one document record per issued driver's licence,
passport or national ID, while general contracts, certificates, and agreements
live in Documents. Income owns income streams, paystubs/payouts, and tax
filings. Media Library owns media items and user activity across books, films,
games, music and podcasts. Bookmarks holds a saved URL or a link to a record.
Conversations can be selected for an authorized domain conversation or an
explicit archive, while applications manage their own internal chat history
separately. Relationships stores the user's relationship assertions; DWN role
assignments and grants continue to govern actual access.

See [JSON interchange](INTERCHANGE.md) for scoped jCard, jCal, Schema.org Recipe,
GeoJSON Point and JSON Resume conversions.

## Module library

The table lists concrete paths owned by each module. Paths beneath a foreign
parent use the dependency's existing record as their parent. See a module's
guide for payload representations, exact roles and actions.

<!-- module-library:start -->

### Food and shopping

| Module | Import subpath | Records | Roles |
| --- | --- | --- | --- |
| [Food Diary](modules/food-diary/source/definition.ts) | `@enbox/modules/food-diary` | `entry` |  |
| [Groceries](modules/groceries/source/definition.ts) | `@enbox/modules/groceries` | `list`, `list/item` | `list/editor`, `list/viewer` |
| [Meal Plans](modules/meal-plans/source/definition.ts) | `@enbox/modules/meal-plans` | `plan`, `plan/meal` | `plan/editor`, `plan/viewer` |
| [Pantry](modules/pantry/source/definition.ts) | `@enbox/modules/pantry` | `pantry`, `pantry/item`, `pantry/item/change` | `pantry/editor`, `pantry/viewer` |
| [Purchases](modules/purchases/source/definition.ts) | `@enbox/modules/purchases` | `purchase`, `purchase/item`, `purchase/return` |  |
| [Recipes](modules/recipes/source/definition.ts) | `@enbox/modules/recipes` | `recipe`, `recipe/variation` | `recipe/editor`, `recipe/viewer` |
| [Shopping Wishlists](modules/shopping-wishlists/source/definition.ts) | `@enbox/modules/shopping-wishlists` | `list`, `list/item` | `list/editor`, `list/viewer` |

### Health

| Module | Import subpath | Records | Roles |
| --- | --- | --- | --- |
| [Cycle Tracking](modules/cycle-tracking/source/definition.ts) | `@enbox/modules/cycle-tracking` | `cycle`, `cycle/observation` |  |
| [Health Profile](modules/health-profile/source/definition.ts) | `@enbox/modules/health-profile` | `profile`, `profile/condition`, `profile/allergy` |  |
| [Measurements](modules/measurements/source/definition.ts) | `@enbox/modules/measurements` | `measurement` |  |
| [Medical Records](modules/medical-records/source/definition.ts) | `@enbox/modules/medical-records` | `document`, `visit`, `immunization` |  |
| [Medications](modules/medications/source/definition.ts) | `@enbox/modules/medications` | `medication`, `medication/regimen`, `medication/dose` |  |
| [Mood](modules/mood/source/definition.ts) | `@enbox/modules/mood` | `checkIn` |  |
| [Sleep](modules/sleep/source/definition.ts) | `@enbox/modules/sleep` | `session` |  |
| [Symptoms](modules/symptoms/source/definition.ts) | `@enbox/modules/symptoms` | `episode` |  |
| [Workouts](modules/workouts/source/definition.ts) | `@enbox/modules/workouts` | `routine`, `workout`, `workout/exercise` |  |

### Home

| Module | Import subpath | Records | Roles |
| --- | --- | --- | --- |
| [Belongings](modules/belongings/source/definition.ts) | `@enbox/modules/belongings` | `item` | `item/editor`, `item/viewer` |
| [Devices](modules/devices/source/definition.ts) | `@enbox/modules/devices` | `item/device`, `item/device/configuration` |  |
| [Housing](modules/housing/source/definition.ts) | `@enbox/modules/housing` | `residence`, `residence/occupancy`, `residence/lease` |  |
| [Maintenance](modules/maintenance/source/definition.ts) | `@enbox/modules/maintenance` | `item/plan`, `item/service` |  |
| [Pet Care](modules/pet-care/source/definition.ts) | `@enbox/modules/pet-care` | `pet`, `pet/care`, `pet/vetRecord` | `pet/editor`, `pet/viewer` |
| [Vehicles](modules/vehicles/source/definition.ts) | `@enbox/modules/vehicles` | `item/vehicle`, `item/vehicle/registration`, `item/vehicle/odometer`, `item/vehicle/energy` |  |
| [Warranties](modules/warranties/source/definition.ts) | `@enbox/modules/warranties` | `item/warranty`, `item/warranty/claim` |  |

### Money

| Module | Import subpath | Records | Roles |
| --- | --- | --- | --- |
| [Bills](modules/bills/source/definition.ts) | `@enbox/modules/bills` | `bill`, `bill/payment` |  |
| [Budgets](modules/budgets/source/definition.ts) | `@enbox/modules/budgets` | `budget`, `budget/allocation` | `budget/editor`, `budget/viewer` |
| [Debts and Loans](modules/debts-loans/source/definition.ts) | `@enbox/modules/debts-loans` | `loan`, `loan/repayment` |  |
| [Expenses](modules/expenses/source/definition.ts) | `@enbox/modules/expenses` | `expense` |  |
| [Financial Accounts](modules/financial-accounts/source/definition.ts) | `@enbox/modules/financial-accounts` | `account` |  |
| [Income](modules/income/source/definition.ts) | `@enbox/modules/income` | `stream`, `stream/payment`, `taxFiling` |  |
| [Insurance](modules/insurance/source/definition.ts) | `@enbox/modules/insurance` | `policy`, `policy/subject`, `policy/claim` |  |
| [Investment Holdings](modules/investment-holdings/source/definition.ts) | `@enbox/modules/investment-holdings` | `account/position`, `account/position/lot`, `account/position/trade` |  |
| [Receipts](modules/receipts/source/definition.ts) | `@enbox/modules/receipts` | `receipt`, `receipt/item`, `receipt/extraction` |  |
| [Shared Expenses](modules/shared-expenses/source/definition.ts) | `@enbox/modules/shared-expenses` | `group`, `group/expense`, `group/settlement` | `group/editor`, `group/viewer` |
| [Stock Watchlists](modules/stock-watchlists/source/definition.ts) | `@enbox/modules/stock-watchlists` | `watchlist`, `watchlist/stock`, `watchlist/stock/note` | `watchlist/editor`, `watchlist/viewer` |
| [Subscriptions](modules/subscriptions/source/definition.ts) | `@enbox/modules/subscriptions` | `subscription`, `subscription/change` |  |
| [Transactions](modules/transactions/source/definition.ts) | `@enbox/modules/transactions` | `account/transaction` |  |

### Notes and media

| Module | Import subpath | Records | Roles |
| --- | --- | --- | --- |
| [Bookmarks](modules/bookmarks/source/definition.ts) | `@enbox/modules/bookmarks` | `bookmark`, `folder`, `folder/entry` | `bookmark/editor`, `bookmark/viewer`, `folder/editor`, `folder/viewer` |
| [Journal](modules/journal/source/definition.ts) | `@enbox/modules/journal` | `entry` |  |
| [Media Library](modules/media-library/source/definition.ts) | `@enbox/modules/media-library` | `work`, `work/activity`, `work/annotation`, `series`, `series/episode`, `series/episode/activity`, `series/episode/annotation`, `series/annotation` |  |
| [Notebook](modules/notebook/source/definition.ts) | `@enbox/modules/notebook` | `notebook`, `notebook/page`, `notebook/page/delta`, `notebook/page/attachment` | `notebook/page/admin`, `notebook/page/editor`, `notebook/page/viewer` |

### People and identity

| Module | Import subpath | Records | Roles |
| --- | --- | --- | --- |
| [Contacts](modules/contacts/source/definition.ts) | `@enbox/modules/contacts` | `contact`, `contact/endpoint`, `contact/interaction`, `group`, `group/entry` |  |
| [Documents](modules/documents/source/definition.ts) | `@enbox/modules/documents` | `document`, `document/amendment` | `document/editor`, `document/viewer` |
| [Identity Documents](modules/identity-documents/source/definition.ts) | `@enbox/modules/identity-documents` | `document`, `document/extraction`, `document/review` |  |
| [Online Accounts](modules/online-accounts/source/definition.ts) | `@enbox/modules/online-accounts` | `account`, `account/identityLink` |  |
| [Preferences](modules/preferences/source/definition.ts) | `@enbox/modules/preferences` | `theme`, `locale`, `privacy`, `notification`, `accessibility`, `food`, `travel`, `communication` |  |
| [Profiles](modules/profile/source/definition.ts) | `@enbox/modules/profile` | `profile`, `profile/link`, `profile/avatar`, `profile/hero` |  |

### Plans and tasks

| Module | Import subpath | Records | Roles |
| --- | --- | --- | --- |
| [Events](modules/events/source/definition.ts) | `@enbox/modules/events` | `event`, `event/exception`, `event/response`, `state` | `event/editor`, `event/viewer`, `event/attendee` |
| [Goals](modules/goals/source/definition.ts) | `@enbox/modules/goals` | `goal`, `goal/progress` |  |
| [Habits](modules/habits/source/definition.ts) | `@enbox/modules/habits` | `habit`, `habit/checkIn` |  |
| [Personal Projects](modules/personal-projects/source/definition.ts) | `@enbox/modules/personal-projects` | `project`, `project/milestone` | `project/editor`, `project/viewer` |
| [Tasks](modules/tasks/source/definition.ts) | `@enbox/modules/tasks` | `task`, `task/checklistItem`, `state` | `task/editor`, `task/viewer` |

### Platform

| Module | Import subpath | Records | Roles |
| --- | --- | --- | --- |
| [Collaboration](modules/collaboration/source/definition.ts) | `@enbox/modules/collaboration` | `space` | `space/admin`, `space/editor`, `space/viewer` |
| [Connect](modules/connect/source/definition.ts) | `@enbox/modules/connect` | `wallet` |  |
| [Conversations](modules/conversations/source/definition.ts) | `@enbox/modules/conversations` | `conversation`, `conversation/message`, `conversation/message/reaction`, `state` | `conversation/editor`, `conversation/viewer` |
| [Credentials](modules/credentials/source/definition.ts) | `@enbox/modules/credentials` | `credential`, `credential/artifact`, `credential/verification`, `presentation` |  |
| [Files](modules/files/source/definition.ts) | `@enbox/modules/files` | `file`, `file/content` | `file/editor`, `file/viewer` |
| [Notebook Realtime](modules/notebook-realtime/source/definition.ts) | `@enbox/modules/notebook-realtime` | `page/live`, `page/live/session` |  |
| [Relationships](modules/relationships/source/definition.ts) | `@enbox/modules/relationships` | `follow`, `connection`, `restriction` |  |

### Travel

| Module | Import subpath | Records | Roles |
| --- | --- | --- | --- |
| [Cards and Passes](modules/cards-passes/source/definition.ts) | `@enbox/modules/cards-passes` | `pass` |  |
| [Places](modules/places/source/definition.ts) | `@enbox/modules/places` | `place` | `place/editor`, `place/viewer` |
| [Reservations](modules/reservations/source/definition.ts) | `@enbox/modules/reservations` | `reservation`, `reservation/change` |  |
| [Trips](modules/trips/source/definition.ts) | `@enbox/modules/trips` | `trip`, `trip/item` | `trip/editor`, `trip/viewer` |

### Work and learning

| Module | Import subpath | Records | Roles |
| --- | --- | --- | --- |
| [Career History](modules/career-history/source/definition.ts) | `@enbox/modules/career-history` | `work`, `education` |  |

<!-- module-library:end -->

## Discovery and raw artifacts

```ts
import { getModuleCatalogEntry, searchModuleCatalog } from '@enbox/modules/catalog';

const matches = searchModuleCatalog('groceries');
const entry = getModuleCatalogEntry('groceries');
// entry.definition: complete authored ModuleDefinition
// entry.records: actual local paths, payload schemas, formats, and policies
// entry.examples: structured examples for every path (including required tags)
// entry.capture: identity matching, excluded concepts, and write workflow
```

Discovery searches metadata, not personal records. Loading a catalog entry does
not grant permission or write data. An AI can inspect the actual schema, match an
existing record, validate a proposed value, and apply the user's save policy.
Facts, intentions, corrections, and hypothetical statements must remain distinct.
Each entry's `capture` contract explains identity matching, excluded neighboring
concepts, and its write workflow. This guidance confers no authority; actual
access still comes from the selected context, role, and grants.

Raw artifacts are also public package subpaths:

```ts
import definition from '@enbox/modules/artifacts/groceries/definition.json' with { type: 'json' };
import schema from '@enbox/modules/artifacts/groceries/schemas/item.json' with { type: 'json' };
```

`@enbox/modules/artifacts/index.json` lists individual artifact locations. Each
module's `catalog.json` names its definition, schemas, actual paths, dependencies,
and examples. No aggregate file is the sole source of module definitions.

## Composition

Warranties, Maintenance, Vehicles, and Devices attach local children to a
Belongings `item`. Transactions and Investment Holdings attach independently to a Financial Accounts
`account`. Notebook Realtime
attaches live collaboration records to a Notebook `notebook/page`.

```ts
import { BelongingsModule } from '@enbox/modules/belongings';
import { WarrantiesModule } from '@enbox/modules/warranties';

const item = await enbox.using(BelongingsModule).records.create('item', {
  data: { name: 'Washing machine', state: 'owned' },
});
await enbox.using(WarrantiesModule).records.create('item/warranty', {
  parentContextId: item.contextId,
  data: { provider: 'Example Appliances', expiresOn: '2029-01-15' },
});
```

The base item remains owned by Belongings; the warranty belongs to Warranties.
`item` is a virtual attachment in the consumer and cannot be created or queried
as a consumer record. Dependencies are supplied by the typed artifact and
installed in provider order. Reads, queries, and observations stay scoped to the
owning module. See [module composition](../../docs/MODULE-COMPOSITION.md).

Composition attaches new owned children; it does not copy or override a provider's
definition. A consumer declares `uses`, attaches with a DWN structure reference
such as `$ref: "notebook:notebook/page"`, and explicitly authorizes provider roles
such as `notebook:notebook/page/editor`. Provider roles retain their original
context scope. A role on one page does not grant access to a sibling page or its
realtime records.

Bookmarks, document scans, purchase evidence, and presentation credentials use
payload links when the target's identity and lifecycle are independent. A link
with an omitted `tenantDid` is relative to the DID owning the referring record,
including when another user reads a replica. Copying a relative link to another
owner requires preserving or explicitly rebinding that meaning.

## Access, encryption, and lifecycle

Personal content paths require DWN encryption. They are owner-only unless
explicit role actions or delegated grants authorize another principal. Public
Profile/Connect behavior and the existing owner-only plaintext preference paths
are retained; privacy and the new preference profiles are encrypted.

Shared modules declare contextual `editor` and `viewer` roles. The owner issues
role records with the member's DID in the record descriptor's `recipient`, an
empty `{}` payload, and the direct parent's `contextId`. Membership records are
immutable and the recipient can read or remove their own assignment. Each data
path's action list specifies the member's powers. `update`, `delete`, and `prune`
require authorship; `co-update`, `co-delete`, and `co-prune` can affect another
author's records when an applicable action rule permits it. The
`who: "recipient", can: ["co-delete"]` rule on a role record permits only its
recipient to leave that assignment, without invoking `moduleRole`. It does not
let viewers remove other viewers. The owner may revoke any assignment.

Viewers cannot create or change shared content. Events uses a distinct `attendee`
role for author-managed RSVP responses. Editors can jointly edit shared list
state, such as grocery items, but authored contributions and immutable history
do not grant deletion of other writers' records. Parent contexts do not grant
pruning that would bypass those protections. Shared Expenses keeps the group
roster owner-managed and each expense author-managed. Individual module guides
and `entry.records[].actions` expose every path's additional authority.

Notebook Realtime sessions intentionally store plaintext ephemeral public peer
keys so members can authenticate live writers. They never contain private keys.

For managed invitations and following, use the optional
[`@enbox/contexts`](https://github.com/enboxorg/enbox-contexts) companion API.
A structural dependency does not implicitly grant provider-data access, and a
payload link never transfers its target's permissions.

`published` controls discovery of the definition, not publication of records.
Selected encrypted modules declare `$publishable: true` (and optional
`$publicAudience` direct encrypted children) so the owner — or an authorized
delegate — can selectively publish and withdraw individual encrypted records
with a single `published: true` / `false` toggle without re-encrypting child
payloads; unpublished records remain private and encrypted by default.
Private information belongs in encrypted payloads, not unencrypted tags. The
Preferences notification path retains its required `channel` tag, supplied in
its example.

Immutable records cannot be updated, including by the owner. Deletion still
follows the action rules. `$recordLimit` provides a deterministic visible
population; it does not guarantee that competing creates are rejected. Pruning
follows structural children across modules, while linked records remain
independent. Root sharing contexts remain under owner lifecycle control.

## Data conventions

- Money is `{ amount: string, currency: string }`. Decimal strings preserve the
  supplied amount; transaction direction is explicit instead of inferred from a
  floating-point sign. Currency conversion and reconciliation are application work.
- Quantities include an explicit decimal string and unit. Missing quantities stay
  absent rather than silently becoming zero or one.
- Dates use `YYYY-MM-DD`; instants use validated RFC 3339 date-time strings. Source
  time and user timezone matter when resolving relative chat expressions.
- JSON objects reject unknown fields, invalid enum values, malformed dates/URLs,
  and other declared constraints on both encode and decode. Codecs do not coerce
  types, insert defaults, or strip invalid fields.
- JSON Schemas are bundled Draft-07 documents with local references. A reference
  such as `#/definitions/fileRecordReference` correctly resolves inside the same
  schema document. The document's `$id` and DWN type's `schema` are full URI
  identities; the local fragment need not become a full URL. These schema
  references are independent of DWN composition references such as
  `notebook:notebook/page`. See [JSON Schema reference resolution](https://json-schema.org/understanding-json-schema/structuring).
- Profile retains its wallet-pinned definition and plain JSON/blob codecs from
  `@enbox/modules@0.2.124`; existing public profiles and links may contain extension fields.
- For the other modules, JSON payload validation runs in the codecs. The DWN enforces descriptor schema
  identity, formats, size, encryption, lifecycle, and authorization; it cannot
  inspect encrypted JSON to validate payload fields. A record link's syntax does
  not prove that its target exists, has the expected parent/type, or is readable.
- Source metadata is provenance information, not an authorization grant or proof
  that an assertion is true. Financial totals, references to other records, and
  clinical interpretations need their application's appropriate reconciliation.
- Tasks and Events store alert preferences, including private state for shared
  records. Applications schedule/deliver alerts; installing a module does not run
  a scheduler.

## Notebook interoperability

Notebook and Notebook Realtime preserve the [notesd](https://github.com/enboxorg/notesd/blob/377645c881b0d1a86710130957cc5d583b249c8f/src/features/notebooks/module.ts)
schema identities, paths, size limits, actions, and binary representations
alongside its [realtime extension](https://github.com/enboxorg/notesd/blob/377645c881b0d1a86710130957cc5d583b249c8f/src/features/notebooks/realtime-module.ts),
and enable `$publishable: true` with `$publicAudience: ['delta', 'attachment']`
on `notebook/page` so owners can selectively publish individual pages and their
CRDT deltas and attachments.
The owner manages notebook and page metadata. Editors append immutable
`@enbox/crdt` yjs1 frames; administrators can also squash the log. Page members
can inspect writer assignments, while the viewer roster remains private.

Page attachments use `recordCodecs.fileEnvelope({ formatId: 'notesd',
maxContentBytes: 50_000_000 })`: filename, MIME type, and bytes are encrypted
together. The attachment schema URI identifies this binary contract; there is
no JSON Schema for its bytes. The catalog's `codec` metadata and `file-envelope`
examples describe the representation. Delta examples contain real CRDT frames,
which applications materialize into text with `@enbox/crdt`.

Realtime imports the existing page and its roles. The owner advertises the live
session; editors and administrators create and delete their own session records.
Installing this extension adds no page-writing or membership-management powers.

## Identity documents and credentials

Identity Documents stores document-specific fields, scan references, extraction
results, and review/correction history. Front/back or replacement scans can refer
to independent Files records. OCR execution is an application integration; the
module provides its structured storage contract.

Credentials preserves native issuer-secured bytes in immutable artifact records
and separates them from editable local metadata. Verification records identify
which artifact was checked and when. Presentations can reference multiple
credentials and record requested/approved disclosures. The bundled credential
example is a signed, self-issued demonstration, not a government assertion.

Payload/schema validation does not perform issuer-signature verification, establish
holder binding, or certify extracted ID fields. Credential verification and
presentation integrations must evaluate the native artifact, its status, issuer
policy, holder binding, and request context. Selective disclosure depends on the
credential's securing format. Private signing keys remain in the agent's key
management boundary, not account/device/credential metadata fields.

## Reusable authoring and functional examples

Use `@enbox/modules/authoring` for reusable source while publishing complete,
concrete contracts:

- `roleDefinition(path, options)` emits immutable empty membership assignments.
  Recipients can leave their own role. Owner-only issuance/revocation is the
  default; roster readers and any other issuers/revokers are explicit options.
- `attachModuleDefinition(options)` selects one concrete source root, substitutes
  explicit provider-role bindings, rebinds local actor paths, and excludes local
  memberships and private sibling state. Root creation/deletion actions are
  supplied explicitly. Conflicting aliases, unknown roles, dependency cycles,
  and invalid ancestry fail validation.
- `addModuleAttachment(options)` adds a second location for an owned
  payload under a provider context when an application composes a shared
  `Collaboration` space. Standard shareable catalog modules use inline contextual
  `$role` assignments (`editor` / `viewer`) directly on their root records so
  every module keeps a single canonical path hierarchy. Applications that want
  shared multi-module household spaces can compose `CollaborationModule` via
  `addModuleAttachment` / `attachModuleDefinition` and `@enbox/contexts`.
- `realtimeDefinition(options)` binds the owner-managed advertisement and
  writer-owned sessions to an explicit provider, parent path, and ordered role set.
  Notebook Realtime uses it while preserving the notesd wire definition exactly.
- `bundleSchema(source, sharedSchemas)` expands registered value contracts into
  local Draft-07 definitions. Local aliases remain stable; unknown references,
  contract overrides, naming collisions and cycles are rejected.

These are authoring helpers. Run codegen to obtain literal-preserving typed
module exports, then have applications import the published standard module.
A template does not make independently chosen module URIs share records.

```ts
import { roleDefinition, bundleSchema, sharedSchemas } from '@enbox/modules/authoring';

const viewer = roleDefinition('document/viewer');
const schema = bundleSchema({
  $id: 'https://example.com/schemas/item/v1',
  type: 'object',
  additionalProperties: false,
  properties: {
    price: { $ref: 'https://enbox.id/schemas/common/money/v1' },
  },
}, sharedSchemas);
```

The [executable application examples](examples/README.md) exercise household,
notebook, and portfolio workflows. The household adds `@enbox/contexts` through
its existing `defineContextModule` API; no invitation or follow-journal paths
are hidden inside the domain definitions. A space admin can maintain metadata
and moderate feature content as explicitly authorized; the owner manages the
membership roster and space pruning.

Device manufacturer, model, serial number and ownership state belong to the
parent Belongings item. Devices keeps operational state and dated configuration
snapshots; all asset repairs use Maintenance. Vehicles likewise reads common
manufacturer/model identity from Belongings. Financial Accounts owns the account
identity used by both Transactions and Investment Holdings.

## Development

Author each module in its own `modules/<id>/source/definition.ts` and
`source/schemas/*.json`, alongside its slim `catalog.json` and `examples.json`.
A source module may export a `schemas` map to reuse another module's source
schemas. Common value schemas live in
`src/schema-values/` and are exported at `@enbox/modules/schemas/*.json`.

Generation (`bun run generate`, run automatically by `build` and `test:node`)
emits the gitignored TypeScript modules under `src/generated/` and the packaged
`definition.json`, self-contained `schemas/*.json`, materialized `catalog.json`,
`README.md`, and `index.json` artifacts under `dist/artifacts/`. Edit authoring
inputs rather than generated artifacts. Record paths use the DWN's alphabetic
segments (including camelCase); schema filenames use kebab-case.

From a monorepo checkout, build workspace prerequisites, then:

```bash
cd packages/modules
bun run generate
bun run build
bun run test:node
```

Generation uses `@enbox/module-codegen` to produce literal typed definitions,
CSP-safe standalone validators, and codecs in `src/generated/`, along with
individual entrypoints and documentation. `bun run check:generated` verifies
freshness without changing repository artifacts. Shared schema URIs resolve
only against the supplied local registry; generation never fetches arbitrary URLs. Schema examples, invalid payloads, type contracts,
real encrypted DWN round-trips, authorization, and composition/lifecycle behavior
are exercised by the test suite.

The build-time generator uses the workspace codegen source; adding a direct
codegen package dependency here would introduce a workspace cycle through its
browser development dependency. Runtime consumers need neither the generator,
Ajv, Prettier, nor a runtime schema compiler.

Releasable changes use a patch changeset. The existing release workflow publishes
`@enbox/modules`; a hosted directory can consume the packaged individual catalog
artifacts. Publishing to npm does not automatically register an unrelated hosted
service.

## Profile reader

`createProfileReader` remains available from the package root and
`@enbox/modules/profile-reader` for reading public profile data through connected
or anonymous Enbox record surfaces.

## License

Apache-2.0
