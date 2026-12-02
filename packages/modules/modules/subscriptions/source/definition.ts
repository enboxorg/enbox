import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/subscriptions/v1',
  published : true,
  metadata  : {
    title         : 'Subscriptions',
    description   : 'Recurring service terms, trial periods, prices and renewal dates.',
    agentGuidance : 'Maintain supplied subscription terms and changes; link accounts and bills without inventing cancellation actions. Match service/account and subscription instance or plan period. A subscription records the service plan, price and renewal; do not also create a bill for its regular charge. It does not establish a posted charge. Out of scope: A recurring charge as proof of current subscription terms.',
  },
  types: {
    subscription: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/subscriptions/v1/schemas/subscription',
    },
    change: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/subscriptions/v1/schemas/change',
    },
  },
  structure: {
    subscription: {
      $size: {
        max: 1048576,
      },
      change: {
        $size: {
          max: 1048576,
        },
        $immutable: true,
      },
    },
  },
} as const satisfies ModuleDefinition;
