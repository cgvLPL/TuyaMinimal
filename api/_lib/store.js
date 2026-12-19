// Shared storage in a Neon Postgres database (added from Vercel's Storage tab),
// or in a Turso (libSQL/SQLite) database when TURSO_DATABASE_URL +
// TURSO_AUTH_TOKEN are set AND TURSO_ACTIVE=1 (2.96.13 groundwork, 2.96.14
// flag, for the migration off Neon Free's compute-hour metering). The flag
// lets the Turso credentials exist in the environment — so the temporary
// migrate-db endpoint can copy data into Turso — while the app itself keeps
// running on Neon exactly as before. Rollback is TURSO_ACTIVE off + redeploy.
// Used to sync settings across devices and to keep user accounts and sign-in sessions.
// Everything lives in one small key/value table that's created automatically.
//
// Multi-household (2.94.00): keys are namespaced by the request's tenant
// context. The owner household keeps the original unprefixed keys (settings,
// users, auto:*, tuyacache, …) so upgrading moves no data; public households
// get t:<tenantId>: prefixes. Account/session/rate-limit keys are global by
// design (they are looked up before a tenant context exists) and carry the
// tenant id inside their value instead.
const { TuyaError } = require('./tuya');
const ctx = require('./context');
const redis = require('./redis');

const TABLE = 'tuyahome_kv';
const ACT = 'tuyahome_activity';
const url = () => process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.NEON_DATABASE_URL || '';
const tursoUrl = () => process.env.TURSO_DATABASE_URL || '';
const tursoToken = () => process.env.TURSO_AUTH_TOKEN || '';
// Turso is configured when both its env vars are set. Local file:/:memory:
// URLs need no token (tests, local dev); a remote libsql:// URL without a
// token falls back to Neon rather than failing every request. Configured is
// not active: the app only runs on Turso once TURSO_ACTIVE=1 as well, so
// credentials can be staged (and data copied in) before the flip.
const tursoConfigured = () => !!tursoUrl() && (!!tursoToken() || /^(file:|:memory:)/.test(tursoUrl()));
const tursoActive = () => tursoConfigured() && process.env.TURSO_ACTIVE === '1';
let backend = null; // tests inject an in-memory backend; production uses Turso/Neon below
const enabled = () => !!backend || tursoActive() || !!url();

// Keys that must never be tenant-prefixed.
const GLOBAL = /^(tenant:|tenantemail:|tenants:|sess:|fail:|rl:|verify:|reset:|invite:)/;
function scoped(key) { return GLOBAL.test(key) ? key : ctx.prefix() + key; }

let sqlFn = null, ready = null;
function client() {
  if (!url()) throw new TuyaError('The database is not set up. Add Neon (DATABASE_URL) or Turso (TURSO_DATABASE_URL + TURSO_AUTH_TOKEN + TURSO_ACTIVE=1) — see the README section "Sync and users".', 'no_storage', 503);
  if (!sqlFn) {
    let neon;
    try { ({ neon } = require('@neondatabase/serverless')); }
    catch (e) { throw new TuyaError('The Neon database driver is missing. Make sure package.json lists @neondatabase/serverless, then redeploy.', 'storage', 500); }
    sqlFn = neon(url());
  }
  return sqlFn;
}
// What the user sees when the database fails (2.96.11). Neon quota errors
// arrive as raw JSON ("HTTP status 402 … exceeded the quota") and used to be
// pasted straight into toasts and device pages. Quota/402 and any JSON-shaped
// driver message become one plain sentence; the real error stays in the
// server logs. Short plain driver messages still pass through for diagnosis.
function dbErrorMessage(raw) {
  const msg = String(raw || 'unknown');
  if (/exceeded the quota|HTTP status 402|\b402\b.*quota|quota.*\b402\b/i.test(msg)) {
    return 'Database unavailable right now — try again later.';
  }
  if (/^\s*\{/.test(msg) || msg.length > 220) return 'Database unavailable right now — try again later.';
  return 'Database error: ' + msg;
}
async function q(text, params) {
  const sql = client();
  try {
    return await sql.query(text, params || []);
  } catch (e) {
    console.error('database error:', e && e.message);
    throw new TuyaError(dbErrorMessage(e && e.message), 'storage', 502);
  }
}
async function setup() {
  if (!ready) {
    ready = (async () => {
      await q(`CREATE TABLE IF NOT EXISTS ${TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)`);
      await q(`CREATE TABLE IF NOT EXISTS ${ACT} (id TEXT PRIMARY KEY, at BIGINT NOT NULL, user_id TEXT, user_name TEXT, home_id TEXT, kind TEXT, text TEXT NOT NULL)`);
      await q(`CREATE INDEX IF NOT EXISTS ${ACT}_at ON ${ACT} (at)`);
      // 2.94.00: activity rows belong to a household. Existing rows stay NULL = owner.
      await q(`ALTER TABLE ${ACT} ADD COLUMN IF NOT EXISTS tenant_id TEXT`);
      await q(`CREATE INDEX IF NOT EXISTS ${ACT}_tenant ON ${ACT} (tenant_id, at)`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// Activity log: who did what, kept for 30 days.
const KEEP_MS = 30 * 86400000;
async function neonAddActivity(e) {
  await setup();
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  await q(`INSERT INTO ${ACT} (id, at, user_id, user_name, home_id, kind, text, tenant_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, Date.now(), e.userId || null, e.userName || null, e.homeId || null, e.kind || null, String(e.text).slice(0, 200), e.tenantId || null]);
  if (Math.random() < 0.02) await q(`DELETE FROM ${ACT} WHERE at < $1`, [Date.now() - KEEP_MS]).catch(() => null);
}
// Entries for one home in this household, plus (for admins) household-global
// entries such as sign-ins and people changes. Owner rows predate tenant_id
// (NULL) and count as the owner's.
async function neonListActivity({ homeId, includeGlobal, before, limit, tenantId }) {
  await setup();
  const owner = !tenantId || tenantId === ctx.OWNER_TENANT;
  return q(`SELECT id, at, user_name, home_id, kind, text FROM ${ACT}
            WHERE (CASE WHEN $6 = 1 THEN (tenant_id IS NULL OR tenant_id = 'owner') ELSE tenant_id = $7 END)
              AND (home_id = $1 OR ($2 = 1 AND home_id IS NULL)) AND at < $3 AND at > $4
            ORDER BY at DESC LIMIT $5`,
    [homeId || '', includeGlobal ? 1 : 0, before || Date.now() + 1, Date.now() - KEEP_MS,
     Math.min(100, limit || 50), owner ? 1 : 0, tenantId || '']);
}
async function neonDeleteActivityTenant(tenantId) {
  await setup();
  await q(`DELETE FROM ${ACT} WHERE tenant_id = $1`, [tenantId]);
}

// Expired rows are ignored when read and cleared out now and then.
async function sweep() {
  if (Math.random() < 0.05) await q(`DELETE FROM ${TABLE} WHERE expires_at IS NOT NULL AND expires_at <= $1`, [Date.now()]).catch(() => null);
}

async function neonGetJSON(key, fallback) {
  await setup();
  const rows = await q(`SELECT value FROM ${TABLE} WHERE key = $1 AND (expires_at IS NULL OR expires_at > $2)`, [key, Date.now()]);
  if (!rows.length) return fallback;
  try { return JSON.parse(rows[0].value); } catch (e) { return fallback; }
}
async function neonSetJSON(key, value, ttlSeconds) {
  await setup();
  const expires = ttlSeconds ? Date.now() + ttlSeconds * 1000 : null;
  await q(`INSERT INTO ${TABLE} (key, value, expires_at) VALUES ($1, $2, $3)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
    [key, JSON.stringify(value), expires]);
  await sweep();
}
async function neonDel(key) {
  await setup();
  await q(`DELETE FROM ${TABLE} WHERE key = $1`, [key]);
}
async function neonCount(key) {
  await setup();
  const rows = await q(`SELECT value FROM ${TABLE} WHERE key = $1 AND (expires_at IS NULL OR expires_at > $2)`, [key, Date.now()]);
  return rows.length ? Number(rows[0].value) || 0 : 0;
}
// Counter that starts again from 1 once its time window has passed.
async function neonIncr(key, ttlSeconds) {
  await setup();
  const now = Date.now(), until = now + ttlSeconds * 1000;
  const rows = await q(`INSERT INTO ${TABLE} (key, value, expires_at) VALUES ($1, '1', $3)
    ON CONFLICT (key) DO UPDATE SET
      value = CASE WHEN ${TABLE}.expires_at IS NOT NULL AND ${TABLE}.expires_at <= $2 THEN '1'
                   ELSE CAST(CAST(${TABLE}.value AS INTEGER) + 1 AS TEXT) END,
      expires_at = CASE WHEN ${TABLE}.expires_at IS NOT NULL AND ${TABLE}.expires_at <= $2 THEN $3
                        ELSE ${TABLE}.expires_at END
    RETURNING value`, [key, now, until]);
  return rows.length ? Number(rows[0].value) : 1;
}
const likePrefix = (p) => p.replace(/[%_\\]/g, (c) => '\\' + c) + '%';
async function neonDeletePrefix(prefix) {
  await setup();
  await q(`DELETE FROM ${TABLE} WHERE key LIKE $1 ESCAPE '\\'`, [likePrefix(prefix)]);
}
async function neonListPrefix(prefix) {
  await setup();
  const rows = await q(`SELECT key, value FROM ${TABLE} WHERE key LIKE $1 ESCAPE '\\'
                        AND (expires_at IS NULL OR expires_at > $2) LIMIT 5000`, [likePrefix(prefix), Date.now()]);
  return rows.map((r) => {
    let value = null;
    try { value = JSON.parse(r.value); } catch (e) { /* keep null */ }
    return { key: r.key, value };
  });
}

const neonBackend = {
  getJSON: neonGetJSON, setJSON: neonSetJSON, del: neonDel, count: neonCount, incr: neonIncr,
  addActivity: neonAddActivity, listActivity: neonListActivity,
  deletePrefix: neonDeletePrefix, listPrefix: neonListPrefix,
  deleteActivityTenant: neonDeleteActivityTenant
};

// ---------- Turso (libSQL/SQLite) backend (2.96.13) ----------
// Same tables, same semantics as the Neon backend above; selected only when
// TURSO_DATABASE_URL + TURSO_AUTH_TOKEN are set and TURSO_ACTIVE=1
// (see tursoConfigured/tursoActive).
// Differences from the Postgres SQL: positional ? placeholders bound in
// textual order (listActivity/incr reference params out of order in the
// Neon versions — the arg arrays below follow the ? order in each string),
// tenant_id folded into CREATE TABLE (SQLite has no ADD COLUMN IF NOT
// EXISTS), and integer columns coerced to Number (libSQL's HTTP encoding
// can surface them as strings).
let tursoClient = null, tursoReady = null;
function turso() {
  if (!tursoClient) {
    let createClient;
    try { ({ createClient } = require('@libsql/client')); }
    catch (e) { throw new TuyaError('The Turso database driver is missing. Make sure package.json lists @libsql/client, then redeploy.', 'storage', 500); }
    tursoClient = createClient({ url: tursoUrl(), authToken: tursoToken() || undefined });
  }
  return tursoClient;
}
async function tq(text, params) {
  try {
    const rs = await turso().execute({ sql: text, args: params || [] });
    return rs.rows;
  } catch (e) {
    console.error('database error:', e && e.message);
    throw new TuyaError(dbErrorMessage(e && e.message), 'storage', 502);
  }
}
async function tursoSetup() {
  if (!tursoReady) {
    tursoReady = (async () => {
      await tq(`CREATE TABLE IF NOT EXISTS ${TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)`);
      await tq(`CREATE TABLE IF NOT EXISTS ${ACT} (id TEXT PRIMARY KEY, at BIGINT NOT NULL, user_id TEXT, user_name TEXT, home_id TEXT, kind TEXT, text TEXT NOT NULL, tenant_id TEXT)`);
      await tq(`CREATE INDEX IF NOT EXISTS ${ACT}_at ON ${ACT} (at)`);
      await tq(`CREATE INDEX IF NOT EXISTS ${ACT}_tenant ON ${ACT} (tenant_id, at)`);
    })().catch((e) => { tursoReady = null; throw e; });
  }
  return tursoReady;
}
async function tursoAddActivity(e) {
  await tursoSetup();
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  await tq(`INSERT INTO ${ACT} (id, at, user_id, user_name, home_id, kind, text, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, Date.now(), e.userId || null, e.userName || null, e.homeId || null, e.kind || null, String(e.text).slice(0, 200), e.tenantId || null]);
  if (Math.random() < 0.02) await tq(`DELETE FROM ${ACT} WHERE at < ?`, [Date.now() - KEEP_MS]).catch(() => null);
}
async function tursoListActivity({ homeId, includeGlobal, before, limit, tenantId }) {
  await tursoSetup();
  const owner = !tenantId || tenantId === ctx.OWNER_TENANT;
  const rows = await tq(`SELECT id, at, user_name, home_id, kind, text FROM ${ACT}
            WHERE (CASE WHEN ? = 1 THEN (tenant_id IS NULL OR tenant_id = 'owner') ELSE tenant_id = ? END)
              AND (home_id = ? OR (? = 1 AND home_id IS NULL)) AND at < ? AND at > ?
            ORDER BY at DESC LIMIT ?`,
    [owner ? 1 : 0, tenantId || '', homeId || '', includeGlobal ? 1 : 0,
     before || Date.now() + 1, Date.now() - KEEP_MS, Math.min(100, limit || 50)]);
  return rows.map((r) => ({ id: r.id, at: Number(r.at), user_name: r.user_name, home_id: r.home_id, kind: r.kind, text: r.text }));
}
async function tursoDeleteActivityTenant(tenantId) {
  await tursoSetup();
  await tq(`DELETE FROM ${ACT} WHERE tenant_id = ?`, [tenantId]);
}
async function tursoSweep() {
  if (Math.random() < 0.05) await tq(`DELETE FROM ${TABLE} WHERE expires_at IS NOT NULL AND expires_at <= ?`, [Date.now()]).catch(() => null);
}
async function tursoGetJSON(key, fallback) {
  await tursoSetup();
  const rows = await tq(`SELECT value FROM ${TABLE} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`, [key, Date.now()]);
  if (!rows.length) return fallback;
  try { return JSON.parse(rows[0].value); } catch (e) { return fallback; }
}
async function tursoSetJSON(key, value, ttlSeconds) {
  await tursoSetup();
  const expires = ttlSeconds ? Date.now() + ttlSeconds * 1000 : null;
  await tq(`INSERT INTO ${TABLE} (key, value, expires_at) VALUES (?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
    [key, JSON.stringify(value), expires]);
  await tursoSweep();
}
async function tursoDel(key) {
  await tursoSetup();
  await tq(`DELETE FROM ${TABLE} WHERE key = ?`, [key]);
}
async function tursoCount(key) {
  await tursoSetup();
  const rows = await tq(`SELECT value FROM ${TABLE} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`, [key, Date.now()]);
  return rows.length ? Number(rows[0].value) || 0 : 0;
}
async function tursoIncr(key, ttlSeconds) {
  await tursoSetup();
  const now = Date.now(), until = now + ttlSeconds * 1000;
  const rows = await tq(`INSERT INTO ${TABLE} (key, value, expires_at) VALUES (?, '1', ?)
    ON CONFLICT (key) DO UPDATE SET
      value = CASE WHEN ${TABLE}.expires_at IS NOT NULL AND ${TABLE}.expires_at <= ? THEN '1'
                   ELSE CAST(CAST(${TABLE}.value AS INTEGER) + 1 AS TEXT) END,
      expires_at = CASE WHEN ${TABLE}.expires_at IS NOT NULL AND ${TABLE}.expires_at <= ? THEN ?
                        ELSE ${TABLE}.expires_at END
    RETURNING value`, [key, until, now, now, until]);
  return rows.length ? Number(rows[0].value) : 1;
}
async function tursoDeletePrefix(prefix) {
  await tursoSetup();
  await tq(`DELETE FROM ${TABLE} WHERE key LIKE ? ESCAPE '\\'`, [likePrefix(prefix)]);
}
async function tursoListPrefix(prefix) {
  await tursoSetup();
  const rows = await tq(`SELECT key, value FROM ${TABLE} WHERE key LIKE ? ESCAPE '\\'
                        AND (expires_at IS NULL OR expires_at > ?) LIMIT 5000`, [likePrefix(prefix), Date.now()]);
  return rows.map((r) => {
    let value = null;
    try { value = JSON.parse(r.value); } catch (e) { /* keep null */ }
    return { key: r.key, value };
  });
}
const tursoBackend = {
  getJSON: tursoGetJSON, setJSON: tursoSetJSON, del: tursoDel, count: tursoCount, incr: tursoIncr,
  addActivity: tursoAddActivity, listActivity: tursoListActivity,
  deletePrefix: tursoDeletePrefix, listPrefix: tursoListPrefix,
  deleteActivityTenant: tursoDeleteActivityTenant
};
const be = () => backend || (tursoActive() ? tursoBackend : neonBackend);

// ---------- Raw row access for the temporary migrate-db endpoint (2.96.14) --
// Whole-table reads/writes for copying between Neon and Turso server-side,
// where both credential sets already live. Rows are plain objects with
// integer columns coerced to Number (or null); expires_at is preserved
// verbatim so sessions/counters survive the move. Remove with the endpoint
// once the migration is done.
const ACT_COLS = ['id', 'at', 'user_id', 'user_name', 'home_id', 'kind', 'text', 'tenant_id'];
const normKv = (r) => ({ key: r.key, value: r.value, expires_at: r.expires_at == null ? null : Number(r.expires_at) });
const normAct = (r) => ({
  id: r.id, at: Number(r.at), user_id: r.user_id || null, user_name: r.user_name || null,
  home_id: r.home_id || null, kind: r.kind || null, text: r.text, tenant_id: r.tenant_id || null
});
const chunks = (rows, n) => { const out = []; for (let i = 0; i < rows.length; i += n) out.push(rows.slice(i, i + n)); return out; };

const neonRaw = {
  configured: () => !!url(),
  async counts() {
    await setup();
    const kv = await q(`SELECT COUNT(*) AS n FROM ${TABLE}`);
    const act = await q(`SELECT COUNT(*) AS n FROM ${ACT}`);
    return { kv: Number(kv[0].n), activity: Number(act[0].n) };
  },
  async listAllKv() { await setup(); return (await q(`SELECT key, value, expires_at FROM ${TABLE}`)).map(normKv); },
  async listAllActivity() { await setup(); return (await q(`SELECT ${ACT_COLS.join(', ')} FROM ${ACT}`)).map(normAct); },
  async upsertKvRows(rows) {
    await setup();
    for (const part of chunks(rows, 100)) {
      const params = [], tuples = part.map((r, i) => {
        params.push(r.key, r.value, r.expires_at == null ? null : Number(r.expires_at));
        const b = i * 3; return `($${b + 1}, $${b + 2}, $${b + 3})`;
      });
      await q(`INSERT INTO ${TABLE} (key, value, expires_at) VALUES ${tuples.join(', ')}
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`, params);
    }
    return rows.length;
  },
  async insertActivityRows(rows) {
    await setup();
    for (const part of chunks(rows, 100)) {
      const params = [], tuples = part.map((r, i) => {
        for (const c of ACT_COLS) params.push(c === 'at' ? Number(r.at) : (r[c] == null ? null : r[c]));
        const b = i * ACT_COLS.length;
        return '(' + ACT_COLS.map((_, j) => '$' + (b + j + 1)).join(', ') + ')';
      });
      await q(`INSERT INTO ${ACT} (${ACT_COLS.join(', ')}) VALUES ${tuples.join(', ')} ON CONFLICT (id) DO NOTHING`, params);
    }
    return rows.length;
  }
};

const tursoRaw = {
  configured: () => tursoConfigured(),
  async counts() {
    await tursoSetup();
    const kv = await tq(`SELECT COUNT(*) AS n FROM ${TABLE}`);
    const act = await tq(`SELECT COUNT(*) AS n FROM ${ACT}`);
    return { kv: Number(kv[0].n), activity: Number(act[0].n) };
  },
  async listAllKv() { await tursoSetup(); return (await tq(`SELECT key, value, expires_at FROM ${TABLE}`)).map(normKv); },
  async listAllActivity() { await tursoSetup(); return (await tq(`SELECT ${ACT_COLS.join(', ')} FROM ${ACT}`)).map(normAct); },
  async upsertKvRows(rows) {
    await tursoSetup();
    for (const part of chunks(rows, 200)) {
      try {
        await turso().batch(part.map((r) => ({
          sql: `INSERT INTO ${TABLE} (key, value, expires_at) VALUES (?, ?, ?)
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
          args: [r.key, r.value, r.expires_at == null ? null : Number(r.expires_at)]
        })), 'write');
      } catch (e) {
        console.error('database error:', e && e.message);
        throw new TuyaError(dbErrorMessage(e && e.message), 'storage', 502);
      }
    }
    return rows.length;
  },
  async insertActivityRows(rows) {
    await tursoSetup();
    for (const part of chunks(rows, 200)) {
      try {
        await turso().batch(part.map((r) => ({
          sql: `INSERT INTO ${ACT} (${ACT_COLS.join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
          args: ACT_COLS.map((c) => (c === 'at' ? Number(r.at) : (r[c] == null ? null : r[c])))
        })), 'write');
      } catch (e) {
        console.error('database error:', e && e.message);
        throw new TuyaError(dbErrorMessage(e && e.message), 'storage', 502);
      }
    }
    return rows.length;
  }
};

let rawOverride = null; // tests inject fake raw backends
const raw = () => rawOverride || { neon: neonRaw, turso: tursoRaw };

// ---------- In-memory read-through cache (2.96.11) ----------
// Neon Free meters compute awake time; polling and the automation runner
// used to read these keys every few seconds/minutes, so the compute never
// suspended and the 100 CU-hour quota blew mid-December. Hot, rarely
// changing records are now kept in the warm instance's memory:
//   settings            10 min, only when the caller opts in ({cached:true})
//                       — edit routes keep reading fresh so a stale base can
//                       never clobber a newer save; poll/runner reads opt in.
//   svc:* creds, eWeLink token/creds, Tapo session/creds   5 min
//   tenant:*, tenants:index, tenants:signup-paused         5 min
// Writes through this module update the cached copy at once (same instance
// reads its own writes immediately) and, when Upstash is configured, bump a
// Redis version stamp so other instances notice on their next read and
// re-read Neon once — that keeps cross-instance staleness near zero in the
// Redis deployment, and bounded by the TTL without it. {fresh:true} bypasses
// and refreshes the cache (mutation paths that must not work from a stale
// base). Cached values are cloned in and out: callers mutate what they read.
const CACHE_TTL = [
  [/^settings$/, 10 * 60 * 1000, true],           // opt-in only
  [/^(sess:|users$)/, 5 * 60 * 1000, true],       // opt-in only (auth reads)
  [/^(svc:|ewelink:(token|creds)$|tapo:(session|creds)$)/, 5 * 60 * 1000, false],
  [/^(tenant:|tenants:)/, 5 * 60 * 1000, false]
];
// With Redis version stamps governing freshness, a cached copy does not need
// to expire on a timer at all — expiring every 5 minutes would wake Neon
// every 5 minutes and defeat the suspend this cache exists to create. So
// when Redis answers, the version stamp decides; the TTL is the fallback
// bound for the no-Redis deployment (and Redis outages).
const memCache = new Map();   // scopedKey -> { value|MISSING, until, ver }
const memInflight = new Map();
const MISSING = Symbol('missing');
const clone = (v) => (v === MISSING || v == null ? v : JSON.parse(JSON.stringify(v)));
function cacheRule(unscopedKey) {
  for (const [re, ttl, optIn] of CACHE_TTL) if (re.test(unscopedKey)) return { ttl, optIn };
  return null;
}
const verKey = (scopedKey) => 'home:ver:' + scopedKey;
async function bumpVersion(scopedKey) {
  if (!redis.configured()) return;
  try { await redis.incr(verKey(scopedKey)); } catch (e) { /* TTL still bounds staleness */ }
}
async function readVersion(scopedKey) {
  if (!redis.configured()) return null;
  try {
    const v = await redis.get(verKey(scopedKey));
    return v == null ? 0 : Number(v) || 0;
  } catch (e) { return null; } // Redis hiccup: serve cache until TTL
}
async function cachedGet(scopedKey, unscopedKey, fallback, opts) {
  const rule = cacheRule(unscopedKey);
  if (!rule || (rule.optIn && !(opts && opts.cached)) || (opts && opts.fresh)) {
    const ver = rule ? await readVersion(scopedKey) : null; // version first: a write racing us then reads as newer
    const value = await be().getJSON(scopedKey, MISSING);
    if (rule) { // keep the cache warm/fresh even on a bypass read
      memCache.set(scopedKey, { value: clone(value), until: Date.now() + rule.ttl, ver });
    }
    return value === MISSING ? fallback : value;
  }
  const hit = memCache.get(scopedKey);
  if (hit) {
    const ver = await readVersion(scopedKey);
    if (ver !== null && hit.ver !== null && ver === hit.ver) {
      return hit.value === MISSING ? fallback : clone(hit.value);
    }
    if (ver === null && hit.until > Date.now()) {
      return hit.value === MISSING ? fallback : clone(hit.value);
    }
    // Another instance wrote (or TTL expired without Redis): re-read once.
  }
  if (memInflight.has(scopedKey)) {
    const value = await memInflight.get(scopedKey);
    return value === MISSING ? fallback : clone(value);
  }
  const p = (async () => {
    const ver = await readVersion(scopedKey);
    const value = await be().getJSON(scopedKey, MISSING);
    memCache.set(scopedKey, { value: clone(value), until: Date.now() + rule.ttl, ver });
    return value;
  })();
  memInflight.set(scopedKey, p);
  try {
    const value = await p;
    return value === MISSING ? fallback : clone(value);
  } finally { memInflight.delete(scopedKey); }
}
async function cachedSet(scopedKey, unscopedKey, value, ttl) {
  const rule = cacheRule(unscopedKey);
  await be().setJSON(scopedKey, value, ttl);
  if (rule && !ttl) {
    memCache.set(scopedKey, { value: clone(value), until: Date.now() + rule.ttl, ver: null });
    await bumpVersion(scopedKey);
    const hit = memCache.get(scopedKey);
    if (hit) hit.ver = await readVersion(scopedKey);
  } else if (rule) {
    memCache.delete(scopedKey);
  }
}
async function cachedDel(scopedKey, unscopedKey) {
  memCache.delete(scopedKey);
  await be().del(scopedKey);
  if (cacheRule(unscopedKey)) await bumpVersion(scopedKey);
}

// Public API: tenant-scoped unless the key is global (see GLOBAL above).
const getJSON = (key, fallback, opts) => cachedGet(scoped(key), key, fallback, opts);
const setJSON = (key, value, ttl) => cachedSet(scoped(key), key, value, ttl);
const del = (key) => cachedDel(scoped(key), key);
const count = (key) => be().count(scoped(key));
const incr = (key, ttl) => be().incr(scoped(key), ttl);
// Raw access for account management (keys already fully qualified).
const rawGetJSON = (key, fallback, opts) => cachedGet(key, key, fallback, opts);
const rawSetJSON = (key, value, ttl) => cachedSet(key, key, value, ttl);
const rawDel = (key) => cachedDel(key, key);
const deletePrefix = async (prefix) => {
  for (const k of Array.from(memCache.keys())) if (k.startsWith(prefix)) memCache.delete(k);
  return be().deletePrefix(prefix);
};
const listPrefix = (prefix) => be().listPrefix(prefix);
const addActivity = (e) => be().addActivity(Object.assign({ tenantId: ctx.tenantId() }, e));
const listActivity = (opts) => be().listActivity(Object.assign({ tenantId: ctx.tenantId() }, opts));
const deleteActivityTenant = (tenantId) => be().deleteActivityTenant(tenantId);

module.exports = {
  enabled, getJSON, setJSON, del, count, incr,
  rawGetJSON, rawSetJSON, rawDel, deletePrefix, listPrefix,
  addActivity, listActivity, deleteActivityTenant,
  // Temporary migration support (2.96.14): raw whole-table access for the
  // migrate-db endpoint, backend state for its status op, and a cache clear
  // so merged rows are not masked by this instance's read-through cache.
  _raw: raw,
  _backendState: () => ({
    neonConfigured: !!url(),
    tursoConfigured: tursoConfigured(),
    tursoActive: tursoActive(),
    active: backend ? 'test' : (tursoActive() ? 'turso' : (!!url() ? 'neon' : 'none'))
  }),
  clearCache() { memCache.clear(); memInflight.clear(); },
  _setBackendForTests(b) { backend = b; memCache.clear(); memInflight.clear(); },
  _setRawForTests(r) { rawOverride = r; },
  _dbErrorMessage: dbErrorMessage,
  _clearCacheForTests() { memCache.clear(); memInflight.clear(); }
};
