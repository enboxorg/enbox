import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/belongings/v1',
  published : true,
  metadata  : {
    title         : 'Belongings',
    description   : 'A particular physical item owned by the user, with serial, manufacturer and ownership details.',
    agentGuidance : 'Maintain ownership and common item identity here; attach device, vehicle, warranty and maintenance records to this item. Match the selected physical item; serial numbers identify a manufacturer-specific item, not a product model. A product the user might buy goes to Shopping Wishlists. Repairs and vehicle registration refer back to the existing item. Out of scope: An unpurchased wish or a second copy of device/vehicle identity.',
  },
  types: {
    item: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/belongings/v1/schemas/item',
    },
    editor: {
      schema             : 'https://enbox.id/modules/belongings/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/belongings/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    item: {
      $size: {
        max: 1048576,
      },
      $actions: [
        {
          role : 'item/editor',
          can  : ['read', 'co-update'],
        },
        {
          role : 'item/viewer',
          can  : ['read'],
        },
      ],
      editor : roleDefinition('item/editor'),
      viewer : roleDefinition('item/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
