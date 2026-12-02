import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/bills/v1',
  published : true,
  metadata  : {
    title         : 'Bills',
    description   : 'A payable obligation with a payee, amount or due date.',
    agentGuidance : 'Record the obligation, then payment evidence; link actual ledger movements. Match the issuer and bill instance or selected record ID. An amount owed to a payee, such as rent, a utility or a loan payment, is a bill; give recurring ones a recurrence. Money already spent goes to Expenses, a planned limit for a category is a Budget allocation, and a cancellable service plan is a Subscription. Out of scope: A payment already represented as a ledger transaction without a bill obligation.',
  },
  types: {
    bill: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/bills/v1/schemas/bill',
    },
    payment: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/bills/v1/schemas/payment',
    },
  },
  structure: {
    bill: {
      $size: {
        max: 1048576,
      },
      payment: {
        $size: {
          max: 1048576,
        },
        $immutable: true,
      },
    },
  },
} as const satisfies ModuleDefinition;
