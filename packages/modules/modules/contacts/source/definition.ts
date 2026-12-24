import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/contacts/v1',
  published : true,
  metadata  : {
    title         : 'Contacts',
    description   : 'People and their contact details, saved at the user’s request.',
    agentGuidance : 'Maintain private contact details and endpoints; link interactions to their actual event, conversation, or note. Match an existing selected contact or verified external identifier; names alone are not unique. A name in a quotation alone does not establish a contact. Select the matching contact before storing an email or phone endpoint. Out of scope: Replacing another person\'s self-published Profile with local address-book claims.',
  },
  types: {
    contact: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/contacts/v1/schemas/contact',
    },
    endpoint: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/contacts/v1/schemas/endpoint',
    },
    interaction: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/contacts/v1/schemas/interaction',
    },
    group: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/contacts/v1/schemas/group',
    },
    entry: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/contacts/v1/schemas/entry',
    },
  },
  structure: {
    contact: {
      $size: {
        max: 1048576,
      },
      endpoint: {
        $size: {
          max: 1048576,
        },
      },
      interaction: {
        $size: {
          max: 1048576,
        },
      },
    },
    group: {
      $size: {
        max: 1048576,
      },
      entry: {
        $size: {
          max: 1048576,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
