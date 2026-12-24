import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

import episode from './schemas/episode.json' with { type: 'json' };
import series from './schemas/series.json' with { type: 'json' };
import work from './schemas/work.json' with { type: 'json' };
import workProperties from './work-properties.json' with { type: 'json' };

export const definition = {
  module    : 'https://enbox.id/modules/media-library/v1',
  published : true,
  metadata  : {
    title         : 'Media Library',
    description   : 'Personal books, film, TV, podcasts, music and games; library intent, reading or playback progress, highlights and reviews on the selected edition or episode.',
    agentGuidance : 'Capture a stated library choice on the selected work, series or episode. Append observed consumption and dated progress to that item. Attach personal notes, quotes and reviews to their source. Resolve the selected edition or release using its type and qualified identifiers. A title can denote a book, movie, soundtrack or game. Scope a podcast GUID or TV episode number to its actual series. Choose the identifiable book edition, film, album, song, or game release. A saved web article belongs to Bookmarks. Out of scope: A web article saved by URL belongs in Bookmarks. A purchase or physical copy has independent evidence in Purchases and Belongings; A discussion of a book or a recommendation question alone establishes no intent, consumption session or rating.',
  },
  types: {
    work: {
      schema             : 'https://enbox.id/modules/media-library/v1/schemas/work',
      dataFormats        : ['application/json'],
      encryptionRequired : true,
    },
    series: {
      schema             : 'https://enbox.id/modules/media-library/v1/schemas/series',
      dataFormats        : ['application/json'],
      encryptionRequired : true,
    },
    episode: {
      schema             : 'https://enbox.id/modules/media-library/v1/schemas/episode',
      dataFormats        : ['application/json'],
      encryptionRequired : true,
    },
    activity: {
      schema             : 'https://enbox.id/modules/media-library/v1/schemas/activity',
      dataFormats        : ['application/json'],
      encryptionRequired : true,
    },
    annotation: {
      schema             : 'https://enbox.id/modules/media-library/v1/schemas/annotation',
      dataFormats        : ['application/json'],
      encryptionRequired : true,
    },
  },
  structure: {
    work: {
      $publishable    : true,
      $publicAudience : ['annotation'],
      $size           : {
        max: 131072,
      },
      activity: {
        $size: {
          max: 65536,
        },
        $immutable: true,
      },
      annotation: {
        $size: {
          max: 131072,
        },
      },
    },
    series: {
      $publishable    : true,
      $publicAudience : ['annotation'],
      $size           : {
        max: 131072,
      },
      episode: {
        $publishable    : true,
        $publicAudience : ['annotation'],
        $size           : {
          max: 131072,
        },
        activity: {
          $size: {
            max: 65536,
          },
          $immutable: true,
        },
        annotation: {
          $size: {
            max: 131072,
          },
        },
      },
      annotation: {
        $size: {
          max: 131072,
        },
      },
    },
  },
} as const satisfies ModuleDefinition;

// Schema.org metadata and library intent have the same meaning on editions, series and episodes.
export const schemas = {
  work    : { ...work, properties: { ...workProperties, ...work.properties } },
  series  : { ...series, properties: { ...workProperties, ...series.properties } },
  episode : { ...episode, properties: { ...workProperties, ...episode.properties } },
};
