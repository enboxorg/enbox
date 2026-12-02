import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/learning-plans/v1',
  published : true,
  metadata  : {
    title         : 'Learning Plans',
    description   : 'Study plans, learning activities and their progress attached to a selected outcome.',
    agentGuidance : 'Attach a plan to an existing goal and record actual activity progress with evidence. Match the selected goal and learning plan, then the relevant activity. Choose the existing goal. Completed education periods belong to Career History. Select the plan. An independently actionable errand belongs in Tasks. Out of scope: Recording progress merely because a course or resource was saved.',
  },
  uses: {
    goals: 'https://enbox.id/modules/goals/v1',
  },
  types: {
    plan: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/learning-plans/v1/schemas/plan',
    },
    activity: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/learning-plans/v1/schemas/activity',
    },
    progress: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/learning-plans/v1/schemas/progress',
    },
  },
  structure: {
    goal: {
      $ref : 'goals:goal',
      plan : {
        $size: {
          max: 1048576,
        },
        activity: {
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
    },
  },
} as const satisfies ModuleDefinition;
