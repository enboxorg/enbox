import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/online-accounts/v1',
  published : true,
  metadata  : {
    title         : 'Online Accounts',
    description   : 'Non-secret account and identity-link details for websites and services.',
    agentGuidance : 'Maintain non-secret service-account metadata and explicit identity-link evidence. Match service identity and account identifier, not just a display username. Store the non-secret login identifier. Financial account identities and credentials have separate owners. Keep passwords, private keys and recovery secrets out of this record. Out of scope: Passwords, recovery secrets, or private signing keys.',
  },
  types: {
    account: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/online-accounts/v1/schemas/account',
    },
    identityLink: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/online-accounts/v1/schemas/identity-link',
    },
  },
  structure: {
    account: {
      $size: {
        max: 1048576,
      },
      identityLink: {
        $size: {
          max: 1048576,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
