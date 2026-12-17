import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/income/v1',
  published : true,
  metadata  : {
    title         : 'Income',
    description   : 'Income streams, paystubs or payouts, and tax filings.',
    agentGuidance : 'Track recurring or one-off income streams (salary, freelance clients, business, dividends, rental, benefits), record received payments or paystubs under the matching stream, and store annual or periodic tax filings. Match an existing stream before recording a payment. Link posted bank movements to Financial Accounts / Transactions and attach paystub or tax return PDFs via Files rather than copying raw account ledgers. Out of scope: Outgoing spending (Expenses), bills owed (Bills), or bank account balances (Financial Accounts).',
  },
  types: {
    stream: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/income/v1/schemas/stream',
    },
    payment: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/income/v1/schemas/payment',
    },
    taxFiling: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/income/v1/schemas/tax-filing',
    },
  },
  structure: {
    stream: {
      $size: {
        max: 1048576,
      },
      payment: {
        $size: {
          max: 1048576,
        },
      },
    },
    taxFiling: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
