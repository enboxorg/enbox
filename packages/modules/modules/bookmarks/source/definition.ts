import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/bookmarks/v1',
  published : true,
  metadata  : {
    title         : 'Bookmarks',
    description   : 'A URL or DWN record the user wants to revisit.',
    agentGuidance : 'Save references and reading intent; organize existing bookmarks with folder entries. Match the saved URL or tenant-relative record target and the user\'s selected bookmark. Use Recipes when the user supplies the recipe itself. A DID-relative record link keeps its owner context. Out of scope: The contents of the linked document or an authorization grant to it.',
  },
  types: {
    bookmark: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/bookmarks/v1/schemas/bookmark',
    },
    folder: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/bookmarks/v1/schemas/folder',
    },
    entry: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/bookmarks/v1/schemas/entry',
    },
    editor: {
      schema             : 'https://enbox.id/modules/bookmarks/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/bookmarks/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    bookmark: {
      $publishable : true,
      $size        : {
        max: 1048576,
      },
      $actions: [
        {
          role : 'bookmark/editor',
          can  : ['read'],
        },
        {
          role : 'bookmark/viewer',
          can  : ['read'],
        },
      ],
      editor : roleDefinition('bookmark/editor'),
      viewer : roleDefinition('bookmark/viewer'),
    },
    folder: {
      $publishable    : true,
      $publicAudience : ['entry'],
      $size           : {
        max: 1048576,
      },
      $actions: [
        {
          role : 'folder/editor',
          can  : ['read'],
        },
        {
          role : 'folder/viewer',
          can  : ['read'],
        },
      ],
      entry: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'folder/editor',
            can  : ['create', 'read', 'co-update', 'co-delete'],
          },
          {
            role : 'folder/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('folder/editor'),
      viewer : roleDefinition('folder/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
