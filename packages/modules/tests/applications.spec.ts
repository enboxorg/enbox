import type { EnboxTestContext } from '@enbox/api/testing';

import { BelongingsModule } from '../src/generated/belongings.js';
import { createEnboxTestContext } from '@enbox/api/testing';
import { createHousehold } from '../examples/household.js';
import { createYjs1Doc } from '@enbox/crdt/yjs1';
import { defineApplicationManifest } from '@enbox/api';
import { DocumentsModule } from '../src/generated/documents.js';
import { Enbox } from '@enbox/api';
import { FilesModule } from '../src/generated/files.js';
import { FinancialAccountsModule } from '../src/generated/financial-accounts.js';
import { IncomeModule } from '../src/generated/income.js';
import { InvestmentHoldingsModule } from '../src/generated/investment-holdings.js';
import { MaintenanceModule } from '../src/generated/maintenance.js';
import { NotebookModule } from '../src/generated/notebook.js';
import { TransactionsModule } from '../src/generated/transactions.js';
import { createNotebookPage, notebookApplication } from '../examples/notebook.js';
import { createPortfolio, portfolioApplication } from '../examples/portfolio.js';
import { describe, expect, it } from 'bun:test';
import { DevicesCodecs, DevicesModule } from '../src/generated/devices.js';
import { GroceriesDefinition, GroceriesModule } from '../src/generated/groceries.js';
import { listHouseholdShoppingItems, managedHouseholdApplication } from '../examples/household-contexts.js';
import { resolveModuleContextRoles, resolveModuleGraph } from '@enbox/dwn-sdk-js';

async function usingApplication(
  application: Parameters<typeof createEnboxTestContext>[0]['application'],
  run: (context: EnboxTestContext) => Promise<void>,
): Promise<void> {
  const context = await createEnboxTestContext({ application });
  try {
    await run(context);
  } finally {
    await context.close();
  }
}

describe('functional module applications', () => {
  it('links documents and income records to files without duplicating payloads or cascading deletes across links', async () => {
    const application = defineApplicationManifest({ modules: [DocumentsModule, IncomeModule, FilesModule] });
    await usingApplication(application, async ({ enbox }): Promise<void> => {
      const file = await enbox.using(FilesModule).records.create('file', {
        data: { name: 'msa-2026.pdf', mediaType: 'application/pdf' },
      });
      const contract = await enbox.using(DocumentsModule).records.create('document', {
        data: {
          title : 'Consulting Services Agreement',
          kind  : 'contract',
          state : 'active',
          files : [{ recordId: file.id, moduleUri: FilesModule.definition.module }],
        },
      });
      const amendment = await enbox.using(DocumentsModule).records.create('document/amendment', {
        parentContextId : contract.contextId,
        data            : { title: '2027 Renewal', kind: 'renewal', effectiveOn: '2027-01-15' },
      });
      const stream = await enbox.using(IncomeModule).records.create('stream', {
        data: {
          name      : 'Northwind Retainer',
          kind      : 'freelance',
          state     : 'active',
          documents : [{ recordId: contract.id, moduleUri: DocumentsModule.definition.module }],
        },
      });
      const payment = await enbox.using(IncomeModule).records.create('stream/payment', {
        parentContextId : stream.contextId,
        data            : { receivedOn: '2026-02-01', grossAmount: { amount: '5000', currency: 'USD' } },
      });
      expect((await amendment.value()).kind).toBe('renewal');
      expect((await payment.value()).grossAmount.amount).toBe('5000');
      await contract.delete({ prune: true });
      expect(await enbox.using(FilesModule).records.read('file', file.id)).toBeDefined();
    });
  }, 30_000);

  it('lets independent household clients share the same list records and canonical payload contract', async () => {
    await usingApplication(managedHouseholdApplication, async ({ enbox, session }): Promise<void> => {
      const created = await createHousehold(enbox, 'Home');
      expect(await listHouseholdShoppingItems(enbox, created.listContextId)).toEqual([created.itemId]);
      const otherClient = Enbox.fromSession(session);
      try {
        const item = await otherClient.using(GroceriesModule).records.read('list/item', created.itemId);
        expect((await item!.value()).name).toBe('Oat milk');
        await item!.update({ data: { name: 'Oat milk', state: 'purchased' } });
        expect((await (await enbox.using(GroceriesModule).records.read('list/item', created.itemId))!.value()).state).toBe(
          'purchased',
        );
        const graph = resolveModuleGraph(GroceriesDefinition, (): undefined => undefined, { requireKeyAgreement: false });
        expect(resolveModuleContextRoles(graph, 'list')).toEqual(['list/editor', 'list/viewer']);
      } finally {
        otherClient.close();
      }
    });
  }, 30_000);

  it('uses one account for holdings and optional ledger entries without creating duplicate account identities', async () => {
    await usingApplication(portfolioApplication, async ({ enbox }): Promise<void> => {
      const portfolio = await createPortfolio(enbox, '2026-11-16T12:00:00Z');
      expect((await enbox.dwn.modules.query({ filter: { module: TransactionsModule.definition.module } })).modules).toHaveLength(0);
      await enbox.using(TransactionsModule).ensureReady('account/transaction');
      const transaction = await enbox.using(TransactionsModule).records.create('account/transaction', {
        parentContextId : portfolio.accountContextId,
        data            : { kind: 'expense', amount: { amount: '100', currency: 'USD' }, occurredAt: '2026-11-16T12:00:00Z' },
      });
      expect(transaction.contextId!.startsWith(portfolio.accountContextId + '/')).toBe(true);
      const position = await enbox.using(InvestmentHoldingsModule).records.read('account/position', portfolio.positionId);
      expect((await position!.value()).quantity).toBe('10.5');
      expect((await enbox.using(FinancialAccountsModule).records.query('account')).records).toHaveLength(1);
    });
  }, 30_000);

  it('uses the canonical notebook representation across note-taking clients', async () => {
    await usingApplication(notebookApplication, async ({ enbox }): Promise<void> => {
      const saved = await createNotebookPage(enbox, 'One note, shared across applications.');
      const record = await enbox.using(NotebookModule).records.read('notebook/page/delta', saved.deltaId);
      const document = createYjs1Doc();
      try {
        document.applyDurable(await record!.value(), { recordId: record!.id });
        expect(document.getText()).toBe('One note, shared across applications.');
      } finally {
        document.destroy();
      }
    });
  }, 30_000);

  it('keeps device identity on Belongings and records repairs once through Maintenance', async () => {
    const application = defineApplicationManifest({ modules: [DevicesModule, MaintenanceModule] });
    await usingApplication(application, async ({ enbox }): Promise<void> => {
      const item = await enbox.using(BelongingsModule).records.create('item', {
        data: { name: 'Laptop', state: 'owned', manufacturer: 'Example', model: 'Portable', serialNumber: 'ABC123' },
      });
      const device = await enbox.using(DevicesModule).records.create('item/device', {
        parentContextId : item.contextId,
        data            : { kind: 'computer', operatingState: 'active' },
      });
      const service = await enbox.using(MaintenanceModule).records.create('item/service', {
        parentContextId : item.contextId,
        data            : { description: 'Replaced battery', performedAt: '2026-11-16T12:00:00Z' },
      });
      expect(device.contextId!.split('/')[0]).toBe(service.contextId!.split('/')[0]);
      expect(() => DevicesCodecs.device.encode({ kind: 'computer', model: 'A second identity' } as never)).toThrow();
      expect(DevicesModule.definition.types).not.toHaveProperty('service');
    });
  }, 30_000);
});
