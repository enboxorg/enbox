import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/places/v1',
  published : true,
  metadata  : {
    title         : 'Places',
    description   : 'Saved places, public venues, addresses, and geographic coordinates.',
    agentGuidance : 'Stores reusable place records (`place`) with clean standard street addresses or "Venue Name, City, State" in `address.formatted` (placing directions, pavilion commentary, or entry tips in `notes`), plus exact `coordinates` (`{ latitude, longitude }`). Referenced by Events and Trips via `place: { recordId, moduleUri: "https://enbox.id/modules/places/v1", modulePath: "place", contextId }`; prefer stored `coordinates` from linked Place records before geocoding.',
  },
  types: {
    place: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/places/v1/schemas/place',
    },
    editor: {
      schema             : 'https://enbox.id/modules/places/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/places/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    place: {
      $publishable : true,
      $size        : {
        max: 1048576,
      },
      $actions: [
        {
          role : 'place/editor',
          can  : ['read'],
        },
        {
          role : 'place/viewer',
          can  : ['read'],
        },
      ],
      editor : roleDefinition('place/editor'),
      viewer : roleDefinition('place/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
