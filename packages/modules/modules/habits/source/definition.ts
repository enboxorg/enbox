import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/habits/v1',
  published : true,
  metadata  : {
    title         : 'Habits',
    description   : 'An explicitly tracked repeating practice and its actual check-ins.',
    agentGuidance : 'Maintain the habit schedule and record actual check-ins, linking the intended goal. Match the selected recurring practice and check-in date. One-off actions go to Tasks. Resolve the habit and date. Repetition alone is insufficient evidence of completion. Out of scope: Inferring completion because a recurring task or reminder exists.',
  },
  types: {
    habit: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/habits/v1/schemas/habit',
    },
    checkIn: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/habits/v1/schemas/check-in',
    },
  },
  structure: {
    habit: {
      $size: {
        max: 1048576,
      },
      checkIn: {
        $size: {
          max: 1048576,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
