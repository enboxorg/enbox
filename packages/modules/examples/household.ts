import type { Enbox } from '@enbox/api';

import { defineApplicationManifest } from '@enbox/api';

import { GroceriesModule } from '../src/generated/groceries.js';
import { MealPlansModule } from '../src/generated/meal-plans.js';
import { TasksModule } from '../src/generated/tasks.js';

/** Register this manifest before connecting the application. */
export const householdApplication = defineApplicationManifest({
  modules: [GroceriesModule, MealPlansModule, TasksModule],
});

/** A household setup reused by shopping, meal-planning, and task clients using inline contextual roles. */
export async function createHousehold(
  enbox: Enbox,
  name: string,
): Promise<{
  listId: string;
  listContextId: string;
  itemId: string;
  planId: string;
  taskId: string;
}> {
  const list = await enbox.using(GroceriesModule).records.create('list', {
    data: { name: `${name} groceries` },
  });
  const item = await enbox.using(GroceriesModule).records.create('list/item', {
    parentContextId : list.contextId,
    data            : { name: 'Oat milk', state: 'needed', quantity: { value: '2', unit: 'carton' } },
  });
  const plan = await enbox.using(MealPlansModule).records.create('plan', {
    data: { name: `${name} this week` },
  });
  const task = await enbox.using(TasksModule).records.create('task', {
    data: { title: 'Water the garden', state: 'todo' },
  });
  return {
    listId        : list.id,
    listContextId : list.contextId!,
    itemId        : item.id,
    planId        : plan.id,
    taskId        : task.id,
  };
}
