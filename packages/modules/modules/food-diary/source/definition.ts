import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/food-diary/v1',
  published : true,
  metadata  : {
    title         : 'Food Diary',
    description   : 'What the user actually ate or drank at an eating occasion.',
    agentGuidance : 'Record consumption as observed; link recipes or plans without claiming the plan was eaten. Match the actual eating occasion and source observation. A recipe, shopping request or a future meal belongs in its own workflow. Out of scope: A planned meal or a shopping-list item.',
  },
  types: {
    entry: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/food-diary/v1/schemas/entry',
    },
  },
  structure: {
    entry: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
