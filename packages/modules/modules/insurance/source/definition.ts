import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/insurance/v1',
  published : true,
  metadata  : {
    title         : 'Insurance',
    description   : 'Policies, covered subjects, renewal dates and claims filed under a policy.',
    agentGuidance : 'Maintain policy facts, covered subjects and claim progress; link source documents. Match insurer, policy identifier, coverage period and selected policy. Use insurer, policy identifier and coverage period to resolve the contract. Product warranty terms belong in Warranties. Select the policy and preserve supplied evidence; a quote or intention to file does not establish a claim. Out of scope: A warranty or a completed claim settlement without evidence.',
  },
  types: {
    policy: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/insurance/v1/schemas/policy',
    },
    subject: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/insurance/v1/schemas/subject',
    },
    claim: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/insurance/v1/schemas/claim',
    },
  },
  structure: {
    policy: {
      $size: {
        max: 1048576,
      },
      subject: {
        $size: {
          max: 1048576,
        },
      },
      claim: {
        $size: {
          max: 1048576,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
