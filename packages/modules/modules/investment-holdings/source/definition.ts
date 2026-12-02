import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/investment-holdings/v1',
  published : true,
  metadata  : {
    title         : 'Investment Holdings',
    description   : 'Stated positions and executed trades for the selected investment account.',
    agentGuidance : 'Record ownership snapshots and authored lot/trade history; link optional ledger entries and research interests. Match the Financial Accounts parent, instrument identifiers and selected dated position. Interest or a hypothetical trade belongs to no position. Obtain the as-of time and account before saving. Use an executed trade with the selected position and supplied transaction details. Out of scope: An intention to buy or a watchlist observation.',
  },
  uses: {
    accounts: 'https://enbox.id/modules/financial-accounts/v1',
  },
  types: {
    position: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/investment-holdings/v1/schemas/position',
    },
    lot: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/investment-holdings/v1/schemas/lot',
    },
    trade: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/investment-holdings/v1/schemas/trade',
    },
  },
  structure: {
    account: {
      $ref     : 'accounts:account',
      position : {
        $size: {
          max: 1048576,
        },
        lot: {
          $size: {
            max: 1048576,
          },
          $immutable: true,
        },
        trade: {
          $size: {
            max: 1048576,
          },
          $immutable: true,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
