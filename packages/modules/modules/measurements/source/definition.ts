import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/measurements/v1',
  published : true,
  metadata  : {
    title         : 'Measurements',
    description   : 'A measured value with a stated kind, unit, time and source.',
    agentGuidance : 'Record measurements with explicit units and provenance; preserve missing values as missing. Match the subject context, kind, observation time and source. Record the supplied values and time. A goal or clinical interpretation is a separate assertion. Out of scope: A target value or an inferred clinical interpretation.',
  },
  types: {
    measurement: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/measurements/v1/schemas/measurement',
    },
  },
  structure: {
    measurement: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
