import { searchText, searchTitles } from '../../src/lib/search.ts';
import { sampleMode, titleUrl } from '../../src/lib/catalogue.ts';
import { mediaUrl } from '../../src/lib/media.ts';

export interface SearchEnvironment { DB: D1Database; R2_PUBLIC_BASE?: string; ASSETS?: Fetcher; }
// Suggestions are identical for every visitor; let the edge cache
// absorb repeat/bot queries for 10 minutes (2026-12-16 deep trim).
// Errors stay no-store so a D1 outage is never cached as an answer.
const json = (value: unknown, status = 200, extra: Record<string, string> = {}) => Response.json(value, { status, headers: {
  'Cache-Control': status === 200 ? 'public, s-maxage=600, stale-while-revalidate=604800' : 'no-store',
  'X-Content-Type-Options': 'nosniff',
  ...extra,
} });

interface IndexTitle { id: number; type: string; slug: string; title: string; year: number | null; poster_r2: string | null; popularity: number }
// Static-index fallback (2026-12-20): publish ships /search-index.json
// (gated catalogue as of last publish). When D1 is exhausted the API
// answers from it — results may lag to the last publish, never 503.
// Memoized per isolate for 10 minutes; asset fetch costs no D1 rows.
let indexMemo: { at: number; titles: IndexTitle[] } | null = null;
async function staticIndex(env: SearchEnvironment, request: Request): Promise<IndexTitle[] | null> {
  if (indexMemo && Date.now() - indexMemo.at < 600_000) return indexMemo.titles;
  try {
    const url = new URL('/search-index.json', request.url);
    if (!env.ASSETS) return null;
    const response = await env.ASSETS.fetch(url);
    if (!response.ok) return null;
    const titles = await response.json() as IndexTitle[];
    if (!Array.isArray(titles)) return null;
    indexMemo = { at: Date.now(), titles };
    return titles;
  } catch { return null; }
}
export function searchStaticIndex(titles: IndexTitle[], query: string): IndexTitle[] {
  const terms = query.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 8) || [];
  if (!terms.length) return [];
  return titles
    .filter(title => {
      const words = title.title.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
      return terms.every(term => words.some(word => word.startsWith(term)));
    })
    .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
    .slice(0, 8);
}

export async function handleSearch(request: Request, env: SearchEnvironment) {
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET', 'Cache-Control': 'no-store' } });
  let query: string;
  try { query = searchText(new URL(request.url).searchParams.get('q') || ''); }
  catch { return json({ error: 'Search query must be at most 100 characters', results: [] }, 400); }
  if (query.length < 2) return json({ results: [] });
  try {
    const data = await searchTitles(env.DB, query, { suggestions: true, includeUngated: await sampleMode(env.DB) });
    return json({ results: data.titles.map(title => ({ id: title.id, type: title.type, slug: title.slug, title: title.title, year: title.year,
      href: titleUrl(title), poster: mediaUrl(title.poster_r2, env.R2_PUBLIC_BASE, 185) })) });
  } catch {
    const titles = await staticIndex(env, request);
    if (titles) {
      return json({ results: searchStaticIndex(titles, query).map(title => ({ id: title.id, type: title.type, slug: title.slug,
        title: title.title, year: title.year, href: titleUrl({ type: title.type as 'movie' | 'tv', slug: title.slug }),
        poster: mediaUrl(title.poster_r2, env.R2_PUBLIC_BASE, 185) })) }, 200, { 'X-SP-Fallback': 'static-index' });
    }
    return json({ error: 'Search is temporarily unavailable', results: [] }, 503);
  }
}
