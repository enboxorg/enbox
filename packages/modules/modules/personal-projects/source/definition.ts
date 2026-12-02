import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/personal-projects/v1',
  published : true,
  metadata  : {
    title         : 'Personal Projects',
    description   : 'A named personal undertaking with a stated outcome and milestones.',
    agentGuidance : 'Maintain project intent and milestones; link existing Tasks and other resources. Match the selected project and milestone. A single next action goes to Tasks. Resolve the existing project and link any dependent tasks. Out of scope: Duplicating task bodies inside milestone lists.',
  },
  types: {
    project: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/personal-projects/v1/schemas/project',
    },
    milestone: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/personal-projects/v1/schemas/milestone',
    },
    editor: {
      schema             : 'https://enbox.id/modules/personal-projects/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/personal-projects/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    project: {
      $size: {
        max: 1048576,
      },
      $actions: [
        {
          role : 'project/editor',
          can  : ['read', 'co-update'],
        },
        {
          role : 'project/viewer',
          can  : ['read'],
        },
      ],
      milestone: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'project/editor',
            can  : ['create', 'read', 'co-update', 'co-delete'],
          },
          {
            role : 'project/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('project/editor'),
      viewer : roleDefinition('project/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
