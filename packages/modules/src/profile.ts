/**
 * Profile Module — public identity information.
 *
 * Supports a published profile record, avatar and hero images (binary),
 * and links.
 *
 * @module
 */

import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import { defineModule, recordCodecs } from '@enbox/api';

// ---------------------------------------------------------------------------
// Data types
// ---------------------------------------------------------------------------

/** Data shape for a profile record. */
export type ProfileData = {
  displayName: string;
  bio?: string;
  tagline?: string;
  location?: string;
  website?: string;
  pronouns?: string;
};

/** Avatar is stored as binary data (Blob). */
export type AvatarData = Blob;

/** Hero banner is stored as binary data (Blob). */
export type HeroData = Blob;

/** Data shape for an external link record. */
export type LinkData = {
  url: string;
  title: string;
  icon?: string;
  sortOrder?: number;
};

// ---------------------------------------------------------------------------
// Module definition
// ---------------------------------------------------------------------------

export const ProfileDefinition = {
  module    : 'https://identity.foundation/modules/profile',
  published : true,
  metadata  : {
    title         : 'Profile',
    description   : 'Self-published identity profile, avatar and hero images, and external links.',
    agentGuidance : 'Stores the owner’s public profile (displayName, bio, tagline, location, website, pronouns) as a singleton at `profile`, with singleton binary images at `profile/avatar` and `profile/hero` and external links at `profile/link`. All paths are publicly readable; confirm public visibility before updating. Private notes or contact details for other people belong in Contacts rather than Profile.',
  },
  types: {
    profile: {
      schema      : 'https://identity.foundation/schemas/profile/profile',
      dataFormats : ['application/json'],
    },
    avatar: {
      dataFormats: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
    },
    hero: {
      dataFormats: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
    },
    link: {
      schema      : 'https://identity.foundation/schemas/profile/link',
      dataFormats : ['application/json'],
    },
  },
  structure: {
    profile: {
      $recordLimit : { max: 1 },
      $size        : { max: 10000 },
      $actions     : [
        { who: 'anyone', can: ['read'] },
      ],
      avatar: {
        $recordLimit : { max: 1 },
        $size        : { max: 12582912 },
        $actions     : [
          { who: 'anyone', can: ['read'] },
        ],
      },
      hero: {
        $recordLimit : { max: 1 },
        $size        : { max: 25165824 },
        $actions     : [
          { who: 'anyone', can: ['read'] },
        ],
      },
      link: {
        $actions: [
          { who: 'anyone', can: ['read'] },
        ],
      },
    },
  },
} as const satisfies ModuleDefinition;

// ---------------------------------------------------------------------------
// Typed module export
// ---------------------------------------------------------------------------

/** Typed Profile module for use with `enbox.using()`. */
export const ProfileModule = defineModule({ definition : ProfileDefinition, codecs     : {
  profile : recordCodecs.json<ProfileData>(),
  avatar  : recordCodecs.blob(),
  hero    : recordCodecs.blob(),
  link    : recordCodecs.json<LinkData>(),
} }
);
