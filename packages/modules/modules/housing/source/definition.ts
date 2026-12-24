import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/housing/v1',
  published : true,
  metadata  : {
    title         : 'Housing',
    description   : 'Residence, tenancy and occupancy periods, plus lease terms and source documents.',
    agentGuidance : 'Maintain residence and occupancy identity, linking agreements and related services. Match the residence address and occupancy/lease period. Choose Housing when the user means a residence. A café address belongs to Places. Resolve the residence and year. Household membership is a separate sharing decision. Record the supplied agreement terms, retaining the original document and confirmed dates. Out of scope: A place bookmark or a utility account as the same entity.',
  },
  types: {
    residence: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/housing/v1/schemas/residence',
    },
    occupancy: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/housing/v1/schemas/occupancy',
    },
    lease: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/housing/v1/schemas/lease',
    },
  },
  structure: {
    residence: {
      $size: {
        max: 1048576,
      },
      occupancy: {
        $size: {
          max: 1048576,
        },
      },
      lease: {
        $size: {
          max: 1048576,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
