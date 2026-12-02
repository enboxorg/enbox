import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/symptoms/v1',
  published : true,
  metadata  : {
    title         : 'Symptoms',
    description   : 'User-reported symptom episodes with onset, severity and context.',
    agentGuidance : 'Record user-reported observations and context, retaining uncertainty and source evidence. Match the reported symptom episode and observation interval. Record the reported experience and its timing. A diagnosis requires the user’s explicit assertion and belongs in Health Profile. Out of scope: An inferred diagnosis or an unreported symptom.',
  },
  types: {
    episode: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/symptoms/v1/schemas/episode',
    },
  },
  structure: {
    episode: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
