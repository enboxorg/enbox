import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://identity.foundation/modules/connect',
  published : true,
  metadata  : {
    title         : 'Connect',
    description   : 'Wallet discovery information published by an identity owner.',
    agentGuidance : 'Stores a publicly readable singleton `wallet` record listing web wallet URLs (`webWallets`) associated with the DID for app-to-wallet discovery. Managed by wallet setup and connection flows rather than general record capture; wallet secrets and application data stay outside this module.',
  },
  types: {
    wallet: {
      dataFormats        : ['application/json'],
      encryptionRequired : false,
      schema             : 'https://identity.foundation/schemas/connect/wallet',
    },
  },
  structure: {
    wallet: {
      $size: {
        max: 1048576,
      },
      $recordLimit: {
        max: 1,
      },
      $actions: [
        {
          who : 'anyone',
          can : ['read'],
        },
      ],
    },
  },
} as const satisfies ModuleDefinition;
