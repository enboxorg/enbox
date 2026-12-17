import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/transactions/v1',
  published : true,
  metadata  : {
    title         : 'Transactions',
    description   : 'Actual ledger movements on a specified financial account.',
    agentGuidance : 'Record actual ledger facts and link supporting receipts; do not create a second account identity. Match the Financial Accounts parent and imported transaction identifier or selected ledger entry. Use the selected account and original statement evidence. Spending the user simply reports goes to Expenses; a spending target or quote is not a posted charge. Out of scope: A bill, budget target, wishlist interest or position snapshot as a completed movement of money.',
  },
  types: {
    transaction: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/transactions/v1/schemas/transaction',
    },
  },
  structure: {
    account: {
      $ref        : 'accounts:account',
      transaction : {
        $size: {
          max: 1048576,
        },
      },
    },
  },
  uses: {
    accounts: 'https://enbox.id/modules/financial-accounts/v1',
  },
} as const satisfies ModuleDefinition;
