import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/stock-watchlists/v1',
  published : true,
  metadata  : {
    title         : 'Stock Watchlists',
    description   : 'Watchlists of stocks to follow, one record per ticker, with reasons and target prices.',
    agentGuidance : 'Stores named `watchlist` containers with one nested `watchlist/stock` record per ticker symbol and optional `watchlist/stock/note` research notes. Tracking or watching ticker symbols maps to watchlist interests rather than owned holdings—preserve literal symbols without inventing company names or assuming share counts or cost basis, and omit creating a new watchlist container unless the user names one. Ticker symbols and exchange fields are public identifiers suitable for live quote lookups; owned positions belong in Investment Holdings.',
  },
  types: {
    watchlist: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/stock-watchlists/v1/schemas/watchlist',
    },
    stock: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/stock-watchlists/v1/schemas/stock',
    },
    note: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/stock-watchlists/v1/schemas/note',
    },
    editor: {
      schema             : 'https://enbox.id/modules/stock-watchlists/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/stock-watchlists/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    watchlist: {
      $publishable    : true,
      $publicAudience : ['stock'],
      $size           : {
        max: 1048576,
      },
      $actions: [
        {
          role : 'watchlist/editor',
          can  : ['read'],
        },
        {
          role : 'watchlist/viewer',
          can  : ['read'],
        },
      ],
      stock: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'watchlist/editor',
            can  : ['create', 'read', 'co-update'],
          },
          {
            role : 'watchlist/viewer',
            can  : ['read'],
          },
        ],
        note: {
          $size: {
            max: 1048576,
          },
          $actions: [
            {
              role : 'watchlist/editor',
              can  : ['create', 'read', 'update', 'delete'],
            },
            {
              role : 'watchlist/viewer',
              can  : ['read'],
            },
          ],
        },
      },
      editor : roleDefinition('watchlist/editor'),
      viewer : roleDefinition('watchlist/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
