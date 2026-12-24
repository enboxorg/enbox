import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/shopping-wishlists/v1',
  published : true,
  metadata  : {
    title         : 'Shopping Wishlists',
    description   : 'Specific products the user wants to consider purchasing.',
    agentGuidance : 'Maintain desired items and target prices; link actual purchases when they occur. Match the selected list and product variant/source. Shopping interest establishes neither ownership nor a completed purchase. Out of scope: An expression of interest as a completed purchase or current inventory.',
  },
  types: {
    list: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/shopping-wishlists/v1/schemas/list',
    },
    item: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/shopping-wishlists/v1/schemas/item',
    },
    editor: {
      schema             : 'https://enbox.id/modules/shopping-wishlists/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/shopping-wishlists/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    list: {
      $publishable    : true,
      $publicAudience : ['item'],
      $size           : {
        max: 1048576,
      },
      $actions: [
        {
          role : 'list/editor',
          can  : ['read'],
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
