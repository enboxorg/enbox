import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/packing/v1',
  published : true,
  metadata  : {
    title         : 'Packing',
    description   : 'Trip packing checklists with bags, travellers and packed state.',
    agentGuidance : 'Track intended and packed items; link existing belongings and trip records. Match the selected trip packing list, traveller and item. The itinerary belongs in Trips. A packing list describes items to take. Resolve the list. An item to buy goes in Groceries or Shopping Wishlists based on purchase intent. Out of scope: Changing ownership or inventory merely because an item is on a packing list.',
  },
  types: {
    list: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/packing/v1/schemas/list',
    },
    bag: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/packing/v1/schemas/bag',
    },
    item: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/packing/v1/schemas/item',
    },
    editor: {
      schema             : 'https://enbox.id/modules/packing/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/packing/v1/schemas/viewer',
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
      bag: {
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
