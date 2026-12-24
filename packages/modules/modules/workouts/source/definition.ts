import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/workouts/v1',
  published : true,
  metadata  : {
    title         : 'Workouts',
    description   : 'Exercise actually performed and explicitly created training routines.',
    agentGuidance : 'Keep reusable routines and actual exercise observations distinct, linking route data. Match the actual workout occurrence and selected routine. A training goal and an intended workout do not establish a session. A reusable routine is distinct from an observed workout. Out of scope: A routine or scheduled exercise as completed activity.',
  },
  types: {
    routine: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/workouts/v1/schemas/routine',
    },
    workout: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/workouts/v1/schemas/workout',
    },
    exercise: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/workouts/v1/schemas/exercise',
    },
  },
  structure: {
    routine: {
      $publishable : true,
      $size        : {
        max: 1048576,
      },
    },
    workout: {
      $size: {
        max: 1048576,
      },
      exercise: {
        $size: {
          max: 1048576,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
