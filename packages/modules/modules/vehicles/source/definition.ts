import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/vehicles/v1',
  published : true,
  metadata  : {
    title         : 'Vehicles',
    description   : 'Vehicle-specific identifiers, registration issuances and actual mileage on an existing asset.',
    agentGuidance : 'Record the exact identifiers and validity dates of a registration under the selected vehicle. Append a renewal separately. Link scans as evidence and use Maintenance for repairs. Resolve the Belongings item and vehicle. Match a registration by issuing jurisdiction, plate or registration number, and issuance period. Plate numbers can recur. Use the existing Belongings item for the car’s manufacturer and model. A vehicle registration identifies a vehicle and its issuing jurisdiction. A driver’s licence identifies a person. An intended trip distance does not establish an odometer reading. Out of scope: Duplicating manufacturer/model/ownership facts or treating a planned trip as odometer history.',
  },
  uses: {
    belongings: 'https://enbox.id/modules/belongings/v1',
  },
  types: {
    vehicle: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/vehicles/v1/schemas/vehicle',
    },
    registration: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/vehicles/v1/schemas/registration',
    },
    odometer: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/vehicles/v1/schemas/odometer',
    },
    energy: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/vehicles/v1/schemas/energy',
    },
  },
  structure: {
    item: {
      $ref    : 'belongings:item',
      vehicle : {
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
        // Registration documents contain holder and plate identifiers.
        registration: {
          $size: { max: 65536 },
        },
        odometer: {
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
        energy: {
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
  },
} as const satisfies ModuleDefinition;
