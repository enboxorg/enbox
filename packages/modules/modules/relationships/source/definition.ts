import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/relationships/v1',
  published : true,
  metadata  : {
    title         : 'Relationships',
    description   : 'Explicit follow, connection and restriction decisions for a specific peer or resource.',
    agentGuidance : 'Store relationship intent and restrictions; actual DWN authority still comes from roles or grants. Use the selected relationship action after the user chooses the peer and direction. Contact details belong in Contacts. DWN membership and grants are managed separately. Match the peer DID or explicit target and relationship kind. Out of scope: Granting record access because someone is a contact, follower or connection.',
  },
  types: {
    follow: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/relationships/v1/schemas/follow',
    },
    connection: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/relationships/v1/schemas/connection',
    },
    restriction: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/relationships/v1/schemas/restriction',
    },
  },
  structure: {
    follow: {
      $size: {
        max: 1048576,
      },
    },
    connection: {
      $size: {
        max: 1048576,
      },
    },
    restriction: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
