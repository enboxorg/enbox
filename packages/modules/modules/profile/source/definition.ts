import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

// The web wallet pins this public URI to the definition shipped in @enbox/modules@0.2.124.
export const definition = {
  module    : 'https://identity.foundation/modules/profile',
  published : true,
  metadata  : {
    title         : 'Profile',
    description   : 'Self-published identity profile, avatar and hero images, and external links.',
    agentGuidance : 'Stores the owner’s public profile (displayName, bio, tagline, location, website, pronouns) as a singleton at `profile`, with singleton binary images at `profile/avatar` and `profile/hero` and external links at `profile/link`. All paths are publicly readable; confirm public visibility before updating. Private notes or contact details for other people belong in Contacts rather than Profile.',
  },
  types: {
    profile: {
      dataFormats : ['application/json'],
      schema      : 'https://identity.foundation/schemas/profile/profile',
    },
    link: {
      dataFormats : ['application/json'],
      schema      : 'https://identity.foundation/schemas/profile/link',
    },
    avatar: {
      dataFormats: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
    },
    hero: {
      dataFormats: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
    },
  },
  structure: {
    profile: {
      $size: {
        max: 10000,
      },
      $recordLimit: {
        max: 1,
      },
      $actions: [
        {
          who : 'anyone',
          can : ['read'],
        },
      ],
      link: {
        $actions: [
          {
            who : 'anyone',
            can : ['read'],
          },
        ],
      },
      avatar: {
        $size: {
          max: 12582912,
        },
        $recordLimit: {
          max: 1,
        },
        $actions: [
          {
            who : 'anyone',
            can : ['read'],
          },
        ],
      },
      hero: {
        $size: {
          max: 25165824,
        },
        $recordLimit: {
          max: 1,
        },
        $actions: [
          {
            who : 'anyone',
            can : ['read'],
          },
        ],
      },
    },
  },
} as const satisfies ModuleDefinition;
