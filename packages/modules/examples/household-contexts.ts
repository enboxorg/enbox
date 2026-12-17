import type { Enbox } from '@enbox/api';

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
  const contexts = bindContexts(enbox, GroceryListContextsModule);
  const list = await contexts.open('list', listContextId);
  const items = await list.records.query('list/item');
  return items.records.map((record): string => record.id);
}
