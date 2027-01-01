import type { Metadata } from 'next';

export const SITE_URL = 'https://enbox.id';

export const SITE_ALTERNATE_TYPES: NonNullable<NonNullable<Metadata['alternates']>['types']> = {
  'text/plain': [
    { url: '/llms.txt', title: 'Enbox documentation index for AI agents (llms.txt)' },
  ],
  'text/markdown': [
    { url: '/AGENTS.md', title: 'Enbox AI agent handbook (AGENTS.md)' },
  ],
};
