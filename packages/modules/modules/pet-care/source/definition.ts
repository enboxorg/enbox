import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/pet-care/v1',
  published : true,
  metadata  : {
    title         : 'Pet Care',
    description   : 'An individual animal, its care observations and reported veterinary visits.',
    agentGuidance : 'Maintain pet facts and care observations with linked veterinary documents. Match the animal identity and care/visit occurrence. Resolve the particular animal and preserve the supplied ID. Select the pet and distinguish performed care from a reminder. Select the animal and record only observations or instructions as supplied. Out of scope: A planned care reminder as performed care or inferred veterinary advice.',
  },
  types: {
    pet: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/pet-care/v1/schemas/pet',
    },
    care: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/pet-care/v1/schemas/care',
    },
    vetRecord: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/pet-care/v1/schemas/vet-record',
    },
    editor: {
      schema             : 'https://enbox.id/modules/pet-care/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/pet-care/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    pet: {
      $size: {
        max: 1048576,
      },
      $actions: [
        {
          role : 'pet/editor',
          can  : ['read', 'co-update'],
        },
        {
          role : 'pet/viewer',
          can  : ['read'],
        },
      ],
      care: {
        $size: {
          max: 1048576,
        },
        $immutable : true,
        $actions   : [
          {
            role : 'pet/editor',
            can  : ['create', 'read', 'delete'],
          },
          {
            role : 'pet/viewer',
            can  : ['read'],
          },
        ],
      },
      vetRecord: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'pet/editor',
            can  : ['create', 'read', 'update', 'delete'],
          },
          {
            role : 'pet/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('pet/editor'),
      viewer : roleDefinition('pet/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
