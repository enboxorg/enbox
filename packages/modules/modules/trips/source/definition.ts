import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/trips/v1',
  published : true,
  metadata  : {
    title         : 'Trips',
    description   : 'A trip the user is planning and its itinerary.',
    agentGuidance : 'Stores travel plans (`trip`) and ordered itinerary items (`trip/item`), keeping planning intent distinct from authoritative provider reservations or calendar events. Format physical stop locations cleanly as street addresses or "Venue Name, City, State", and link deduplicated public venues in Places (`https://enbox.id/modules/places/v1`, path `place`) via `place: { recordId, moduleUri, modulePath, contextId }`. When building apps alongside Places, resolve stored `coordinates` from linked Place records before geocoding and support itinerary timeline and map views.',
  },
  types: {
    trip: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/trips/v1/schemas/trip',
    },
    item: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/trips/v1/schemas/item',
    },
    editor: {
      schema             : 'https://enbox.id/modules/trips/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/trips/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    trip: {
      $publishable    : true,
      $publicAudience : ['item'],
      $size           : {
        max: 1048576,
      },
      $actions: [
        {
          role : 'trip/editor',
          can  : ['read'],
        },
        {
          role : 'trip/viewer',
          can  : ['read'],
        },
      ],
      item: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'trip/editor',
            can  : ['create', 'read', 'co-update', 'co-delete'],
          },
          {
            role : 'trip/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('trip/editor'),
      viewer : roleDefinition('trip/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
