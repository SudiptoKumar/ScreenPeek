import { manualTitles } from './home-config.ts';
export interface HeroTitle extends TitleCard { backdrop_r2: string | null; overview: string | null; genres: string; }
export interface TitleCard {
  id: number; type: 'movie' | 'tv'; slug: string; title: string; year: number | null;
  poster_r2: string | null; poster_color: string | null; vote_average: number | null;
  vote_count: number | null; runtime_min: number | null;
  views: number; updated_at: string; release_date: string | null;
}
export interface ListFilters {
  type?: 'movie' | 'tv'; page?: number; genre?: string; year?: number;
  minRating?: number; sort?: 'popular' | 'newest' | 'rating' | 'release';
  includeUngated?: boolean;
  collection?: string; language?: string; mode?: 'new' | 'top10' | 'upcoming';
}
export interface CataloguePage { titles: TitleCard[]; total: number; page: number; pages: number; }
const fields = 't.id,t.type,t.slug,t.title,t.year,t.poster_r2,t.poster_color,t.vote_average,t.vote_count,t.runtime_min,t.views,t.updated_at,t.release_date';
const visible = 't.hidden=0 AND t.deleted=0 AND t.deleted_at IS NULL';
const validSorts = ['popular', 'newest', 'rating', 'release'] as const;

export function parseListFilters(url: URL, type?: 'movie' | 'tv'): ListFilters {
  const requested = Number(url.searchParams.get('page') || /\/page\/([1-9]\d*)\/$/.exec(url.pathname)?.[1] || 1);
  const year = Number(url.searchParams.get('year'));
  const rating = Number(url.searchParams.get('rating'));
  const genre = url.searchParams.get('genre') || '';
  const sort = url.searchParams.get('sort');
  return {
    type, page: Number.isSafeInteger(requested) && requested > 0 ? requested : 1,
    year: Number.isInteger(year) && year >= 1888 && year <= 2200 ? year : undefined,
    minRating: Boolean(url.searchParams.get('rating')?.trim()) && Number.isFinite(rating) && rating >= 0 && rating <= 10 ? rating : undefined,
    genre: /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(genre) ? genre : undefined,
    sort: validSorts.includes(sort as typeof validSorts[number]) ? sort as ListFilters['sort'] : 'popular',
  };
}

// Sample/fixture flags flip only during owner test imports, but this
// ran on every page render. Memoize per database handle for 5 minutes
// (2026-12-16 deep trim); a fresh isolate simply re-reads.

// Read-memo generation: bumped by tests (and available to admin write
// paths) to drop every in-isolate read memo at once.
let readMemoGeneration = 0;
export function bumpReadMemoGeneration() { readMemoGeneration++; }
export const readMemoGen = () => readMemoGeneration;

const sampleMemo = new WeakMap<D1Database, { at: number; gen: number; value: Promise<boolean> }>();
export async function sampleMode(db: D1Database) {
  const hit = sampleMemo.get(db);
  if (hit && hit.gen === readMemoGeneration && Date.now() - hit.at < 300_000) return hit.value;
  const value = (async () => {
    const row = await db.prepare("SELECT COUNT(*) AS count FROM config WHERE key IN ('dev:sample_data','dev:fixture_import') AND value NOT IN ('','0')").first<{ count: number }>();
    return Boolean(row?.count);
  })();
  sampleMemo.set(db, { at: Date.now(), gen: readMemoGeneration, value });
  value.catch(() => { if (sampleMemo.get(db)?.value === value) sampleMemo.delete(db); });
  return value;
}

// Listing totals: COUNT(*) over the visible/gated catalogue scans
// thousands of rows on every uncached listing render — the single
// biggest per-request read cost left. Totals change only when sync or
// admin edits land, so memoize per filter signature for an hour
// (2026-12-16 deep trim). The displayed total itself is unchanged
// (exact COUNT, never the stored title_count, which excludes the
// quality gate); it may lag a sync by up to an hour per isolate.
const countMemo = new WeakMap<D1Database, Map<string, { at: number; gen: number; value: Promise<number> }>>();
async function listingCount(db: D1Database, where: string, values: Array<string | number>): Promise<number> {
  let memo = countMemo.get(db);
  if (!memo) { memo = new Map(); countMemo.set(db, memo); }
  const key = where + '|' + JSON.stringify(values);
  const hit = memo.get(key);
  if (hit && hit.gen === readMemoGeneration && Date.now() - hit.at < 3_600_000) return hit.value;
  if (memo.size >= 500) memo.clear();
  const value = (async () =>
    (await db.prepare(`SELECT COUNT(*) AS total FROM titles t WHERE ${where}`).bind(...values).first<{ total: number }>())?.total || 0)();
  memo.set(key, { at: Date.now(), gen: readMemoGeneration, value });
  value.catch(() => { if (memo.get(key)?.value === value) memo.delete(key); });
  return value;
}

export async function listTitles(db: D1Database, filters: ListFilters = {}): Promise<CataloguePage> {
  if (filters.mode === 'top10') {
    const section=await db.prepare("SELECT key,label,ord,source,pins FROM homepage_sections WHERE key='top10' AND deleted_at IS NULL AND (starts_at IS NULL OR datetime(starts_at)<=datetime('now')) AND (ends_at IS NULL OR datetime(ends_at)>datetime('now'))").first<import('./home-config.ts').HomeSection>();
    if(section?.source==='manual'){const titles=await manualTitles(db,section,!!filters.includeUngated);const page=filters.page||1;return {titles:page===1?titles:[],total:titles.length,page,pages:1};}
  }
  const clauses = [visible];
  const values: Array<string | number> = [];
  if (!filters.includeUngated) clauses.push('t.quality_gate=1');
  if (filters.type) { clauses.push('t.type=?'); values.push(filters.type); }
  if (filters.genre) {
    clauses.push('EXISTS(SELECT 1 FROM title_genres g WHERE g.title_id=t.id AND g.title_type=t.type AND g.genre_slug=?)');
    values.push(filters.genre);
  }
  if (filters.collection) {
    clauses.push('EXISTS(SELECT 1 FROM collection_titles c WHERE c.title_id=t.id AND c.title_type=t.type AND c.collection_slug=?)');
    values.push(filters.collection);
  }
  if (filters.language) { clauses.push('t.original_language=?'); values.push(filters.language); }
  if (filters.mode === 'upcoming') clauses.push("t.release_date>date('now')");
  if (filters.year !== undefined) { clauses.push('t.year=?'); values.push(filters.year); }
  if (filters.minRating !== undefined) { clauses.push('t.vote_average>=?'); values.push(filters.minRating); }
  const orders = { popular: 't.popularity DESC', newest: 't.added_at DESC', rating: 't.vote_average DESC,t.vote_count DESC', release: 't.release_date DESC' };
  const order = filters.mode === 'new' ? orders.newest : filters.mode === 'upcoming' ? 't.release_date ASC' : filters.mode === 'top10' ? orders.popular : orders[filters.sort || 'popular'] || orders.popular;
  const where = clauses.join(' AND ');
  const counted = await listingCount(db, where, values);
  const total = filters.mode === 'top10' ? Math.min(10, counted) : counted;
  const pages = Math.max(1, Math.ceil(total / 24));
  const page = Number.isSafeInteger(filters.page) && (filters.page || 0) > 0 ? filters.page! : 1;
  if (page > pages) return { titles: [], total, page, pages };
  const result = await db.prepare(`SELECT ${fields} FROM titles t WHERE ${where} ORDER BY ${order},t.id DESC,t.type LIMIT ? OFFSET ?`).bind(...values, filters.mode === 'top10' ? 10 : 24, (page - 1) * 24).all<TitleCard>();
  return { titles: result.results, total, page, pages };
}

// Filter options change only when sync/admin edits land, but the years
// DISTINCT scan walks the whole titles table on every listing/search view
// (a top per-view D1 read cost under bot traffic, 2026-12-15). Memoize
// per database handle for an hour; a fresh isolate simply re-reads.
const filterOptionsMemo = new WeakMap<D1Database, { at: number; gen: number; value: Promise<{ genres: Array<{ slug: string; name: string }>; years: number[] }> }>();
export async function listFilterOptions(db: D1Database) {
  const hit = filterOptionsMemo.get(db);
  if (hit && hit.gen === readMemoGeneration && Date.now() - hit.at < 3_600_000) return hit.value;
  const value = (async () => {
    const [genres, years] = await Promise.all([
      db.prepare(`SELECT g.slug,COALESCE(NULLIF(o.display_name,''),g.name) name FROM genres g LEFT JOIN taxonomy_overrides o ON o.kind='genre' AND o.slug=g.slug AND o.deleted_at IS NULL WHERE g.title_count>0 AND COALESCE(o.hidden,0)=0 ORDER BY COALESCE(o.ord,0),name`).all<{ slug: string; name: string }>(),
      db.prepare('SELECT DISTINCT year FROM titles t WHERE year IS NOT NULL AND ' + visible + ' ORDER BY year DESC').all<{ year: number }>(),
    ]);
    return { genres: genres.results, years: years.results.map(row => row.year) };
  })();
  filterOptionsMemo.set(db, { at: Date.now(), gen: readMemoGeneration, value });
  value.catch(() => { if (filterOptionsMemo.get(db)?.value === value) filterOptionsMemo.delete(db); });
  return value;
}

export async function homeTitles(db: D1Database, includeUngated = false) {
  const where = visible + (includeUngated ? '' : ' AND t.quality_gate=1');
  const query = async (condition: string, order: string, limit: number) =>
    (await db.prepare(`SELECT ${fields} FROM titles t WHERE ${where} ${condition} ORDER BY ${order},t.id DESC LIMIT ?`).bind(limit).all<TitleCard>()).results;
  const [trending, top10, toprated, movies, series, upcoming, genresRaw] = await Promise.all([
    query('', "CASE WHEN t.pinned=1 AND (t.pin_starts_at IS NULL OR datetime(t.pin_starts_at)<=datetime('now')) AND (t.pin_ends_at IS NULL OR datetime(t.pin_ends_at)>datetime('now')) THEN 1 ELSE 0 END DESC,t.popularity DESC", 6), query('', 't.popularity DESC', 10),
    query("AND t.type='movie' AND t.vote_count>=200", 't.vote_average DESC,t.vote_count DESC', 10),
    query("AND t.type='movie'", 't.added_at DESC', 6), query("AND t.type='tv'", 't.added_at DESC', 6),
    query("AND t.release_date>date('now')", 't.release_date ASC', 8),
    db.prepare(`SELECT g.slug,COALESCE(NULLIF(o.display_name,''),g.name) name,g.title_count FROM genres g LEFT JOIN taxonomy_overrides o ON o.kind='genre' AND o.slug=g.slug AND o.deleted_at IS NULL WHERE g.title_count>0 AND COALESCE(o.hidden,0)=0 ORDER BY COALESCE(o.ord,0),g.title_count DESC,name LIMIT 50`).all<{ slug: string; name: string; title_count: number }>(),
  ]);
  const shelf = async (pattern: string, order: string) =>
    (await db.prepare(`SELECT ${fields} FROM titles t JOIN providers p ON p.title_id=t.id AND p.title_type=t.type WHERE ${where} AND p.country='US' AND p.offer_type='stream' AND p.provider_name LIKE ? GROUP BY t.id ORDER BY ${order},t.id DESC LIMIT 10`).bind(pattern).all<TitleCard>()).results;
  const pinnedFirst = "CASE WHEN t.pinned=1 AND (t.pin_starts_at IS NULL OR datetime(t.pin_starts_at)<=datetime('now')) AND (t.pin_ends_at IS NULL OR datetime(t.pin_ends_at)>datetime('now')) THEN 1 ELSE 0 END DESC,t.popularity DESC";
  const [trendingMovies, trendingSeries, gems, netflix, prime, apple, recent, heroRows] = await Promise.all([
    query("AND t.type='movie'", 't.popularity DESC', 10),
    query("AND t.type='tv'", 't.popularity DESC', 10),
    query("AND t.vote_average>=7.5 AND t.vote_count>=200 AND t.vote_count<=2000", 't.vote_average DESC,t.vote_count ASC', 10),
    shelf('Netflix', 't.popularity DESC'), shelf('Amazon Prime%', 't.popularity DESC'), shelf('Apple TV%', 't.popularity DESC'),
    query('', 't.added_at DESC', 18),
    db.prepare(`SELECT ${fields},t.backdrop_r2,t.overview,t.genres FROM titles t WHERE ${where} ORDER BY ${pinnedFirst},t.id DESC LIMIT 1`).all<HeroTitle>(),
  ]);
  const hero = heroRows.results[0] ?? null;
  // Section-level deduplication (redesign mandate): the hero title and every
  // rendered shelf title appear at most once on the homepage. The raw
  // `trending` list stays untouched — it feeds the item-list schema and the
  // admin manual-section splits.
  const seen = new Set<string>();
  if (hero) seen.add(`${hero.type}:${hero.id}`);
  const take = (list: TitleCard[]) => list.filter(title => { const key = `${title.type}:${title.id}`; if (seen.has(key)) return false; seen.add(key); return true; });
  const recentD = take(recent), top10D = take(top10), trendingMoviesD = take(trendingMovies), trendingSeriesD = take(trendingSeries),
    gemsD = take(gems), upcomingD = take(upcoming), netflixD = take(netflix), primeD = take(prime),
    appleD = take(apple), moviesD = take(movies), seriesD = take(series), topratedD = take(toprated);
  // New Arrivals cards (owner choice, 2026-11-14): show the title's stored
  // IMDb score when one exists, the TMDb score otherwise. ratings_ext is
  // read directly here — the ratings_external flag gates only the detail
  // page's external-ratings strip, not this owner-requested card label.
  const imdbByKey = new Map<string, number>();
  if (recentD.length) {
    const pairs = recentD.map(() => '(title_id=? AND title_type=?)').join(' OR ');
    const binds: (string | number)[] = [];
    for (const title of recentD) binds.push(title.id, title.type);
    const rows = await db.prepare(`SELECT title_id,title_type,imdb FROM ratings_ext WHERE imdb IS NOT NULL AND (${pairs})`).bind(...binds).all<{ title_id: number; title_type: string; imdb: number }>();
    for (const row of rows.results) imdbByKey.set(`${row.title_type}:${row.title_id}`, row.imdb);
  }
  const arrivals = recentD.map(title => ({ ...title, imdb: imdbByKey.get(`${title.type}:${title.id}`) ?? null }));
  // A representative poster per genre (its most popular title) for poster-led tiles.
  const genres = genresRaw.results.map(row => ({ ...row, poster_r2: null as string | null }));
  if (genres.length) {
    const top = genres.slice(0, 12);
    const marks = top.map(() => '?').join(',');
    const posters = await db.prepare(`SELECT genre_slug,poster_r2 FROM (SELECT tg.genre_slug,t.poster_r2,ROW_NUMBER() OVER (PARTITION BY tg.genre_slug ORDER BY t.popularity DESC) rn FROM title_genres tg JOIN titles t ON t.id=tg.title_id AND t.type=tg.title_type WHERE tg.genre_slug IN (${marks}) AND t.poster_r2 IS NOT NULL AND ${where}) WHERE rn=1`).bind(...top.map(genre => genre.slug)).all<{ genre_slug: string; poster_r2: string }>();
    const bySlug = new Map(posters.results.map(row => [row.genre_slug, row.poster_r2]));
    for (const genre of genres) genre.poster_r2 = bySlug.get(genre.slug) ?? null;
  }
  return { trending, top10: top10D, toprated: topratedD, movies: moviesD, series: seriesD, upcoming: upcomingD, genres,
    hero, trendingMovies: trendingMoviesD, trendingSeries: trendingSeriesD, gems: gemsD, netflix: netflixD, prime: primeD, apple: appleD, recent: recentD, arrivals };
}

/** Every genre that has titles, for the /genres/ index page (no cap). */
export async function allGenres(db: D1Database) {
  const rows = (await db.prepare(`SELECT g.slug,COALESCE(NULLIF(o.display_name,''),g.name) name,g.title_count FROM genres g LEFT JOIN taxonomy_overrides o ON o.kind='genre' AND o.slug=g.slug AND o.deleted_at IS NULL WHERE g.title_count>0 AND COALESCE(o.hidden,0)=0 ORDER BY g.title_count DESC,name`).all<{ slug: string; name: string; title_count: number }>()).results;
  const genres = rows.map(row => ({ ...row, poster_r2: null as string | null }));
  if (genres.length) {
    const marks = genres.map(() => '?').join(',');
    const posters = await db.prepare(`SELECT genre_slug,poster_r2 FROM (SELECT tg.genre_slug,t.poster_r2,ROW_NUMBER() OVER (PARTITION BY tg.genre_slug ORDER BY t.popularity DESC) rn FROM title_genres tg JOIN titles t ON t.id=tg.title_id AND t.type=tg.title_type WHERE tg.genre_slug IN (${marks}) AND t.poster_r2 IS NOT NULL AND t.hidden=0 AND t.deleted=0 AND t.deleted_at IS NULL) WHERE rn=1`).bind(...genres.map(genre => genre.slug)).all<{ genre_slug: string; poster_r2: string }>();
    const bySlug = new Map(posters.results.map(row => [row.genre_slug, row.poster_r2]));
    for (const genre of genres) genre.poster_r2 = bySlug.get(genre.slug) ?? null;
  }
  return genres;
}

/** The /top-rated/ page: best audience scores first, movies then series. */
export async function topRatedTitles(db: D1Database, includeUngated = false, limit = 48) {
  const where = visible + (includeUngated ? '' : ' AND t.quality_gate=1');
  const query = async (type: 'movie' | 'tv') =>
    (await db.prepare(`SELECT ${fields} FROM titles t WHERE ${where} AND t.type=? AND t.vote_count>=100 ORDER BY t.vote_average DESC,t.vote_count DESC,t.id DESC LIMIT ?`).bind(type, limit).all<TitleCard>()).results;
  const [movies, series] = await Promise.all([query('movie'), query('tv')]);
  return { movies, series };
}

export const genreTileColors: Record<string, string> = { drama: '#6d4bd8', animation: '#d6336c', crime: '#0e7c86', comedy: '#c77400', action: '#d92f35', 'science-fiction': '#2470c9', horror: '#8e2434', thriller: '#345995', romance: '#c2437e', fantasy: '#5b5bd6', mystery: '#4a5568', adventure: '#1f7a4d', family: '#8a6d1f', history: '#7c5a2e', war: '#5a4632', western: '#9a6a33', music: '#7d3c98', documentary: '#3d6e63', 'tv-movie': '#546e7a' };
export const genreTileFallback = ['#3d5a80', '#6a4c93', '#2a9d8f', '#bc6c25', '#9d4edd'];
export const genreTileColor = (slug: string, index = 0) => genreTileColors[slug] ?? genreTileFallback[index % genreTileFallback.length];

export function titleUrl(title: Pick<TitleCard, 'type' | 'slug'>) {
  return `/${title.type === 'movie' ? 'movie' : 'tv'}/${encodeURIComponent(title.slug)}/`;
}
