import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

import { withCollaborationSpace } from '../../with-collaboration-space.js';

const independent = {
  module    : 'https://enbox.id/modules/tasks/v1',
  published : true,
  metadata  : {
    title         : 'Tasks',
    description   : 'An action the user intends to complete, including a deadline or reminder.',
    agentGuidance : 'Maintain actionable state and shared checklists; keep private reminders and pinning in owner-local state. Match the selected task record, project and intended action. Use Events for a scheduled occurrence. Resolve relative dates in the user’s timezone before preparing the record. Resolve the existing task record ID and store the alert in the user’s private state. A client schedules delivery. Use the selected Collaboration space and the parent record at this path. Keep independent and household instances separate when resolving a match. Out of scope: A calendar appointment or habit check-in as the same task fact.',
  },
  types: {
    task: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/tasks/v1/schemas/task',
    },
    checklistItem: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/tasks/v1/schemas/checklist-item',
    },
    state: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/tasks/v1/schemas/state',
    },
    editor: {
      schema             : 'https://enbox.id/modules/tasks/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/tasks/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    task: {
      $size: {
        max: 1048576,
      },
      $actions: [
        {
          role : 'task/editor',
          can  : ['read', 'co-update'],
        },
        {
          role : 'task/viewer',
          can  : ['read'],
        },
      ],
      checklistItem: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'task/editor',
            can  : ['create', 'read', 'co-update', 'co-delete'],
          },
          {
            role : 'task/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('task/editor'),
      viewer : roleDefinition('task/viewer'),
    },
    state: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;

export const definition = withCollaborationSpace(independent, 'task');
