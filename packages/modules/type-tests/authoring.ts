import type { Enbox } from '@enbox/api';

import moneySchema from '@enbox/modules/schemas/money.json' with { type: 'json' };
import { bundleSchema, roleDefinition, sharedSchemas } from '@enbox/modules/authoring';
import {
  CollaborationModule,
  DevicesModule,
  DocumentsModule,
  FinancialAccountsModule,
  GroceriesModule,
  IncomeModule,
  TasksModule,
  TransactionsModule,
} from '@enbox/modules';
import { defineModule, recordCodecs } from '@enbox/api';

declare const enbox: Enbox;
const local = defineModule({
  definition: {
    module    : 'https://example.org/role-helper/v1',
    published : true,
    types     : { document: { dataFormats: ['application/json'] }, viewer: { dataFormats: ['application/json'] } },
    structure : { document: { viewer: roleDefinition('document/viewer') } },
  },
  codecs: { document: recordCodecs.json<{ title: string }>(), viewer: recordCodecs.json<Record<string, never>>() },
});
enbox.using(local).records.create('document/viewer', { parentContextId: 'document', recipient: 'did:example:reader', data: {} });
// @ts-expect-error the helper does not invent a new editor path.
enbox.using(local).records.create('document/editor', { parentContextId: 'document', data: {} });

const bundled = bundleSchema({ properties: { amount: { $ref: moneySchema.$id } } }, sharedSchemas);
void bundled;
enbox.using(FinancialAccountsModule).records.create('account', { data: { name: 'Brokerage', kind: 'investment' } });
// @ts-expect-error Transactions does not own the account attachment.
enbox.using(TransactionsModule).records.create('account', { data: { name: 'Duplicate', kind: 'bank' } });
enbox
  .using(GroceriesModule)
  .records.create('list/item', { parentContextId: 'list', data: { name: 'Milk', state: 'needed' } });
// @ts-expect-error standard Groceries uses inline list roles rather than a duplicated space hierarchy.
enbox.using(GroceriesModule).records.create('space/list', { parentContextId: 'space', data: { name: 'Wrong hierarchy' } });
// @ts-expect-error personal state does not expose an editor role.
enbox.using(TasksModule).records.create('state/editor', { parentContextId: 'state', data: {} });
enbox.using(DocumentsModule).records.create('document/amendment', {
  parentContextId : 'document',
  data            : { title: 'Extension', kind: 'renewal' },
});
enbox.using(IncomeModule).records.create('stream/payment', {
  parentContextId : 'stream',
  data            : { receivedOn: '2026-01-31', grossAmount: { amount: '5000', currency: 'USD' } },
});
enbox.using(CollaborationModule).records.create('space/editor', { parentContextId: 'space', recipient: 'did:example:member', data: {} });
// @ts-expect-error device repairs belong to Maintenance.
enbox.using(DevicesModule).records.create('item/device/service', { parentContextId: 'item/device', data: {} });
enbox
  .using(DevicesModule)
  // @ts-expect-error device identity fields remain on Belongings.
  .records.create('item/device', { parentContextId: 'item', data: { kind: 'computer', model: 'Duplicated model' } });
