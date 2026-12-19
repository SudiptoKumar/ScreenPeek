// ScreenPeek Insight — priority quota engine (PRD §5, docs/01).
//
// Raw storage is capped per UTC day (default 3,000 rows across clicks +
// events + sessions). Tier-1 countries are always stored first; other
// countries fill the quota only under the fill rule. Conversions are
// money records: always stored, never counted. Aggregates are counted by
// the callers regardless of this decision, so totals stay true even when
// raw storage is capped.
//
// State is one KV counter per UTC day: tr_quota:YYYY-MM-DD. Read-modify-
// write races may overshoot by a few rows under concurrency — accepted
// and documented in docs/01.

export type QuotaKind = 'click' | 'session' | 'event' | 'conversion';
export type Tier = 'tier1' | 'other';
export type QuotaDecision = 'store' | 'skip';

export interface QuotaRules {
  dailyCap: number;
  tier1Countries: string[];
  fillPct: number;
  fillAfterHourUtc: number;
}

export function classifyTier(country: string, tier1Countries: string[]): Tier {
  const value = (country || '').trim().toUpperCase();
  if (!value) return 'other';
  return tier1Countries.includes(value) ? 'tier1' : 'other';
}

/** Pure decision. `count` = raw rows already stored today. */
export function quotaDecision(count: number, rules: QuotaRules, tier: Tier, kind: QuotaKind, now: Date): QuotaDecision {
  if (kind === 'conversion') return 'store';
  if (count >= rules.dailyCap) return 'skip';
  if (tier === 'tier1') return 'store';
  const fillThreshold = Math.floor(rules.dailyCap * rules.fillPct / 100);
  if (count < fillThreshold) return 'store';
  const hour = now.getUTCHours();
  // Events are the lowest priority: in the late-fill window they join
  // only in the final hour (docs/01). Clicks and sessions use the plain
  // fill rule.
  if (kind === 'event') return hour >= 23 && count < rules.dailyCap ? 'store' : 'skip';
  return hour >= rules.fillAfterHourUtc && count < rules.dailyCap ? 'store' : 'skip';
}

export const quotaKey = (now: Date) => `tr_quota:${now.toISOString().slice(0, 10)}`;

export interface QuotaKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface QuotaResult {
  decision: QuotaDecision;
  /** Raw rows stored today after this decision. */
  count: number;
  tier: Tier;
  /** True when the cap has been reached today (drives tracking_degraded). */
  capped: boolean;
}

/**
 * Stateful engine over the KV day counter. `onDegradedChange` lets the
 * caller persist the tracking_degraded config flag when it flips.
 */
interface QuotaIsolateState { day: string; stored: number; total: number; unsynced: number }
// In-isolate counters (2026-12-20): decide() used to KV-put on EVERY
// event/click. KV free tier allows ~1,000 writes/day, so by mid-morning
// puts failed silently, the stored counter froze below the cap, and
// raw tracking storage ran uncapped — eating the D1 write budget that
// sync's gate then rested on. Now the counter lives in the isolate
// (seeded from KV once per day) and syncs to KV every 25 decisions;
// overshoot is bounded by ~25 x live isolates, same accepted-race
// spirit as the read-modify-write note above.
const isolateStates = new WeakMap<QuotaKv, QuotaIsolateState>();
const KV_SYNC_EVERY = 25;

export class QuotaEngine {
  private degraded = false;
  private kv: QuotaKv;
  private onDegradedChange?: (degraded: boolean) => Promise<void>;

  constructor(kv: QuotaKv, onDegradedChange?: (degraded: boolean) => Promise<void>) {
    this.kv = kv;
    this.onDegradedChange = onDegradedChange;
  }

  /** One KV value holds both counters ({s: stored, t: total attempts})
   * so a decision costs a single get + a single put. A legacy plain
   * number reads as both counters at that value. */
  private async readState(now: Date): Promise<{ stored: number; total: number }> {
    const raw = await this.kv.get(quotaKey(now));
    if (!raw) return { stored: 0, total: 0 };
    try {
      const parsed = JSON.parse(raw) as { s?: number; t?: number };
      if (typeof parsed?.s === 'number') return { stored: parsed.s, total: typeof parsed.t === 'number' ? parsed.t : parsed.s };
    } catch { /* fall through to the legacy shape */ }
    const numeric = Number(raw) || 0;
    return { stored: numeric, total: numeric };
  }

  async decide(input: { kind: QuotaKind; country: string }, rules: QuotaRules, now = new Date()): Promise<QuotaResult> {
    const tier = classifyTier(input.country, rules.tier1Countries);
    if (input.kind === 'conversion') return { decision: 'store', count: await this.count(now), tier, capped: false };
    const state = await this.isolateState(now);
    const decision = quotaDecision(state.stored, rules, tier, input.kind, now);
    const next = decision === 'store' ? state.stored + 1 : state.stored;
    state.stored = next; state.total += 1; state.unsynced += 1;
    if (state.unsynced >= KV_SYNC_EVERY || next >= rules.dailyCap) {
      state.unsynced = 0;
      try {
        await this.kv.put(quotaKey(now), JSON.stringify({ s: next, t: state.total }));
      } catch { /* a failed counter put never changes the decision */ }
    }
    if (decision === 'store' && this.degraded) { this.degraded = false; await this.onDegradedChange?.(false); }
    const capped = next >= rules.dailyCap;
    if (capped && !this.degraded) { this.degraded = true; await this.onDegradedChange?.(true); }
    return { decision, count: next, tier, capped };
  }

  private async isolateState(now: Date): Promise<QuotaIsolateState> {
    const day = now.toISOString().slice(0, 10);
    let state = isolateStates.get(this.kv);
    if (!state || state.day !== day) {
      const seed = await this.readState(now);
      state = { day, stored: seed.stored, total: seed.total, unsynced: 0 };
      isolateStates.set(this.kv, state);
    }
    return state;
  }

  async count(now = new Date()): Promise<number> {
    return (await this.isolateState(now)).stored;
  }

  async total(now = new Date()): Promise<number> {
    return (await this.isolateState(now)).total;
  }
}
