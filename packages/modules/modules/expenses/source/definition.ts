import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/expenses/v1',
  published : true,
  metadata  : {
    title         : 'Expenses',
    description   : 'Money the user says they spent: amount, day, category and merchant.',
    agentGuidance : 'Record each reported spend with its amount, day and category; link a receipt or posted transaction when one exists. Match the amount, day and description; a repeated statement of the same spend is not a second expense. Use Expenses for spending the user reports. An amount still owed is a Bill, a planned limit is a Budget allocation, and rows from a bank or card statement belong to Transactions under that account. Default the day to today. Out of scope: A bill that is still owed, a planned budget limit, or a statement row imported for a specific account.',
  },
  types: {
    expense: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/expenses/v1/schemas/expense',
    },
  },
  structure: {
    expense: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
