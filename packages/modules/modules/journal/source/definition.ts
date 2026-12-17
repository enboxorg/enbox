import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/journal/v1',
  published : true,
  metadata  : {
    title         : 'Journal',
    description   : 'Dated journal entries the user asks to keep, in their own words.',
    agentGuidance : 'Keep the user\'s words as written and date the entry to the day it describes. Match the day and the entry text. Keep the user\'s wording. A mood or energy rating goes to Mood, a durable fact about the user is a memory, and an action to take is a Task. Out of scope: A mood rating, a task, or a fact to remember about the user.',
  },
  types: {
    entry: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/journal/v1/schemas/entry',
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
