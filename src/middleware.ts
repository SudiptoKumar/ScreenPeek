import { storedRedirect, recordNotFound } from './lib/route-policy';
import { cachedCatalogue, catalogueCacheKey, matchFreshCatalogue } from './lib/catalogue-cache';
import { cachedWatch } from './lib/watch-cache';
import { throttleMiss } from './lib/throttle';
import { defineMiddleware } from 'astro:middleware';
import { env, waitUntil } from 'cloudflare:workers';
import { authenticateAdmin, AdminError, permitted } from './lib/admin/access';
import { readConfig } from './lib/ads';
import { siteConfig } from './lib/site-config';

const BOT_UA = /bot\b|crawler|spider|headlesschrome|lighthouse/i;

export const onRequest = defineMiddleware(async (context, next) => {
  let path = context.url.pathname;
  try { path = decodeURIComponent(path); } catch { /* Invalid paths stay unprivileged. */ }
  const admin = path === '/admin' || path.startsWith('/admin/');
  const publicPage = !admin && !/^\/(?:api|go)(?:\/|$)/.test(path);
  const adTest = context.url.searchParams.get('adtest') === '1';
  if (!admin && path !== '/maintenance/') {
    let maintenance = false;
    try { maintenance = await readConfig(env, 'maintenance') === '1'; } catch { /* The route retains its own storage-failure handling. */ }
    if (maintenance) {
      if (path.startsWith('/api/') || path.startsWith('/go/') || path.startsWith('/telegram/')) return new Response('Service temporarily unavailable.', { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '3600' } });
      return context.rewrite('/maintenance/');
    }
  }
  if (admin || adTest) {
    try {
      context.locals.admin = await authenticateAdmin(context.request, env) || undefined;
      if (!context.locals.admin && admin) context.locals.adminFailure = { status: 401, message: 'Sign in through Cloudflare Access to continue.' };
      context.locals.adTestAuthorized = adTest && !!context.locals.admin && permitted(context.locals.admin, 'ads');
    } catch (error) {
      if (admin) context.locals.adminFailure = error instanceof AdminError ? { status: error.status, message: error.message } : { status: 503, message: 'Admin access is temporarily unavailable.' };
    }
  }
  // Edge cache in preview too (2026-12-15): production-only caching meant
  // every bot hit on detail/listing pages re-ran full D1 queries and the
  // shared daily read limit died by mid-morning. Only public 200
  // responses with s-maxage are stored (see catalogue-cache), so
  // admin/sample/no-store responses are unaffected; pages may lag
  // catalogue updates by their TTL, as in production.
  //
  // Deep trim (2026-12-16): a fresh cache hit is answered BEFORE any D1
  // work — previously every request, hit or miss, first paid a
  // storedRedirect query and site-config reads, and filtered/search/
  // sitemap URLs were not cacheable at all. Redirects are checked from
  // an in-isolate memo (route-policy), maintenance above stays instant
  // via KV, and cache-miss renders are per-IP throttled (throttle.ts).
  const cache = !adTest && !admin ? (caches as unknown as { default: Cache }).default : undefined;
  const cacheable = cache ? catalogueCacheKey(context.request) !== null : false;
  if (publicPage && ['GET', 'HEAD'].includes(context.request.method)) {
    try { const target = await storedRedirect(env.DB, context.url.pathname, context.url.origin); if (target) {const location=new URL(target,context.url);if(!location.search)location.search=context.url.search;return new Response(null, { status: 301, headers: { Location: location.pathname+location.search+location.hash, 'Cache-Control': 'public, max-age=300' } });} } catch { /* Normal rendering handles database failures. */ }
  }
  let original: Response | null = null;
  if (cache && cacheable && !path.startsWith('/watch/')) {
    original = await matchFreshCatalogue(context.request, cache);
  }
  if (!original) {
    let ttls: { list: number; detail: number } | undefined;
    if (cache && cacheable && !path.startsWith('/watch/')) {
      try { const config = await siteConfig(context.locals, env); ttls = { list: config.cacheTtlList, detail: config.cacheTtlDetail }; } catch { /* The page libraries' built-in TTLs apply. */ }
    }
    original = path.startsWith('/watch/') ? await cachedWatch(context.request, cache, next)
      : await cachedCatalogue(context.request, cache, next, {
          ttls,
          throttle: cacheable ? () => throttleMiss(context.request, cache) : undefined,
        });
  }
  const response = admin || adTest ? new Response(original.body, { status: original.status, statusText: original.statusText, headers: original.headers }) : original;
  if (admin || adTest) {
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    response.headers.set('Referrer-Policy', 'same-origin');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    if (admin) response.headers.set('Content-Security-Policy', "frame-ancestors 'none'");
  }
  // 404 logging is for spotting real broken links; bot junk paths only
  // burn D1 writes, so they are not recorded.
  if (publicPage && context.request.method === 'GET' && response.status === 404
    && !BOT_UA.test(context.request.headers.get('User-Agent') || '')) {
    waitUntil(recordNotFound(env.DB, context.url.pathname));
  }
  return response;
});
