import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/cycle-tracking/v1',
  published : true,
  metadata  : {
    title         : 'Cycle Tracking',
    description   : 'Private cycle dates and observations recorded within an identified cycle.',
    agentGuidance : 'Record user observations and source dates without manufacturing missing symptoms or outcomes. Match the selected cycle and observation date. Resolve the user’s date. A predicted next date is not a reported cycle start. Use the selected cycle; record only reported cycle-specific details. Keep unrelated symptoms in Symptoms. Out of scope: Inferring a diagnosis or treating a prediction as an observed measurement.',
  },
  types: {
    cycle: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/cycle-tracking/v1/schemas/cycle',
    },
    observation: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/cycle-tracking/v1/schemas/observation',
    },
  },
  structure: {
    cycle: {
      $size: {
        max: 1048576,
      },
      observation: {
        $size: {
          max: 1048576,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;
