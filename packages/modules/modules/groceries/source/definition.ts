import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/groceries/v1',
  published : true,
  metadata  : {
    title         : 'Groceries',
    description   : 'Food and household consumables the user wants to buy for a shopping trip.',
    agentGuidance : 'Record shopping intent, then update purchase state when known; link purchases and pantry items instead of copying their histories. Match the selected list and item, including quantity/variant distinctions. Prepare one item per stated product under the selected list. Already owned quantities belong to Pantry. Create a list only for an explicit new list or a confirmed choice of parent. Share a list via its inline list/editor and list/viewer roles. Out of scope: Existing pantry inventory or an aspirational wishlist.',
  },
  types: {
    list: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/groceries/v1/schemas/list',
    },
    item: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/groceries/v1/schemas/item',
    },
    editor: {
      schema             : 'https://enbox.id/modules/groceries/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/groceries/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    list: {
      $size: {
        max: 1048576,
      },
      $actions: [
        {
          role : 'list/editor',
          can  : ['read', 'co-update'],
        },
        {
          role : 'list/viewer',
          can  : ['read'],
        },
      ],
      item: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'list/editor',
            can  : ['create', 'read', 'co-update', 'co-delete'],
          },
          {
            role : 'list/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('list/editor'),
      viewer : roleDefinition('list/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
