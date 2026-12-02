import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/goals/v1',
  published : true,
  metadata  : {
    title         : 'Goals',
    description   : 'A desired measurable outcome with a horizon or progress measure.',
    agentGuidance : 'Maintain intended outcomes and append observed progress with evidence. Match the user\'s selected outcome and time horizon. An actual run is a workout. A recurring practice is a habit. Out of scope: A single scheduled task or an unsupported claim of progress.',
  },
  types: {
    goal: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/goals/v1/schemas/goal',
    },
    progress: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/goals/v1/schemas/progress',
    },
  },
  structure: {
    goal: {
      $size: {
        max: 1048576,
      },
      progress: {
        $size: {
          max: 1048576,
        },
        $immutable: true,
      },
    },
  },
} as const satisfies ModuleDefinition;
