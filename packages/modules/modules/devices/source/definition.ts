import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/devices/v1',
  published : true,
  metadata  : {
    title         : 'Devices',
    description   : 'Operational properties and dated configurations of an identified device.',
    agentGuidance : 'Store operational device details and dated configuration snapshots; use Belongings for identity and Maintenance for repairs. Resolve the existing Belongings item first. Select the Belongings item. Manufacturer, model, serial and ownership stay there. Select the device. A repair or parts replacement belongs in Maintenance. Out of scope: Duplicating manufacturer, model, serial number, ownership state, or maintenance history.',
  },
  uses: {
    belongings: 'https://enbox.id/modules/belongings/v1',
  },
  types: {
    device: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/devices/v1/schemas/device',
    },
    configuration: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/devices/v1/schemas/configuration',
    },
  },
  structure: {
    item: {
      $ref   : 'belongings:item',
      device : {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'belongings:item/editor',
            can  : ['create', 'read', 'co-update'],
          },
          {
            role : 'belongings:item/viewer',
            can  : ['read'],
          },
        ],
        configuration: {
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
      },
    },
  },
} as const satisfies ModuleDefinition;
