import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/purchases/v1',
  published : true,
  metadata  : {
    title         : 'Purchases',
    description   : 'An actual order, its fulfilment, items or returns.',
    agentGuidance : 'Maintain order/fulfilment/return state and link receipt and transaction evidence. Match merchant and order identifier, preserving item and return identities. Use Receipts for merchant-issued evidence and Transactions for a posted payment. Out of scope: A saved wishlist item as a completed order or a receipt as a second purchase.',
  },
  types: {
    purchase: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/purchases/v1/schemas/purchase',
    },
    item: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/purchases/v1/schemas/item',
    },
    return: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/purchases/v1/schemas/return',
    },
  },
  structure: {
    purchase: {
      $size: {
        max: 1048576,
      },
      item: {
        $size: {
          max: 1048576,
        },
      },
      return: {
        $size: {
          max: 1048576,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
