// Every in-flow area is a STACK of up to three units: the base placement
// plus its `_b` and `_c` partners, so different ad networks can run in
// the same area (the extras render only when filled — no empty boxes).
// Stacking stops at three on purpose: more units slow the page and
// collapse click rates. Areas per page were doubled on 2026-11-14 at the
// owner's request — home carries one dedicated area below each content
// section; the networks set no per-page cap for banner/native units, so
// the binding limits are the ones below. There is deliberately NO second
// popunder placement: one popunder per visit, from one network, is the
// rule every network's terms and rates depend on. Global formats render
// once per page (inpage_push may stack ONE partner, inpage_push_b).
export const adMap = {
  home: ['top_300x250', 'top_300x250_b', 'top_300x250_c', 'native', 'native_b', 'native_c', 'infeed', 'infeed_b', 'infeed_c', 'lower_300x250', 'lower_300x250_b', 'lower_300x250_c', 'sticky_320x50'],
  list: ['top_300x250', 'top_300x250_b', 'top_300x250_c', 'native', 'native_b', 'native_c', 'infeed', 'infeed_b', 'infeed_c', 'sticky_320x50'],
  detail: ['top_300x250', 'top_300x250_b', 'top_300x250_c', 'native', 'native_b', 'native_c', 'infeed', 'infeed_b', 'infeed_c', 'lower_300x250', 'lower_300x250_b', 'lower_300x250_c', 'sticky_320x50', 'popunder'],
  cast: ['top_300x250', 'top_300x250_b', 'top_300x250_c', 'native', 'native_b', 'native_c', 'sticky_320x50'],
  watch: ['top_300x250', 'top_300x250_b', 'top_300x250_c', 'native', 'native_b', 'native_c', 'infeed', 'infeed_b', 'infeed_c', 'sticky_320x50'],
  trailer: ['top_300x250', 'top_300x250_b', 'top_300x250_c', 'sticky_320x50'],
  search: ['native', 'native_b', 'native_c', 'sticky_320x50'],
  global: ['social_bar', 'inpage_push', 'inpage_push_b', 'interstitial', 'push_notifications'],
} as const;
export type AdPage = keyof typeof adMap;
export type AdPlacement = typeof adMap[AdPage][number];
export interface AdRecord {
  page_type: AdPage; placement: AdPlacement; code: string; enabled: number | boolean;
  deleted_at?: string | null; starts_at?: string | null; ends_at?: string | null; test_mode?: number | boolean;
}
interface AdEnvironment { DB: D1Database; CONFIG: KVNamespace; ADS_ENABLED?: string; }
export const adKey = (page: AdPage, placement: AdPlacement) => `ad:${page}:${placement}`;
export const adAllowed = (page: AdPage, placement: AdPlacement) => (adMap[page] as readonly string[]).includes(placement);
export function adActive(slot: AdRecord, now = new Date()) {
  if (slot.deleted_at) return false;
  if (!(slot.enabled === 1 || slot.enabled === true) || typeof slot.code !== 'string' || !slot.code.trim()) return false;
  for (const date of [slot.starts_at, slot.ends_at]) if (date && !Number.isFinite(Date.parse(date))) return false;
  return (!slot.starts_at || Date.parse(slot.starts_at) <= now.getTime()) && (!slot.ends_at || Date.parse(slot.ends_at) > now.getTime());
}
export async function readConfig(env: Pick<AdEnvironment, 'DB' | 'CONFIG'>, key: string): Promise<string | null> {
  try {
    const value = await env.CONFIG.get(`config:${key}`);
    if (value !== null) return value;
  } catch { /* Read-only D1 fallback. */ }
  const value = (await env.DB.prepare('SELECT value FROM config WHERE key=?').bind(key).first<{ value: string }>())?.value ?? null;
  // Write-through mirror (2026-12-15): keys never saved through admin were
  // absent from KV, so every page view fell through to D1 (~17 config
  // queries per view, 53k/day). Admin saves already mirror to KV, so
  // caching the D1 value ('' sentinel for a missing key) keeps the same
  // trust model and owner switches still take effect on save.
  try { await env.CONFIG.put(`config:${key}`, value ?? ''); } catch { /* KV is a mirror; D1 stays source of truth. */ }
  return value;
}
/** One resolver per request; no cross-request cache of owner-controlled switches. */
export function createAdResolver(env: AdEnvironment, authenticatedTest = false) {
  let settings: Promise<{ enabled: boolean; capHours: number }> | undefined;
  const formats = new Map<string, Promise<string | null>>();
  const slots = new Map<string, Promise<AdRecord | null>>();
  const loadSettings = () => settings ??= (async () => {
    const [master, cap] = await Promise.all([readConfig(env, 'ads_enabled'), readConfig(env, 'popunder_cap_hours')]);
    const hours = Number(cap);
    return { enabled: master === '1', capHours: Number.isFinite(hours) && hours >= 1 && hours <= 168 ? hours : 24 };
  })();
  return {
    async resolve(page: AdPage, placement: AdPlacement, now = new Date()) {
      // The platform flag is an absolute preview kill switch. In particular,
      // ?adtest=1 is not authorization to load an owner's test snippet.
      if (env.ADS_ENABLED !== '1' || !adAllowed(page, placement)) return null;
      try {
        const config = await loadSettings();
        if (!config.enabled) return null;
        const basePlacement = placement.replace(/_[bc]$/, '');
        const format = basePlacement === 'popunder' ? 'popunder' : basePlacement === 'social_bar' ? 'social' : basePlacement === 'sticky_320x50' ? 'sticky' : basePlacement === 'inpage_push' ? 'push' : basePlacement === 'interstitial' ? 'interstitial' : basePlacement === 'push_notifications' ? 'notifications' : ['native','infeed'].includes(basePlacement) ? 'native' : 'display';
        const formatKey = `ads_${format}_enabled`;
        if (!formats.has(formatKey)) formats.set(formatKey, readConfig(env, formatKey));
        if (await formats.get(formatKey) === '0') return null;
        const key = adKey(page, placement);
        let result = slots.get(key);
        if (!result) {
          result = (async () => {
            try {
              const mirrored: unknown = await env.CONFIG.get(key, 'json');
              if (mirrored !== null) {
                if (!mirrored || typeof mirrored !== 'object' || Array.isArray(mirrored)) return null;
                const slot = mirrored as AdRecord;
                return slot.page_type === page && slot.placement === placement ? slot : null;
              }
            } catch { /* Read-only fallback when KV is unavailable. */ }
            const row = await env.DB.prepare('SELECT page_type,placement,code,enabled,starts_at,ends_at,test_mode,deleted_at FROM ad_slots WHERE page_type=? AND placement=?').bind(page, placement).first<AdRecord>();
            // Write-through mirror (2026-12-16): slots never saved
            // through admin were absent from KV, so every render paid
            // one D1 query per placement. Admin saves already mirror
            // to KV; caching the D1 row (or a disabled sentinel for a
            // missing slot) keeps the same trust model.
            try {
              await env.CONFIG.put(key, JSON.stringify(row ?? { page_type: page, placement, code: '', enabled: 0 }));
            } catch { /* KV is a mirror; D1 stays source of truth. */ }
            return row;
          })();
          slots.set(key, result);
        }
        const slot = await result;
        if (!slot || !adActive(slot, now) || ((slot.test_mode === 1 || slot.test_mode === true) && !authenticatedTest)) return null;
        return { code: slot.code, capHours: config.capHours };
      } catch { return null; }
    },
  };
}
export function requestAds(locals: App.Locals, env: AdEnvironment) {
  // adTestAuthorized is set only by verified Access middleware (task 1.19).
  return locals.ads ??= createAdResolver(env, locals.adTestAuthorized === true);
}
