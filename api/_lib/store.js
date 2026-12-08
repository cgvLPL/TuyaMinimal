// Shared storage in a Neon Postgres database (added from Vercel's Storage tab).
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

const TABLE = 'tuyahome_kv';
const ACT = 'tuyahome_activity';
const url = () => process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.NEON_DATABASE_URL || '';
let backend = null; // tests inject an in-memory backend; production uses Neon below
const enabled = () => !!backend || !!url();

// Keys that must never be tenant-prefixed.
const GLOBAL = /^(tenant:|tenantemail:|tenants:|sess:|fail:|rl:|verify:|reset:|invite:)/;
function scoped(key) { return GLOBAL.test(key) ? key : ctx.prefix() + key; }

let sqlFn = null, ready = null;
function client() {
  if (!url()) throw new TuyaError('The database is not set up. See the README section "Sync and users".', 'no_storage', 503);
  if (!sqlFn) {
    let neon;
    try { ({ neon } = require('@neondatabase/serverless')); }
    catch (e) { throw new TuyaError('The Neon database driver is missing. Make sure package.json lists @neondatabase/serverless, then redeploy.', 'storage', 500); }
    sqlFn = neon(url());
  }
  return sqlFn;
}
async function q(text, params) {
  const sql = client();
  try {
    return await sql.query(text, params || []);
  } catch (e) {
    throw new TuyaError('Database error: ' + (e && e.message ? e.message : 'unknown'), 'storage', 502);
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
const be = () => backend || neonBackend;

// Public API: tenant-scoped unless the key is global (see GLOBAL above).
const getJSON = (key, fallback) => be().getJSON(scoped(key), fallback);
const setJSON = (key, value, ttl) => be().setJSON(scoped(key), value, ttl);
const del = (key) => be().del(scoped(key));
const count = (key) => be().count(scoped(key));
const incr = (key, ttl) => be().incr(scoped(key), ttl);
// Raw access for account management (keys already fully qualified).
const rawGetJSON = (key, fallback) => be().getJSON(key, fallback);
const rawSetJSON = (key, value, ttl) => be().setJSON(key, value, ttl);
const rawDel = (key) => be().del(key);
const deletePrefix = (prefix) => be().deletePrefix(prefix);
const listPrefix = (prefix) => be().listPrefix(prefix);
const addActivity = (e) => be().addActivity(Object.assign({ tenantId: ctx.tenantId() }, e));
const listActivity = (opts) => be().listActivity(Object.assign({ tenantId: ctx.tenantId() }, opts));
const deleteActivityTenant = (tenantId) => be().deleteActivityTenant(tenantId);

module.exports = {
  enabled, getJSON, setJSON, del, count, incr,
  rawGetJSON, rawSetJSON, rawDel, deletePrefix, listPrefix,
  addActivity, listActivity, deleteActivityTenant,
  _setBackendForTests(b) { backend = b; }
};
