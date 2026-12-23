import type { MetadataRoute } from 'next';
import { publicApiGet } from '@/lib/server/public-api';
import { siteUrl } from '@/lib/site';
import { KITCHENS_PER_PAGE } from '@/lib/kitchen-pages';

/** A sitemap file holds at most 50,000 addresses. */
const MAX_PAGES = 900;

/**
 * The public pages, and every kitchen the API lists. Empty without a site address (NEXT_PUBLIC_SITE_URL); when the API
 * cannot be reached the fixed pages are still listed.
 */
// Built when asked (the API is not reachable while the site is being built); the kitchens it reads are cached for an hour.
export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const base = siteUrl();
  if (!base) return [];
  const fixed = ['/', '/products', '/kitchens', '/help', '/terms', '/privacy', '/refund-policy'].map((path) => ({ url: `${base}${path}` }));
  const listed: Array<{ id?: string }> = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const kitchens = await publicApiGet<Array<{ id?: string }>>(`/sellers?limit=${KITCHENS_PER_PAGE}&page=${page}`, { revalidate: 3600 });
    if (kitchens.kind !== 'ok' || !Array.isArray(kitchens.data)) break;
    listed.push(...kitchens.data);
    if (kitchens.data.length < KITCHENS_PER_PAGE) break;
  }
  return [
    ...fixed,
    ...[...new Set(listed.map((k) => k.id).filter((id) => typeof id === 'string'))].map((id) => ({ url: `${base}/kitchens/${id}` })),
  ];
}
