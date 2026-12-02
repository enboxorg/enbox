import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/maintenance/v1',
  published : true,
  metadata  : {
    title         : 'Maintenance',
    description   : 'Planned maintenance and performed service on an existing belonging.',
    agentGuidance : 'Keep plans and performed services distinct; record repairs once here for any asset kind. Resolve the existing Belongings item and the service occurrence. Resolve the asset. A future service belongs to a plan and cannot establish a repair. Use the selected vehicle’s Belongings item as parent. Out of scope: A duplicate device-specific repair record or a scheduled service marked as performed.',
  },
  uses: {
    belongings: 'https://enbox.id/modules/belongings/v1',
  },
  types: {
    plan: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/maintenance/v1/schemas/plan',
    },
    service: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/maintenance/v1/schemas/service',
    },
  },
  structure: {
    item: {
      $ref : 'belongings:item',
      plan : {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'belongings:item/editor',
            can  : ['create', 'read', 'co-update', 'co-delete'],
          },
          {
            role : 'belongings:item/viewer',
            can  : ['read'],
          },
        ],
      },
      service: {
        $size: {
          max: 1048576,
        },
        $immutable : true,
        $actions   : [
          {
            role : 'belongings:item/editor',
            can  : ['create', 'read', 'delete'],
          },
          {
            role : 'belongings:item/viewer',
            can  : ['read'],
          },
        ],
      },
    },
  },
} as const satisfies ModuleDefinition;
