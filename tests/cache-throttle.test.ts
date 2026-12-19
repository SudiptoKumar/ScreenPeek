import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedCatalogue, catalogueCacheKey, matchFreshCatalogue } from '../src/lib/catalogue-cache.ts';
import { isDatacentreRequest, isExemptCrawler, isLoopbackIp, missLimitFor, throttleMiss } from '../src/lib/throttle.ts';

const fakeCache = () => {
  const entries = new Map<string, Response>();
  return {
    entries,
    cache: {
      async match(key: Request) { return entries.get(key.url)?.clone(); },
      async put(key: Request, response: Response) { entries.set(key.url, response.clone()); },
    } as unknown as Cache,
  };
};
const html = (control = 'public, s-maxage=3600, stale-while-revalidate=604800', status = 200) =>
  new Response('<html>ok</html>', { status, headers: { 'Content-Type': 'text/html', 'Cache-Control': control } });

test('cache key normalizes content params and drops tracking params', () => {
  const a = catalogueCacheKey(new Request('https://site.test/movies/filter/?sort=rating&genre=drama&utm_source=x&page=1'));
  const b = catalogueCacheKey(new Request('https://site.test/movies/filter/?genre=drama&sort=rating&fbclid=abc'));
  assert.equal(a?.url, b?.url);
  assert.equal(catalogueCacheKey(new Request('https://site.test/search/?q=%20Avengers%20%20Doomsday'))?.url,
    'https://site.test/search/?q=avengers+doomsday');
  assert.ok(catalogueCacheKey(new Request('https://site.test/api/search/?q=avengers')));
  assert.ok(catalogueCacheKey(new Request('https://site.test/sitemap-titles-2.xml')));
  assert.ok(catalogueCacheKey(new Request('https://site.test/top-rated/')));
  // Invalid content params and non-catalogue paths bypass the cache.
  assert.equal(catalogueCacheKey(new Request('https://site.test/movies/filter/?genre=Drama!')), null);
  assert.equal(catalogueCacheKey(new Request('https://site.test/movies/filter/?year=1200')), null);
  assert.equal(catalogueCacheKey(new Request('https://site.test/admin/')), null);
  assert.equal(catalogueCacheKey(new Request('https://site.test/go/smartlink-main/')), null);
  assert.equal(catalogueCacheKey(new Request('https://site.test/movie/x/', { method: 'POST' })), null);
});

test('fresh hit serves without rendering; expired copy revalidates', async () => {
  const { cache } = fakeCache();
  let clock = 1_000_000;
  const now = () => clock;
  let renders = 0;
  const render = async () => { renders++; return html(); };
  const request = new Request('https://site.test/genre/drama/');
  await cachedCatalogue(request, cache, render, { now });
  assert.ok(await matchFreshCatalogue(request, cache, undefined, now));
  clock += 3_599_000;
  assert.ok(await matchFreshCatalogue(request, cache, undefined, now));
  clock += 2_000; // past the 3600s TTL
  assert.equal(await matchFreshCatalogue(request, cache, undefined, now), null);
  await cachedCatalogue(request, cache, render, { now });
  assert.equal(renders, 2);
});

test('stale copy is served when the origin returns 503 or throws', async () => {
  const { cache } = fakeCache();
  let clock = 5_000_000;
  const now = () => clock;
  const request = new Request('https://site.test/movie/title/');
  await cachedCatalogue(request, cache, async () => html('public, s-maxage=86400'), { now });
  clock += 90_000_000; // expired, inside the 7-day retention window
  const unavailable = await cachedCatalogue(request, cache,
    async () => new Response('down', { status: 503, headers: { 'Content-Type': 'text/html' } }), { now });
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.headers.get('X-SP-Stale'), '1');
  assert.match(await unavailable.text(), /ok/);
  const thrown = await cachedCatalogue(request, cache,
    async () => { throw new Error('D1 limit'); }, { now });
  assert.equal(thrown.status, 200);
  // No stale copy: graceful noindex page instead of a raw 503 (2026-12-20).
  const { cache: empty } = fakeCache();
  const bare = await cachedCatalogue(new Request('https://site.test/movie/other/'), empty,
    async () => new Response('down', { status: 503, headers: { 'Content-Type': 'text/html' } }), { now });
  assert.equal(bare.status, 200);
  assert.match(await bare.text(), /temporarily unavailable/i);
  assert.equal(bare.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  // Filtered listing falls back to the cached unfiltered listing.
  const { cache: listingCache } = fakeCache();
  await cachedCatalogue(new Request('https://site.test/movies/'), listingCache, async () => html(), { now });
  const filtered = await cachedCatalogue(new Request('https://site.test/movies/?genre=drama'), listingCache,
    async () => new Response('down', { status: 503, headers: { 'Content-Type': 'text/html' } }), { now });
  assert.equal(filtered.status, 200);
  assert.match(await filtered.text(), /ok/);
  // API paths keep their real error (search API has its own fallback).
  const api = await cachedCatalogue(new Request('https://site.test/api/search/?q=x'), empty,
    async () => new Response('down', { status: 503, headers: { 'Content-Type': 'application/json' } }), { now });
  assert.equal(api.status, 503);
});

test('throttled misses get stale when available, else 429, without rendering', async () => {
  const { cache } = fakeCache();
  let renders = 0;
  const render = async () => { renders++; return html(); };
  const limited = async () => true;
  const refused = await cachedCatalogue(new Request('https://site.test/search/?q=avengers'), cache, render, { throttle: limited });
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('Retry-After'), '60');
  assert.equal(renders, 0);
});

test('throttle counts misses per IP, exempts crawlers, fails open', async () => {
  const { cache } = fakeCache();
  const at = new Date('2026-12-16T10:00:00Z');
  const bot = () => new Request('https://site.test/movie/x/', {
    headers: { 'CF-Connecting-IP': '203.0.113.9', 'User-Agent': 'Mozilla/5.0 (compatible; Scraper/1.0)' },
  });
  assert.equal(await throttleMiss(bot(), cache, at, 3), false);
  assert.equal(await throttleMiss(bot(), cache, at, 3), false);
  assert.equal(await throttleMiss(bot(), cache, at, 3), false);
  assert.equal(await throttleMiss(bot(), cache, at, 3), true);
  // Next minute resets the window.
  assert.equal(await throttleMiss(bot(), cache, new Date('2026-12-16T10:01:00Z'), 3), false);
  // Legitimate crawlers and unknown IPs are never throttled.
  const google = new Request('https://site.test/movie/x/', {
    headers: { 'CF-Connecting-IP': '203.0.113.9', 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
  });
  for (let i = 0; i < 5; i++) assert.equal(await throttleMiss(google, cache, at, 3), false);
  assert.equal(await throttleMiss(new Request('https://site.test/movie/x/'), cache, at, 3), false);
  assert.equal(await throttleMiss(bot(), undefined, at, 3), false);
  // Loopback is exempt: wrangler dev injects CF-Connecting-IP: 127.0.0.1,
  // so the publish freeze must never throttle itself (2026-12-17 429).
  for (const ip of ['127.0.0.1', '127.0.1.5', '::1']) {
    const local = () => new Request('https://site.test/movie/x/', {
      headers: { 'CF-Connecting-IP': ip, 'User-Agent': 'node' },
    });
    for (let i = 0; i < 5; i++) assert.equal(await throttleMiss(local(), cache, at, 3), false);
    assert.equal(isLoopbackIp(ip), true);
  }
  assert.equal(isLoopbackIp('203.0.113.9'), false);
  assert.equal(isLoopbackIp('128.0.0.1'), false);
  assert.equal(isExemptCrawler('bingbot/2.0'), true);
  assert.equal(isExemptCrawler('Mozilla/5.0 Chrome/140'), false);
});

test('datacentre ASNs get the stricter miss limit (2026-12-20)', async () => {
  const { cache } = fakeCache();
  const at = new Date('2026-12-20T10:00:00Z');
  const withCf = (org: string, ip: string) => {
    const request = new Request('https://site.test/movie/x/', {
      headers: { 'CF-Connecting-IP': ip, 'User-Agent': 'Mozilla/5.0 Chrome/140' },
    });
    Object.defineProperty(request, 'cf', { value: { asOrganization: org } });
    return request;
  };
  assert.equal(isDatacentreRequest(withCf('Amazon.com, Inc.', '203.0.113.20')), true);
  assert.equal(isDatacentreRequest(withCf('Comcast Cable Communications', '203.0.113.21')), false);
  assert.equal(missLimitFor(withCf('Hetzner Online GmbH', '203.0.113.22')), 6);
  assert.equal(missLimitFor(withCf('Verizon', '203.0.113.23')), 20);
  // Default limit applies without an explicit override: 6 datacentre
  // misses pass, the 7th is refused; residential gets 20.
  for (let i = 0; i < 6; i++) assert.equal(await throttleMiss(withCf('DigitalOcean, LLC', '203.0.113.24'), cache, at), false);
  assert.equal(await throttleMiss(withCf('DigitalOcean, LLC', '203.0.113.24'), cache, at), true);
  for (let i = 0; i < 20; i++) assert.equal(await throttleMiss(withCf('Verizon', '203.0.113.25'), cache, at), false);
  assert.equal(await throttleMiss(withCf('Verizon', '203.0.113.25'), cache, at), true);
});
