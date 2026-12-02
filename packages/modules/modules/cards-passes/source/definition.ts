import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/cards-passes/v1',
  published : true,
  metadata  : {
    title         : 'Cards and Passes',
    description   : 'Membership, loyalty, transit and admission passes, including validity and issuer.',
    agentGuidance : 'Store display/validity information and link documents or native credentials. Match issuer and pass identifier, preserving the selected record ID. Ordinary membership evidence goes here. Government-issued personal identification goes in Identity Documents; issuer-signed credentials use the wallet workflow. Out of scope: Assuming a barcode or uploaded image is an issuer-signed credential.',
  },
  types: {
    pass: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/cards-passes/v1/schemas/pass',
    },
  },
  structure: {
    pass: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
