import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

import { withCollaborationSpace } from '../../with-collaboration-space.js';

const independent = {
  module    : 'https://enbox.id/modules/meal-plans/v1',
  published : true,
  metadata  : {
    title         : 'Meal Plans',
    description   : 'Meals the user plans to serve on specified dates and meal slots.',
    agentGuidance : 'Plan meals and link recipes; record consumption in Food Diary and shopping intent in Groceries. Match the selected plan, date and meal slot. Select the meal plan and confirm the intended date. Actual consumption goes to Food Diary. Use the selected Collaboration space and the parent record at this path. Keep independent and household instances separate when resolving a match. Out of scope: An eating observation or pantry stock change.',
  },
  types: {
    plan: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/meal-plans/v1/schemas/plan',
    },
    meal: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/meal-plans/v1/schemas/meal',
    },
    editor: {
      schema             : 'https://enbox.id/modules/meal-plans/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/meal-plans/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    plan: {
      $size: {
        max: 1048576,
      },
      $actions: [
        {
          role : 'plan/editor',
          can  : ['read', 'co-update'],
        },
        {
          role : 'plan/viewer',
          can  : ['read'],
        },
      ],
      meal: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'plan/editor',
            can  : ['create', 'read', 'co-update', 'co-delete'],
          },
          {
            role : 'plan/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('plan/editor'),
      viewer : roleDefinition('plan/viewer'),
    },
  },
} as const satisfies ModuleDefinition;

export const definition = withCollaborationSpace(independent, 'plan');
