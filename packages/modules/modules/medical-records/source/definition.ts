import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/medical-records/v1',
  published : true,
  metadata  : {
    title         : 'Medical Records',
    description   : 'Documented encounters, clinical records and immunizations supplied by the user.',
    agentGuidance : 'Keep clinical source documents and reported visit/immunization records separate from appointments and credential artifacts. Match document/visit identifiers, provider and occurrence date. A scheduled appointment stays in Events. Preserve findings only as reported. An appointment to get vaccinated does not establish an administered dose. Out of scope: A future appointment as an already completed visit or a self-reported statement as verified evidence.',
  },
  types: {
    document: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/medical-records/v1/schemas/document',
    },
    visit: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/medical-records/v1/schemas/visit',
    },
    immunization: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/medical-records/v1/schemas/immunization',
    },
  },
  structure: {
    document: {
      $size: {
        max: 1048576,
      },
    },
    visit: {
      $size: {
        max: 1048576,
      },
    },
    immunization: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
