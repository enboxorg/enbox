import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/health-profile/v1',
  published : true,
  metadata  : {
    title         : 'Health Profile',
    description   : 'Health assertions the user explicitly reports, including allergies.',
    agentGuidance : 'Keep reported conditions, allergies and emergency information with assertion provenance and supporting records. Match the person and the selected condition/allergy assertion. Select the person’s health profile. A stated dislike or dietary choice belongs to Preferences. Preserve who made the assertion. Symptoms alone do not establish a diagnosis. Out of scope: Inferring diagnoses or confirming user-supplied claims as clinician-verified facts.',
  },
  types: {
    profile: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/health-profile/v1/schemas/profile',
    },
    condition: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/health-profile/v1/schemas/condition',
    },
    allergy: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/health-profile/v1/schemas/allergy',
    },
  },
  structure: {
    profile: {
      $size: {
        max: 1048576,
      },
      $recordLimit: {
        max: 1,
      },
      condition: {
        $size: {
          max: 1048576,
        },
      },
      allergy: {
        $size: {
          max: 1048576,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
