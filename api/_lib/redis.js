// Optional Upstash Redis over its REST API (2.96.11), no npm dependency.
// Why: Neon Free meters compute awake time (100 CU-hours/month) and the
// automation runner + polling kept it awake 24/7 until the quota blew on
// 2026-12-19. Moving the every-minute automation state (and cache version
// stamps) to Redis lets Neon sleep between real reads/writes. Entirely
// opt-in: without UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN every
// caller falls back to the Neon KV exactly as before.
const url = () => String(process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').replace(/\/+$/, '');
const token = () => process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const configured = () => !!(url() && token());

// One REST round trip. Commands are arrays: ['GET', key], ['SET', key, value],
// ['SET', key, value, 'EX', seconds], ['INCR', key], ['DEL', key].
// Returns the result value; throws on transport/HTTP/Redis errors so callers
// can fall back to Neon.
async function cmd(args) {
  const res = await fetch(url() + '/' + args.map((a) => encodeURIComponent(String(a))).join('/'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token() },
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || json.error) {
    throw new Error('Upstash error (HTTP ' + res.status + ')' + (json && json.error ? ': ' + json.error : ''));
  }
  return json.result;
}

// Several commands in one round trip: POST /pipeline with [[...], [...]].
// Returns an array of results in order; throws if any command errored.
async function pipeline(commands) {
  if (!commands.length) return [];
  const res = await fetch(url() + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' },
    body: JSON.stringify(commands.map((c) => c.map(String))),
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(json)) throw new Error('Upstash pipeline error (HTTP ' + res.status + ')');
  return json.map((r) => {
    if (!r || r.error) throw new Error('Upstash error: ' + ((r && r.error) || 'unknown'));
    return r.result;
  });
}

const get = (key) => cmd(['GET', key]);
const set = (key, value, ttlSeconds) =>
  cmd(ttlSeconds ? ['SET', key, value, 'EX', Math.max(1, Math.round(ttlSeconds))] : ['SET', key, value]);
const incr = (key) => cmd(['INCR', key]);
const del = (key) => cmd(['DEL', key]);

module.exports = { configured, cmd, pipeline, get, set, incr, del };
