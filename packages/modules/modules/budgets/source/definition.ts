import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/budgets/v1',
  published : true,
  metadata  : {
    title         : 'Budgets',
    description   : 'Planned spending limits per category, repeating monthly or for a fixed period. Actual spending goes to Expenses.',
    agentGuidance : 'Maintain planned limits; reconcile actual spending from linked accounts and ledger records. Match the selected budget period and currency. Default to a monthly repeating budget in the user’s currency rather than asking. A single limit is the budget’s own limit; several category limits are allocations. A bill names a separate obligation, and spending already done goes to Expenses. Select the existing budget, or create a monthly one first. A limit alone records no payment; actual spending goes to Expenses. Out of scope: Recorded spending that belongs in Transactions.',
  },
  types: {
    budget: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/budgets/v1/schemas/budget',
    },
    allocation: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/budgets/v1/schemas/allocation',
    },
    editor: {
      schema             : 'https://enbox.id/modules/budgets/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/budgets/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    budget: {
      $size: {
        max: 1048576,
      },
      $actions: [
        {
          role : 'budget/editor',
          can  : ['read', 'co-update'],
        },
        {
          role : 'budget/viewer',
          can  : ['read'],
        },
      ],
      allocation: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'budget/editor',
            can  : ['create', 'read', 'co-update', 'co-delete'],
          },
          {
            role : 'budget/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('budget/editor'),
      viewer : roleDefinition('budget/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
