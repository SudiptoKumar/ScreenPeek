// In-worker bot throttling (2026-12-16, Karn-approved deep free trim).
//
// Live SSR traffic — largely datacenter bots scraping unique long-tail
// URLs — exhausted the shared D1 daily read limit by midday two days
// running, even with edge caching, because every cache MISS runs full
// catalogue queries. This limiter counts only expensive cache-miss
// renders (catalogue/search SSR + search API) per IP per minute using
// Cache API counters. Over the threshold, the caller serves a stale
// cached copy when one exists, otherwise 429 — static pages, ads,
// /go/ links and the beacon are never throttled.
//
// Thresholds are deliberately conservative: a real visitor browsing
// fast generates maybe 10-20 cache misses/minute; 60/minute sustained
// is scraping. Legitimate crawlers (search/social) are exempt so SEO
// and link previews are unaffected. Everything fails open: any error
// in the limiter lets the request through.
//
// Cache API counters are per-datacenter and racy under concurrency, so
// this is an approximate brake, not an exact quota — that is enough to
// stop a single IP from burning the daily read budget.
//
// Loopback IPs are exempt: real visitors via Cloudflare never present
// a loopback CF-Connecting-IP, but local tooling does — wrangler dev
// injects CF-Connecting-IP: 127.0.0.1, so the publish freeze rendering
// hundreds of static pages through a local worker throttled itself
// (HTTP 429, publish run 49952014667, 2026-12-17).

export const THROTTLE_MISS_LIMIT_PER_MINUTE = 60;

const CRAWLER_PATTERN = /googlebot|bingbot|duckduckbot|yandexbot|baiduspider|slurp|applebot|facebookexternalhit|telegrambot|twitterbot|whatsapp|linkedinbot|pinterest|semrushbot|ahrefsbot/i;

export const isExemptCrawler = (userAgent: string) => CRAWLER_PATTERN.test(userAgent || '');

/** Loopback (127.0.0.0/8, ::1) — local tooling only, never throttled. */
export const isLoopbackIp = (ip: string) =>
  ip === '::1' || ip === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip);

/** Client IP from Cloudflare headers; '' when unknown (never throttled). */
export function clientIp(request: Request): string {
  return request.headers.get('CF-Connecting-IP') || '';
}

const counterKey = (ip: string, minute: string) =>
  new Request(`https://screenpeek.invalid/__throttle/${encodeURIComponent(ip)}/${minute}`);

/**
 * Record one expensive cache-miss render for this IP and report whether
 * the IP is now over the limit. Call only on cache misses for SSR/API
 * paths. Returns false (allow) for crawlers, unknown/loopback IPs, and
 * on any limiter error.
 */
export async function throttleMiss(
  request: Request,
  cache: Cache | undefined,
  now = new Date(),
  limit = THROTTLE_MISS_LIMIT_PER_MINUTE,
): Promise<boolean> {
  if (!cache) return false;
  const ip = clientIp(request);
  if (!ip || isLoopbackIp(ip) || isExemptCrawler(request.headers.get('User-Agent') || '')) return false;
  const minute = now.toISOString().slice(0, 16);
  const key = counterKey(ip, minute);
  try {
    const hit = await cache.match(key);
    const count = hit ? Number(await hit.text()) || 0 : 0;
    if (count >= limit) return true;
    await cache.put(key, new Response(String(count + 1), {
      headers: { 'Cache-Control': 'public, max-age=120', 'Content-Type': 'text/plain' },
    }));
    return false;
  } catch {
    return false; // Fail open: the limiter must never break the site.
  }
}

export const tooManyRequests = () => new Response('Too many requests. Please slow down.', {
  status: 429,
  headers: { 'Cache-Control': 'no-store', 'Retry-After': '60', 'Content-Type': 'text/plain' },
});
