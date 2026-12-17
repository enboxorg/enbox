import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { roleDefinition } from '../../../src/authoring/roles.js';

export const definition = {
  module    : 'https://enbox.id/modules/documents/v1',
  published : true,
  metadata  : {
    title         : 'Documents',
    description   : 'General personal documents, contracts, agreements, certificates, and amendments.',
    agentGuidance : 'Store structured metadata for personal contracts, legal agreements, diplomas, certificates, property deeds, and formal correspondence, attaching underlying PDFs or scans via Files (`files` references). Record renewals, addenda, or termination notices as `document/amendment` children of the parent document. Share a document via its inline `document/editor` and `document/viewer` roles. Out of scope: Government ID issuances (Identity Documents), medical visit/lab records (Medical Records), insurance policies (Insurance), or residential leases (Housing).',
  },
  types: {
    document: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/documents/v1/schemas/document',
    },
    amendment: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/documents/v1/schemas/amendment',
    },
    editor: {
      schema             : 'https://enbox.id/modules/documents/v1/schemas/editor',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
    viewer: {
      schema             : 'https://enbox.id/modules/documents/v1/schemas/viewer',
      dataFormats        : ['application/json'],
      encryptionRequired : false,
    },
  },
  structure: {
    document: {
      $size: {
        max: 1048576,
      },
      $actions: [
        {
          role : 'document/editor',
          can  : ['read', 'co-update'],
        },
        {
          role : 'document/viewer',
          can  : ['read'],
        },
      ],
      amendment: {
        $size: {
          max: 1048576,
        },
        $actions: [
          {
            role : 'document/editor',
            can  : ['create', 'read', 'co-update', 'co-delete'],
          },
          {
            role : 'document/viewer',
            can  : ['read'],
          },
        ],
      },
      editor : roleDefinition('document/editor'),
      viewer : roleDefinition('document/viewer'),
    },
  },
} as const satisfies ModuleDefinition;
