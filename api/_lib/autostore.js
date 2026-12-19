// Automation-runner state (auto:meta / auto:prev / auto:pending /
// auto:wx:<homeId>) storage (2.96.11).
//
// With Upstash configured these keys live in Redis under home:<tenantPrefix>
// so the every-minute runner never wakes Neon in steady state. Without it
// they stay in the Neon KV exactly as before. First read after switching
// Redis on migrates the Neon copy over (pending delays queued before the
// switch still fire; the prev-state snapshot carries over so edge detection
// doesn't reset). If Redis errors mid-flight we fall back to Neon for that
// operation rather than failing the run — worst case a delayed action waits
// for Redis to come back, it is not lost from either store.
const ctx = require('./context');
const store = require('./store');
const redis = require('./redis');

const rkey = (key) => 'home:' + ctx.prefix() + key;
const parse = (raw, fallback) => {
  if (raw == null) return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
};

async function getJSON(key, fallback) {
  if (!redis.configured()) return store.getJSON(key, fallback);
  try {
    const raw = await redis.get(rkey(key));
    if (raw != null) return parse(raw, fallback);
    // Not in Redis yet: migrate the Neon copy once (see header).
    const fromNeon = await store.getJSON(key, null).catch(() => null);
    if (fromNeon != null) {
      await redis.set(rkey(key), JSON.stringify(fromNeon)).catch(() => null);
      return fromNeon;
    }
    return fallback;
  } catch (e) {
    console.error('autostore get ' + key + ':', e && e.message);
    return store.getJSON(key, fallback);
  }
}

async function setJSON(key, value, ttlSeconds) {
  if (!redis.configured()) return store.setJSON(key, value, ttlSeconds);
  try {
    await redis.set(rkey(key), JSON.stringify(value), ttlSeconds);
  } catch (e) {
    console.error('autostore set ' + key + ':', e && e.message);
    return store.setJSON(key, value, ttlSeconds);
  }
}

// Batch read for the runner's opening reads. With Redis this is one pipeline
// round trip (plus a Neon migration read only for keys Redis doesn't have
// yet); without it, parallel Neon reads.
async function getMany(entries) {
  // entries: [[key, fallback], …] → [value, …]
  if (!redis.configured()) {
    return Promise.all(entries.map(([k, fb]) => store.getJSON(k, fb)));
  }
  let raws;
  try {
    raws = await redis.pipeline(entries.map(([k]) => ['GET', rkey(k)]));
  } catch (e) {
    console.error('autostore getMany:', e && e.message);
    return Promise.all(entries.map(([k, fb]) => store.getJSON(k, fb)));
  }
  const out = new Array(entries.length);
  const missing = [];
  entries.forEach(([k, fb], i) => {
    if (raws[i] != null) out[i] = parse(raws[i], fb);
    else missing.push(i);
  });
  for (const i of missing) {
    const [k, fb] = entries[i];
    const fromNeon = await store.getJSON(k, null).catch(() => null);
    if (fromNeon != null) {
      await redis.set(rkey(k), JSON.stringify(fromNeon)).catch(() => null);
      out[i] = fromNeon;
    } else out[i] = fb;
  }
  return out;
}

// Batch write: [[key, value, ttlSeconds?], …]. One pipeline round trip with
// Redis; parallel Neon writes without.
async function setMany(entries) {
  if (!entries.length) return;
  if (!redis.configured()) {
    await Promise.all(entries.map(([k, v, ttl]) => store.setJSON(k, v, ttl)));
    return;
  }
  try {
    await redis.pipeline(entries.map(([k, v, ttl]) =>
      ttl ? ['SET', rkey(k), JSON.stringify(v), 'EX', Math.max(1, Math.round(ttl))]
          : ['SET', rkey(k), JSON.stringify(v)]));
  } catch (e) {
    console.error('autostore setMany:', e && e.message);
    await Promise.all(entries.map(([k, v, ttl]) => store.setJSON(k, v, ttl)));
  }
}

module.exports = { getJSON, setJSON, getMany, setMany, redisConfigured: redis.configured };
