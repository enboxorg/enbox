import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/medications/v1',
  published : true,
  metadata  : {
    title         : 'Medications',
    description   : 'Medication names, supplied regimens and doses actually taken.',
    agentGuidance : 'Record supplied regimen assertions and actual dose state, linking prescriptions and source evidence. Match the selected medication, regimen and actual dose occurrence. Record the supplied name and state. A question about a drug alone is not a regimen. Match medication and occurrence. A reminder does not establish a dose. Out of scope: Inferring a taken dose from a schedule or generating treatment instructions.',
  },
  types: {
    medication: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/medications/v1/schemas/medication',
    },
    regimen: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/medications/v1/schemas/regimen',
    },
    dose: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/medications/v1/schemas/dose',
    },
  },
  structure: {
    medication: {
      $size: {
        max: 1048576,
      },
      regimen: {
        $size: {
          max: 1048576,
        },
      },
      dose: {
        $size: {
          max: 1048576,
        },
        $immutable: true,
      },
    },
  },
} as const satisfies ModuleDefinition;
