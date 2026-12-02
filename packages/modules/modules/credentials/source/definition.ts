import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/credentials/v1',
  published : true,
  metadata  : {
    title         : 'Credentials',
    description   : 'Issuer-secured credential artifacts, verification history and holder-authorized presentations.',
    agentGuidance : 'Preserve issuer-secured bytes; record verification and disclosure decisions separately from editable metadata. Open the credential wallet to receive native issuer-secured bytes, verify a credential, or approve a specific presentation. An ID scan goes to Identity Documents. Match native credential identifier, issuer, format and the selected immutable artifact. Out of scope: Creating a verifiable credential from OCR fields or a user assertion.',
  },
  types: {
    credential: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/credentials/v1/schemas/credential',
    },
    artifact: {
      dataFormats        : ['application/octet-stream'],
      encryptionRequired : true,
    },
    verification: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/credentials/v1/schemas/verification',
    },
    presentation: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/credentials/v1/schemas/presentation',
    },
  },
  structure: {
    credential: {
      $size: {
        max: 1048576,
      },
      artifact: {
        $size: {
          max: 4194304,
        },
        $immutable   : true,
        $recordLimit : {
          max: 1,
        },
      },
      verification: {
        $size: {
          max: 1048576,
        },
        $immutable: true,
      },
    },
    presentation: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
