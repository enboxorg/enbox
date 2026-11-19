import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/expenses/v1',
  published : true,
  types     : {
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
