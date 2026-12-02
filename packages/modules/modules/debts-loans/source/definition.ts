import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/debts-loans/v1',
  published : true,
  metadata  : {
    title         : 'Debts and Loans',
    description   : 'Individual borrowing and lending agreements, repayment terms and actual repayments.',
    agentGuidance : 'Maintain terms and repayment evidence, linking actual transactions. Match the agreement and counterparties; similar amounts do not identify the same loan. The agreement describes who owes whom. A ledger movement requires independent account details. Select the loan; link a known transaction when appropriate. Distinguish money received from an instalment that is only due. Out of scope: Treating a planned repayment as a completed transfer.',
  },
  types: {
    loan: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/debts-loans/v1/schemas/loan',
    },
    repayment: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/debts-loans/v1/schemas/repayment',
    },
  },
  structure: {
    loan: {
      $size: {
        max: 1048576,
      },
      repayment: {
        $size: {
          max: 1048576,
        },
        $immutable: true,
      },
    },
  },
} as const satisfies ModuleDefinition;
