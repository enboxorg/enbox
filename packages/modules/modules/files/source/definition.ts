import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/files/v1',
  published : true,
  metadata  : {
    title         : 'Files',
    description   : 'Private file identity and encrypted content revisions.',
    agentGuidance : 'Store encrypted content revisions and update currentContent deliberately; verify its target and parent when resolving it. Use the file upload or revision workflow with actual bytes. Link an existing file from its receipt, credential evidence or document record when appropriate. Match the selected file identity and known content digest; filenames alone are not unique. Out of scope: Copying a linked file merely because another module references it.',
  },
  types: {
    file: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/files/v1/schemas/file',
    },
    content: {
      dataFormats        : ['application/octet-stream'],
      encryptionRequired : true,
    },
    editor: {
      schema             : 'https://enbox.id/modules/files/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/files/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    file: {
      $publishable    : true,
      $publicAudience : ['content'],
      $size           : {
        max: 1048576,
      },
      $actions: [
        {
          role : 'file/editor',
          can  : ['read'],
        },
        {
          role : 'file/viewer',
          can  : ['read'],
        },
      ],
      content: {
        $size: {
          max: 104857600,
        },
        $immutable : true,
        $actions   : [
          {
            role : 'file/editor',
            can  : ['create', 'read', 'delete'],
          },
          {
            role : 'file/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('file/editor'),
      viewer : roleDefinition('file/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
