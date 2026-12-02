import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/utilities/v1',
  published : true,
  metadata  : {
    title         : 'Utilities',
    description   : 'Household service accounts, physical meters and actual meter readings.',
    agentGuidance : 'Maintain service metadata and append actual meter readings, linking residence and bill records. Match the provider service account and physical meter identifier. Resolve the service and residence. Financial Accounts holds banking or brokerage account identities. Select the meter. The amount billed goes in Bills only from separate billing evidence. Out of scope: A utility-service account as the same entity as a financial account.',
  },
  types: {
    account: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/utilities/v1/schemas/account',
    },
    meter: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/utilities/v1/schemas/meter',
    },
    reading: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/utilities/v1/schemas/reading',
    },
  },
  structure: {
    account: {
      $size: {
        max: 1048576,
      },
      meter: {
        $size: {
          max: 1048576,
        },
        reading: {
          $size: {
            max: 1048576,
          },
          $immutable: true,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
