import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/mood/v1',
  published : true,
  metadata  : {
    title         : 'Mood',
    description   : 'Dated check-ins about feelings, mood and energy as reported by the user.',
    agentGuidance : 'Store expressed mood and context, linking a journal entry when one exists. Match the user\'s check-in and observation time. Only log a check-in the user meant to track. A physical symptom episode or measured reading has a separate workflow. Out of scope: An inferred mental-health diagnosis.',
  },
  types: {
    checkIn: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/mood/v1/schemas/check-in',
    },
  },
  structure: {
    checkIn: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
