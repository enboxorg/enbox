import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/gifts/v1',
  published : true,
  metadata  : {
    title         : 'Gifts',
    description   : 'Private gift plans, named recipients, occasions and progress from idea to gift given.',
    agentGuidance : 'Keep recipient and gifting decisions private. Reference an existing wishlist item instead of copying its name, URL and product price; link actual purchases separately. Match the selected gift plan, recipient, and occasion. Use the private recipient and occasion to resolve the gift plan. A generally desired product belongs in Shopping Wishlists. Link the existing wishlist item to the private plan. Its product description stays on the wishlist. Out of scope: Sharing private gifting intent with a wishlist\'s audience automatically.',
  },
  types: {
    plan: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/gifts/v1/schemas/plan',
    },
    idea: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/gifts/v1/schemas/idea',
    },
  },
  structure: {
    plan: {
      $size: {
        max: 1048576,
      },
      idea: {
        $size: {
          max: 1048576,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
