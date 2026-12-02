import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/financial-accounts/v1',
  published : true,
  metadata  : {
    title         : 'Financial Accounts',
    description   : 'A user-selected financial account that anchors statements, activity and positions.',
    agentGuidance : 'Own financial account identity once; attach Transactions and Investment Holdings independently. Use the selected account record; institution and lastFour narrow candidates but are not globally unique. Resolve an existing account before creating one. Last four digits and provider name alone can collide. Out of scope: Utility accounts, login accounts, or a duplicate account created separately for a portfolio.',
  },
  types: {
    account: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/financial-accounts/v1/schemas/account',
    },
  },
  structure: {
    account: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
