// Short-lived in-memory cache shared by all endpoints of a warm serverless instance.
// Keys are tenant-prefixed (2.94.00): device/home IDs alone are not an
// isolation boundary between households. Owner keys stay unprefixed.
const ctx = require('./context');
const store = new Map();
const scoped = (key) => ctx.prefix() + key;
// Requests that arrive while the same lookup is already running wait for it instead of repeating it.
const inflight = new Map();
async function cached(rawKey, ttlMs, fn) {
  const key = scoped(rawKey);
  const hit = store.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    try {
      const value = await fn();
      store.set(key, { value, until: Date.now() + ttlMs });
      return value;
    } finally { inflight.delete(key); }
  })();
  inflight.set(key, p);
  return p;
}
function peek(rawKey) { const hit = store.get(scoped(rawKey)); return hit && hit.until > Date.now() ? hit.value : undefined; }
const SLOW = 60 * 1000;

// ---------- Remembered between cold starts (needs the database) ----------
// Homes, rooms, which devices are in which room, and IR remotes rarely change. A fresh server
// instance would have to ask Tuya for all of them again (several rounds of waiting), so they're
// also kept in the database as one small record and reused for a while. Only IDs and names are
// stored, never device keys. "Refresh now" in the app throws them away.
const DB_KEY = 'tuyacache'; // store.js prefixes this per tenant
const blobs = new Map(); // tenantId -> { p, blob, dirty }
function db() { return require('./store'); }
function blobState() {
  const id = ctx.tenantId();
  if (!blobs.has(id)) blobs.set(id, { p: null, blob: null, dirty: false });
  return blobs.get(id);
}
function loadPersisted() {
  if (!db().enabled()) return Promise.resolve(null);
  const st = blobState();
  if (!st.p) {
    st.p = db().getJSON(DB_KEY, {})
      .then((b) => (st.blob = b && typeof b === 'object' && !Array.isArray(b) ? b : {}))
      .catch(() => (st.blob = {}));
  }
  return st.p;
}
// Like cached(), but a database copy younger than maxAgeMs is used when memory has nothing.
async function persisted(key, maxAgeMs, fn) {
  const hit = store.get(scoped(key));
  if (hit && hit.until > Date.now()) return hit.value;
  const b = await loadPersisted();
  const e = b && b[key];
  if (e && typeof e.at === 'number' && Date.now() - e.at < maxAgeMs) {
    store.set(scoped(key), { value: e.value, until: Date.now() + SLOW });
    return e.value;
  }
  const value = await cached(key, SLOW, fn);
  const st = blobState();
  if (st.blob) { st.blob[key] = { at: Date.now(), value }; st.dirty = true; }
  return value;
}
// Drop one remembered entry (when it turned out to be out of date).
function forget(key) {
  store.delete(scoped(key));
  const st = blobState();
  if (st.blob && st.blob[key]) { delete st.blob[key]; st.dirty = true; }
}
// Every key that was remembered (so callers can start follow-up lookups early).
async function persistedKeys(prefix) {
  const b = await loadPersisted();
  return b ? Object.keys(b).filter((k) => k.startsWith(prefix)).map((k) => [k, b[k].value]) : [];
}
// Saves changes to the database: one small write, only when something was looked up again.
async function flushPersisted() {
  const st = blobState();
  if (!st.dirty || !st.blob) return;
  st.dirty = false;
  // Keep the record small: drop entries older than a day.
  for (const k of Object.keys(st.blob)) if (Date.now() - st.blob[k].at > 24 * 3600 * 1000) delete st.blob[k];
  try { await db().setJSON(DB_KEY, st.blob); } catch (e) { /* not critical */ }
}
function clear() {
  const pre = ctx.prefix();
  for (const k of Array.from(store.keys())) {
    if (pre ? k.startsWith(pre) : !k.startsWith('t:')) store.delete(k);
  }
  const st = blobState();
  if (db().enabled()) { st.blob = {}; st.p = Promise.resolve(st.blob); st.dirty = true; }
}

module.exports = { cached, peek, clear, SLOW, persisted, forget, persistedKeys, flushPersisted };
