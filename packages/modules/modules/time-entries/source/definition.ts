import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/time-entries/v1',
  published : true,
  metadata  : {
    title         : 'Time Entries',
    description   : 'Time actually spent on an activity, optionally linked to an existing project or task.',
    agentGuidance : 'Record observed time and link the relevant task/project. Match the actual activity interval and source timer/import identifier. Store the observed time and link the project. A planned duration or a calendar slot alone is not elapsed work. Out of scope: Planned task duration as time already spent.',
  },
  types: {
    entry: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/time-entries/v1/schemas/entry',
    },
  },
  structure: {
    entry: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
