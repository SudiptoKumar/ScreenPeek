/** Public route policy; never redirects administrative/API/outbound handlers. */
export function redirectTarget(value: string, origin: string) {
  if (!value || value.length > 2048 || /[\\\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, origin);
    if (url.username || url.password || url.origin !== origin || !url.pathname.startsWith('/') || /^\/(?:admin|api|go)(?:\/|$)/.test(url.pathname)) return null;
    return url.pathname + url.search + url.hash;
  } catch { return null; }
}

// Redirects change only when the owner edits them, but the middleware
// checked D1 on EVERY public request — a query per page view, cache hit
// or not (2026-12-16 deep trim). Load the whole (small) table into an
// in-isolate memo for 5 minutes instead; a new redirect may lag up to
// 5 minutes per isolate. If the table ever grows past the cap, fall
// back to the per-path query so behaviour stays exact.
const REDIRECT_MEMO_TTL_MS = 300_000;
const REDIRECT_MEMO_CAP = 5000;
interface RedirectRow { from_path: string; to_target: string; type: number }
const redirectMemo = new WeakMap<D1Database, { at: number; value: Promise<Map<string, RedirectRow> | null> }>();

async function redirectTable(db: D1Database): Promise<Map<string, RedirectRow> | null> {
  const hit = redirectMemo.get(db);
  if (hit && Date.now() - hit.at < REDIRECT_MEMO_TTL_MS) return hit.value;
  const value = (async () => {
    const rows = (await db.prepare(
      `SELECT from_path,to_target,type FROM redirects WHERE deleted_at IS NULL LIMIT ${REDIRECT_MEMO_CAP + 1}`,
    ).all<RedirectRow>()).results;
    if (rows.length > REDIRECT_MEMO_CAP) return null;
    return new Map(rows.map(row => [row.from_path, row]));
  })();
  redirectMemo.set(db, { at: Date.now(), value });
  value.catch(() => { if (redirectMemo.get(db)?.value === value) redirectMemo.delete(db); });
  // Never memoize an empty table: the query reads ~0 rows, and the
  // first redirect an admin creates must take effect immediately.
  void value.then(map => { if (map && map.size === 0 && redirectMemo.get(db)?.value === value) redirectMemo.delete(db); }).catch(() => {});
  return value;
}

export async function storedRedirect(db: D1Database, path: string, origin: string) {
  const table = await redirectTable(db);
  const lookup = async (fromPath: string): Promise<RedirectRow | null> => table
    ? table.get(fromPath) ?? null
    : db.prepare('SELECT to_target,type FROM redirects WHERE from_path=? AND deleted_at IS NULL').bind(fromPath).first<RedirectRow>();
  let row = await lookup(path);
  if (!row && /^\/tv\/[^/]+\/season\//.test(path)) {
    const root = path.split('/').slice(0, 3).join('/') + '/';
    const parent = await lookup(root);
    if (parent && parent.type === 301) {
      const base = redirectTarget(parent.to_target, origin);
      if (base && base.startsWith('/tv/') && base.endsWith('/')) row = { from_path: path, type: 301, to_target: base + path.slice(root.length) };
    }
  }
  if (!row || row.type !== 301) return null;
  const target = redirectTarget(row.to_target, origin);
  return target && new URL(target, origin).pathname !== path ? target : null;
}
/** Approximate per-isolate batching; bounded paths and table avoid unbounded bot logs. */
const buffers = new WeakMap<D1Database, Map<string, number>>();
export async function recordNotFound(db: D1Database, path: string) {
  if (path.length > 250 || !/^\/[a-zA-Z0-9/_.,~-]*$/.test(path)) return;
  // Scanner junk (wp-admin, .php probes, …) is not a broken-link signal.
  if (/\.(?:php|env|asp|aspx|jsp|cgi)$/i.test(path) || /wp-admin|wp-login|xmlrpc|\.git\//i.test(path)) return;
  let buffer = buffers.get(db);
  if (!buffer) { buffer = new Map(); buffers.set(db, buffer); }
  if (buffer.size >= 40 && !buffer.has(path)) return;
  buffer.set(path, (buffer.get(path) || 0) + 1);
  if (buffer.size > 1 || [...buffer.values()].some(count => count > 1)) return;
  await new Promise(resolve => setTimeout(resolve, 5000));
  const rows = [...buffer]; buffer.clear();
  try {
    // One table-size check per flush instead of a COUNT(*) subquery
    // inside every upsert (each scanned up to 1,000 rows).
    const size = (await db.prepare('SELECT COUNT(*) AS count FROM notfound_log').first<{ count: number }>())?.count ?? 0;
    const statements = rows
      .filter(() => size < 1000)
      .map(([key, count]) => db.prepare(
        "INSERT INTO notfound_log(path,count,last_seen) VALUES(?,?,datetime('now')) ON CONFLICT(path) DO UPDATE SET count=count+excluded.count,last_seen=excluded.last_seen",
      ).bind(key, count));
    // At the cap, still bump counts for paths already logged.
    if (size >= 1000) {
      for (const [key, count] of rows) {
        statements.push(db.prepare(
          "UPDATE notfound_log SET count=count+?,last_seen=datetime('now') WHERE path=?",
        ).bind(count, key));
      }
    }
    if (statements.length) await db.batch(statements);
  } catch { /* Lost buffers are approximate; never interrupt a public response. */ }
}
