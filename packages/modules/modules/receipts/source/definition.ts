import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/receipts/v1',
  published : true,
  metadata  : {
    title         : 'Receipts',
    description   : 'Merchant receipts and their line items as evidence of a sale.',
    agentGuidance : 'Retain receipt facts and extraction provenance; link original files, purchases and payments. Match merchant receipt identifier and source document, not only total/date. Keep the merchant and currency as supplied. A receipt alone does not establish a particular posted account transaction. Select the source receipt. Do not turn its items into a new shopping list. Out of scope: Treating OCR output as reviewed evidence or duplicating the linked purchase.',
  },
  types: {
    receipt: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/receipts/v1/schemas/receipt',
    },
    item: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/receipts/v1/schemas/item',
    },
    extraction: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/receipts/v1/schemas/extraction',
    },
  },
  structure: {
    receipt: {
      $size: {
        max: 1048576,
      },
      item: {
        $size: {
          max: 1048576,
        },
      },
      extraction: {
        $size: {
          max: 1048576,
        },
        $immutable: true,
      },
    },
  },
} as const satisfies ModuleDefinition;
