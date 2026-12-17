import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/warranties/v1',
  published : true,
  metadata  : {
    title         : 'Warranties',
    description   : 'Coverage from a manufacturer or retailer and claims for a selected owned item.',
    agentGuidance : 'Attach coverage and claim records to the existing item and link evidence. Resolve the Belongings item and warranty provider/policy period. Resolve its existing Belongings item and coverage terms. Separately purchased insurance stays in Insurance. A fault report alone does not establish a claim or a completed repair. Out of scope: A general insurance policy or an unverified claim outcome.',
  },
  uses: {
    belongings: 'https://enbox.id/modules/belongings/v1',
  },
  types: {
    warranty: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/warranties/v1/schemas/warranty',
    },
    claim: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/warranties/v1/schemas/claim',
    },
  },
  structure: {
    item: {
      $ref     : 'belongings:item',
      warranty : {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'belongings:item/editor',
            can  : ['create', 'read', 'co-update', 'co-delete', 'co-prune'],
          },
          {
            role : 'belongings:item/viewer',
            can  : ['read'],
          },
        ],
        claim: {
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
