import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/sleep/v1',
  published : true,
  metadata  : {
    title         : 'Sleep',
    description   : 'Reported or measured sleep intervals, duration and quality.',
    agentGuidance : 'Record actual sleep intervals and supplied quality observations. Match the observed sleep interval and source. Resolve dates across midnight. A bedtime goal or alarm is distinct from an observed interval. Out of scope: A bedtime goal as an observed sleep session.',
  },
  types: {
    session: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/sleep/v1/schemas/session',
    },
  },
  structure: {
    session: {
      $size: {
        max: 1048576,
      },
    },
  },
} as const satisfies ModuleDefinition;
