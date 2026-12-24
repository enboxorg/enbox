import type { Enbox } from '@enbox/api';
import type { EnboxHost } from '@enbox/contexts';

import { defineApplicationManifest } from '@enbox/api';
import { GroceriesModule } from '../src/generated/groceries.js';
import { householdApplication } from './household.js';
import { bindContexts, defineContextModule } from '@enbox/contexts';

/** Reuse the existing companion directly on any inline-role module; domain definitions do not invent invitations or follow journals. */
export const GroceryListContextsModule = defineContextModule(GroceriesModule);
export const managedHouseholdApplication = defineApplicationManifest({
  modules: [...householdApplication.modules, GroceryListContextsModule],
});

/** An independent shopping client opens the shared grocery list context directly. */
export async function listHouseholdShoppingItems(enbox: Enbox, listContextId: string): Promise<string[]> {
  // TODO(@enbox/contexts): remove cast once @enbox/contexts updates host-types.d.ts
  // to include `$publicAudience` (`readonly string[]`) in `ModuleRuleSetValue`.
  const contexts = bindContexts(enbox as unknown as EnboxHost, GroceryListContextsModule);
  const list = await contexts.open('list', listContextId);
  const items = await list.records.query('list/item');
  return items.records.map((record): string => record.id);
}
