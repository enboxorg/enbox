import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/recipes/v1',
  published : true,
  metadata  : {
    title         : 'Recipes',
    description   : 'A recipe with supplied ingredients and instructions.',
    agentGuidance : 'Maintain ingredients and instructions; keep authored variations, plans and eating observations distinct. Match the selected recipe or source identity and the intended variation. A request for recipe ideas expresses no personal recipe. Store a URL alone as a bookmark. Out of scope: A meal plan or consumption log as a new recipe.',
  },
  types: {
    recipe: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/recipes/v1/schemas/recipe',
    },
    variation: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/recipes/v1/schemas/variation',
    },
    editor: {
      schema             : 'https://enbox.id/modules/recipes/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/recipes/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    recipe: {
      $publishable    : true,
      $publicAudience : ['variation'],
      $size           : {
        max: 1048576,
      },
      $actions: [
        {
          role : 'recipe/editor',
          can  : ['read'],
        },
        {
          role : 'recipe/viewer',
          can  : ['read'],
        },
      ],
      variation: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'recipe/editor',
            can  : ['create', 'read', 'update', 'delete'],
          },
          {
            role : 'recipe/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('recipe/editor'),
      viewer : roleDefinition('recipe/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
