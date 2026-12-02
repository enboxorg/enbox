import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export const definition = {
  module    : 'https://enbox.id/modules/reservations/v1',
  published : true,
  metadata  : {
    title         : 'Reservations',
    description   : 'Booking status, confirmation and cancellation details from a travel or restaurant provider.',
    agentGuidance : 'Maintain booking facts and changes; link trips and source documents without copying private evidence into shared itineraries. Match provider and confirmation identifier within the correct traveller context. A suggestion to visit Lisbon establishes no booking. Preserve the provider confirmation. Out of scope: A tentative trip idea as a confirmed booking.',
  },
  types: {
    reservation: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/reservations/v1/schemas/reservation',
    },
    change: {
      dataFormats        : ['application/json'],
      encryptionRequired : true,
      schema             : 'https://enbox.id/modules/reservations/v1/schemas/change',
    },
  },
  structure: {
    reservation: {
      $size: {
        max: 1048576,
      },
      change: {
        $size: {
          max: 1048576,
        },
        $immutable: true,
      },
    },
  },
} as const satisfies ModuleDefinition;
