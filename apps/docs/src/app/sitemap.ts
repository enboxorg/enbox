import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/metadata';
import { source } from '@/lib/source';

export const dynamic = 'force-static';

export default function sitemap(): MetadataRoute.Sitemap {
  const pages = [...source.getPages()].sort((a, b) => a.url.localeCompare(b.url));

  return [
    { url: SITE_URL },
    ...pages.map((page) => ({
      url: `${SITE_URL}${page.url}`,
    })),
  ];
}
