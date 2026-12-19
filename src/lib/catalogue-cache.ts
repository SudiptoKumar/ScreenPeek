/**
 * Edge cache for public catalogue/search responses (deep free trim,
 * 2026-12-16). Cache API reduces repeat D1 reads; a hit still enters
 * the Worker, so the middleware checks this cache BEFORE any D1 work.
 *
 * Why the 2026-12-15 trim was not enough: eligibility covered only
 * unfiltered listing/detail URLs. Filtered listings (?genre=, ?sort=…),
 * the search page, the search API, /top-rated/, /genres/, /trailer/
 * and sitemaps re-ran full D1 queries on every bot hit, and every
 * request — hit or miss — first paid a storedRedirect D1 query plus
 * site-config reads in middleware. Long-tail unique URLs across many
 * Cloudflare datacenters (Cache API is per-datacenter) did the rest.
 *
 * Now: validated filter/search params are cacheable under a normalized
 * key (unknown/tracking params dropped), copies are retained 7 days
 * with a stored-at stamp so an expired copy can be served stale when
 * D1 is exhausted (503) instead of erroring, and the middleware can
 * throttle cache-miss renders per IP (see throttle.ts).
 */
import { tooManyRequests } from './throttle.ts';

const CACHEABLE_PATH = /^\/(?:movie|tv|cast|genre|collection|language|movies|series|new|top10|top-rated|upcoming|genres|trailer|search)(?:\/|$)/;
const SITEMAP_PATH = /^\/sitemap(?:-[a-z]+(?:-\d+)?)?\.xml$/;
const SEARCH_API_PATH = /^\/api\/search\/?$/;
const STORED_AT = 'x-sp-stored-at';
const RETAIN_SECONDS = 604_800; // 7 days: stale fallback window.

export interface CatalogueTtls { list: number; detail: number }
export interface CachedCatalogueOptions {
  ttls?: CatalogueTtls;
  /** Called on a cache miss; return true to refuse the render (429/stale). */
  throttle?: () => Promise<boolean>;
  now?: () => number;
}

/** Validate + normalize the params that change catalogue content.
 *  Returns null when a content param carries an invalid value (the
 *  request then bypasses the cache, exactly as before). Unknown params
 *  (utm_*, fbclid, …) never change content and are dropped from the key. */
function normalizedParams(url: URL): URLSearchParams | null {
  const out = new URLSearchParams();
  const get = (key: string) => url.searchParams.get(key);
  const page = get('page');
  if (page !== null) {
    if (!/^[1-9]\d{0,5}$/.test(page)) return null;
    if (page !== '1') out.set('page', page);
  }
  const genre = get('genre');
  if (genre !== null) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(genre)) return null;
    out.set('genre', genre);
  }
  const year = get('year');
  if (year !== null) {
    if (!/^\d{4}$/.test(year) || Number(year) < 1888 || Number(year) > 2200) return null;
    out.set('year', year);
  }
  const rating = get('rating');
  if (rating !== null) {
    const value = Number(rating);
    if (!rating.trim() || !Number.isFinite(value) || value < 0 || value > 10) return null;
    out.set('rating', String(value));
  }
  const sort = get('sort');
  if (sort !== null) {
    if (!['popular', 'newest', 'rating', 'release'].includes(sort)) return null;
    if (sort !== 'popular') out.set('sort', sort);
  }
  const type = get('type');
  if (type !== null) {
    if (type !== 'movie' && type !== 'tv') return null;
    out.set('type', type);
  }
  const q = get('q');
  if (q !== null) {
    const text = q.trim().replace(/\s+/g, ' ').toLowerCase();
    if (text.length > 100) return null;
    if (text) out.set('q', text);
  }
  out.sort();
  return out;
}

/** Normalized cache key for a request, or null when not cacheable. */
export function catalogueCacheKey(request: Request): Request | null {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  const searchApi = SEARCH_API_PATH.test(url.pathname);
  if (!searchApi && !SITEMAP_PATH.test(url.pathname) && url.pathname !== '/' && !CACHEABLE_PATH.test(url.pathname)) return null;
  const params = normalizedParams(url);
  if (!params) return null;
  const key = new URL(url.pathname, url.origin);
  key.search = params.toString();
  return new Request(key);
}

const classTtl = (pathname: string, ttls?: CatalogueTtls) =>
  ttls ? (/^\/(?:movie|tv|cast|trailer)\//.test(pathname) ? ttls.detail : ttls.list) : undefined;

function serveCopy(hit: Response, ttlSeconds: number, stale: boolean): Response {
  const response = new Response(hit.body, { status: hit.status, headers: hit.headers });
  response.headers.delete(STORED_AT);
  response.headers.set('Cache-Control', stale
    ? 'public, s-maxage=60, stale-while-revalidate=604800'
    : `public, s-maxage=${ttlSeconds}, stale-while-revalidate=604800`);
  if (stale) response.headers.set('X-SP-Stale', '1');
  return response;
}

const storedTtl = (hit: Response) =>
  Number(/s-maxage=(\d+)/.exec(hit.headers.get('Cache-Control') || '')?.[1] || 3600);

const isFresh = (hit: Response, ttl: number, now: () => number) => {
  const storedAt = Number(hit.headers.get(STORED_AT));
  // Legacy entries (pre-2026-12-16) carry no stamp and expire by their
  // own max-age; treat a present legacy copy as fresh, as before.
  return !Number.isFinite(storedAt) || storedAt <= 0 || now() - storedAt < ttl * 1000;
};

/**
 * Fresh-cache lookup for the middleware fast path: returns a response
 * only when a copy exists and is inside its TTL, so the middleware can
 * answer without any D1 work. Expired copies are left for
 * cachedCatalogue, which revalidates and falls back to stale on error.
 */
export async function matchFreshCatalogue(
  request: Request,
  cache: Cache | undefined,
  ttls?: CatalogueTtls,
  now: () => number = Date.now,
): Promise<Response | null> {
  if (!cache) return null;
  // Hard reloads (Cache-Control: no-cache) revalidate; the render is
  // still miss-throttled in cachedCatalogue.
  if (/\bno-cache\b/.test(request.headers.get('Cache-Control') || '')) return null;
  const key = catalogueCacheKey(request);
  if (!key) return null;
  try {
    const hit = await cache.match(key);
    if (!hit) return null;
    const ttl = classTtl(new URL(request.url).pathname, ttls) ?? storedTtl(hit);
    return isFresh(hit, ttl, now) ? serveCopy(hit, ttl, false) : null;
  } catch {
    return null;
  }
}

export async function cachedCatalogue(
  request: Request,
  cache: Cache | undefined,
  next: () => Promise<Response>,
  optionsOrTtls: CachedCatalogueOptions | CatalogueTtls = {},
) {
  const options: CachedCatalogueOptions = 'list' in optionsOrTtls
    ? { ttls: optionsOrTtls as CatalogueTtls }
    : optionsOrTtls;
  const key = cache ? catalogueCacheKey(request) : null;
  if (!cache || !key) return next();
  const now = options.now ?? Date.now;
  const pathname = new URL(request.url).pathname;
  const ttl = classTtl(pathname, options.ttls);
  let stale: Response | null = null;
  try {
    const hit = await cache.match(key);
    if (hit) {
      const effectiveTtl = ttl ?? storedTtl(hit);
      const revalidate = /\bno-cache\b/.test(request.headers.get('Cache-Control') || '');
      if (!revalidate && isFresh(hit, effectiveTtl, now)) return serveCopy(hit, effectiveTtl, false);
      stale = hit;
    }
  } catch { /* Render if unavailable. */ }

  if (options.throttle && await options.throttle()) {
    return stale ? serveCopy(stale, 60, true) : tooManyRequests();
  }

  let response: Response;
  try {
    response = await next();
  } catch (error) {
    if (stale) return serveCopy(stale, 60, true);
    const fallback = await unavailableFallback(request, cache, pathname);
    if (fallback) return fallback;
    throw error;
  }
  // D1 exhausted/unavailable: a stale catalogue page beats a 503.
  if (response.status === 503) {
    if (stale) return serveCopy(stale, 60, true);
    const fallback = await unavailableFallback(request, cache, pathname);
    if (fallback) return fallback;
  }

  const control = response.headers.get('Cache-Control') || '';
  const responseTtl = /s-maxage=(\d+)/.exec(control)?.[1];
  const contentType = response.headers.get('Content-Type') || '';
  const cacheableType = contentType.includes('text/html') || contentType.includes('application/json') || contentType.includes('xml');
  if (response.status === 200 && /\bpublic\b/.test(control) && !/private|no-store/.test(control)
    && responseTtl && !response.headers.has('set-cookie') && cacheableType) {
    const effectiveTtl = ttl ?? Number(responseTtl);
    response.headers.set('Cache-Control', `public, s-maxage=${effectiveTtl}, stale-while-revalidate=604800`);
    const stored = new Response(response.clone().body, { status: response.status, headers: response.headers });
    // Retain beyond the fresh TTL so stale fallback survives a D1 outage;
    // freshness is judged from the stored-at stamp, not max-age.
    stored.headers.set('Cache-Control', `public, max-age=${RETAIN_SECONDS}, s-maxage=${effectiveTtl}`);
    stored.headers.set(STORED_AT, String(now()));
    try { await cache.put(key, stored); } catch { /* Cache is optional. */ }
  }
  return response;
}

/**
 * Last-resort fallback when D1 is exhausted and no stale copy of this
 * exact URL exists (2026-12-20: search/filtered listings 503'd with no
 * stale copy because unique bot URLs were never cached). Prefer the
 * cached unfiltered version of the same listing; otherwise a graceful
 * noindex page with a way home — never a raw 503 for an HTML page.
 * API/sitemap paths keep their real error (the search API has its own
 * static-index fallback).
 */
async function unavailableFallback(request: Request, cache: Cache, pathname: string): Promise<Response | null> {
  if (pathname.startsWith('/api/') || SITEMAP_PATH.test(pathname)) return null;
  try {
    const base = new Request(new URL(pathname, new URL(request.url).origin));
    if (base.url !== catalogueCacheKey(request)?.url) {
      const hit = await cache.match(base);
      if (hit) return serveCopy(hit, 60, true);
    }
  } catch { /* fall through to the graceful page */ }
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="robots" content="noindex, nofollow"><title>Temporarily unavailable · ScreenPeek</title></head>`
    + `<body style="font-family:system-ui,sans-serif;background:#0D0D0F;color:#F5F5F7;margin:0;padding:48px 20px;text-align:center">`
    + `<h1 style="font-size:22px">This page is temporarily unavailable</h1>`
    + `<p style="color:#A2A2AD">Please try again in a little while.</p>`
    + `<p><a href="/" style="color:#FF5A5F">Go to the home page</a></p></body></html>`, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=604800',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-SP-Stale': '1',
    },
  });
}
