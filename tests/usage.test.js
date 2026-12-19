// Database-usage tests (2.96.11): in-memory caches, auto-state store
// (Neon fallback + Upstash), friendly DB errors, auto-run write diet.
// Plain node, no deps:  node tests/usage.test.js
'use strict';
const assert = require('assert');
const crypto = require('crypto');

process.env.APP_PASSWORD = 'owner-password';
process.env.TUYA_CLIENT_ID = 'ownerclientid123';
process.env.TUYA_CLIENT_SECRET = 'ownersecret0123456789abcdef0123';
process.env.TUYA_UID = 'owneruid123';
process.env.TUYA_REGION = 'sg';
process.env.TENANT_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.AUTO_RUN_SECRET = 'test-auto-secret';
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

// ---- counting fake Neon backend ----
const kv = new Map();
const counts = { get: 0, set: 0, del: 0, activity: 0 };
const backend = {
  async getJSON(key, fallback) {
    counts.get++;
    const e = kv.get(key);
    if (!e || (e.expires && e.expires <= Date.now())) return fallback;
    return JSON.parse(JSON.stringify(e.value));
  },
  async setJSON(key, value, ttl) {
    counts.set++;
    kv.set(key, { value: JSON.parse(JSON.stringify(value)), expires: ttl ? Date.now() + ttl * 1000 : null });
  },
  async del(key) { counts.del++; kv.delete(key); },
  async count() { return 0; },
  async incr() { return 1; },
  async addActivity() { counts.activity++; },
  async listActivity() { return []; },
  async deletePrefix(prefix) { for (const k of Array.from(kv.keys())) if (k.startsWith(prefix)) kv.delete(k); },
  async listPrefix(prefix) {
    return Array.from(kv.entries()).filter(([k]) => k.startsWith(prefix))
      .map(([key, e]) => ({ key, value: JSON.parse(JSON.stringify(e.value)) }));
  },
  async deleteActivityTenant() {}
};
const store = require('../api/_lib/store');
store._setBackendForTests(backend);
const ctx = require('../api/_lib/context');
const autostore = require('../api/_lib/autostore');

// ---- fake Upstash REST (fetch stub) ----
const redisData = new Map();
let redisDown = false;
global.fetch = async (url, opts) => {
  const u = new URL(url);
  if (u.host.includes('tuya') || u.host.includes('iotbing')) {
    const result = u.pathname === '/v1.0/token' ? { access_token: 'tok', expire_time: 7200 } : true;
    return { ok: true, status: 200, json: async () => ({ success: true, result }) };
  }
  if (u.host !== 'redis.test') throw new Error('unexpected fetch ' + url);
  if (redisDown) return { ok: false, status: 500, json: async () => ({ error: 'down' }) };
  const run = (args) => {
    const [cmd, key, val, ex, secs] = args.map(String);
    if (cmd === 'GET') return redisData.has(key) ? redisData.get(key) : null;
    if (cmd === 'SET') { redisData.set(key, val); return 'OK'; }
    if (cmd === 'INCR') { const n = (Number(redisData.get(key)) || 0) + 1; redisData.set(key, String(n)); return n; }
    if (cmd === 'DEL') { redisData.delete(key); return 1; }
    throw new Error('bad redis cmd ' + cmd);
  };
  if (u.pathname === '/pipeline') {
    const cmds = JSON.parse(opts.body);
    return { ok: true, status: 200, json: async () => cmds.map((c) => ({ result: run(c) })) };
  }
  const args = u.pathname.split('/').slice(1).map(decodeURIComponent);
  return { ok: true, status: 200, json: async () => ({ result: run(args) }) };
};

let passed = 0;
function ok(cond, label) { assert(cond, label); passed++; console.log('  ok - ' + label); }
const owner = (fn) => ctx.run({ tenantId: 'owner', tuyaCfg: null, tenant: null }, fn);

(async () => {
  console.log('friendly database errors');
  const quota = 'Server error (HTTP status 402): {"message":"Your account or project has exceeded the quota. Upgrade your plan to increase limits.","code":""}';
  ok(store._dbErrorMessage(quota) === 'Database unavailable right now — try again later.', 'quota 402 JSON becomes plain sentence');
  ok(store._dbErrorMessage('{"message":"boom"}') === 'Database unavailable right now — try again later.', 'JSON-shaped driver error hidden');
  ok(store._dbErrorMessage('connection reset') === 'Database error: connection reset', 'short plain error passes through');

  console.log('settings cache (opt-in)');
  await owner(async () => {
    await store.setJSON('settings', { icons: {}, name: 'v1' });
    counts.get = 0;
    const a = await store.getJSON('settings', {}, { cached: true });
    const b = await store.getJSON('settings', {}, { cached: true });
    ok(a.name === 'v1' && b.name === 'v1' && counts.get === 0, 'cached settings reads skip the database (write-through)');
    a.name = 'mutated';
    const c = await store.getJSON('settings', {}, { cached: true });
    ok(c.name === 'v1', 'mutating a returned copy does not pollute the cache');
    // External writer (another instance) changes Neon directly:
    kv.set('settings', { value: { icons: {}, name: 'v2' }, expires: null });
    const d = await store.getJSON('settings', {}, { cached: true });
    ok(d.name === 'v1', 'without Redis, cross-instance change waits for TTL (documented tradeoff)');
    const e = await store.getJSON('settings', {});
    ok(e.name === 'v2', 'non-opt-in (edit-route) read is always fresh');
    const f = await store.getJSON('settings', {}, { cached: true });
    ok(f.name === 'v2', 'fresh read re-warms the cache');
    await store.setJSON('settings', { icons: {}, name: 'v3' });
    const g = await store.getJSON('settings', {}, { cached: true });
    ok(g.name === 'v3', 'same-instance write visible at once');
  });

  console.log('creds/tenant cache (default-on)');
  await owner(async () => {
    await store.setJSON('svc:govee', { label: 'G', box: 'x' });
    counts.get = 0;
    await store.getJSON('svc:govee', null);
    await store.getJSON('svc:govee', null);
    ok(counts.get === 0, 'service creds reads served from memory');
    kv.set('svc:govee', { value: { label: 'G2', box: 'y' }, expires: null });
    const stale = await store.getJSON('svc:govee', null);
    const fresh = await store.getJSON('svc:govee', null, { fresh: true });
    ok(stale.label === 'G' && fresh.label === 'G2', '{fresh:true} bypasses for rotation retry');
    await store.del('svc:govee');
    const gone = await store.getJSON('svc:govee', null);
    ok(gone === null, 'delete invalidates the cache');
  });
  await store.rawSetJSON('tenant:h_1', { id: 'h_1', disabled: false });
  counts.get = 0;
  await store.rawGetJSON('tenant:h_1', null);
  await store.rawGetJSON('tenant:h_1', null);
  ok(counts.get === 0, 'tenant record reads served from memory');
  const missing1 = await store.rawGetJSON('tenant:nope', null);
  counts.get = 0;
  const missing2 = await store.rawGetJSON('tenant:nope', null);
  ok(missing1 === null && missing2 === null && counts.get === 0, 'missing tenant cached too');

  console.log('autostore without Redis = Neon KV');
  await owner(async () => {
    await autostore.setJSON('auto:pending', [{ fireAt: 1 }]);
    ok(kv.has('auto:pending'), 'pending written to Neon when Redis unset');
    const p = await autostore.getJSON('auto:pending', []);
    ok(p.length === 1, 'pending read back from Neon');
    const [m, pr] = await autostore.getMany([['auto:meta', {}], ['auto:prev', {}]]);
    ok(m && pr, 'getMany fallbacks work without Redis');
  });

  console.log('autostore with Redis');
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  await owner(async () => {
    // auto:pending exists only in Neon -> migrated on first Redis read.
    const p = await autostore.getJSON('auto:pending', []);
    ok(p.length === 1 && redisData.has('home:auto:pending'), 'pending migrated Neon -> Redis on first read');
    await autostore.setMany([['auto:prev', { d1: { switch_1: true } }], ['auto:meta', { lastRun: 5, fired: {} }]]);
    ok(redisData.has('home:auto:prev') && redisData.has('home:auto:meta'), 'setMany writes home:-prefixed Redis keys');
    counts.get = 0; counts.set = 0;
    const [meta, pending, prev] = await autostore.getMany([['auto:meta', {}], ['auto:pending', []], ['auto:prev', {}]]);
    ok(meta.lastRun === 5 && pending.length === 1 && prev.d1.switch_1 === true, 'getMany reads Redis batch');
    ok(counts.get === 0 && counts.set === 0, 'steady-state auto-state touches Neon zero times');
    // Tenant prefixing.
    await ctx.run({ tenantId: 'h_9', tuyaCfg: null, tenant: null }, async () => {
      await autostore.setJSON('auto:meta', { lastRun: 9 });
    });
    ok(redisData.has('home:t:h_9:auto:meta'), 'tenant auto-state namespaced in Redis');
    // Redis down -> Neon fallback, no throw.
    redisDown = true;
    await autostore.setJSON('auto:prev', { d2: {} });
    ok(kv.get('auto:prev') && kv.get('auto:prev').value.d2, 'Redis outage falls back to Neon write');
    const back = await autostore.getJSON('auto:prev', {});
    ok(back && back.d2, 'Redis outage falls back to Neon read');
    redisDown = false;
  });

  console.log('settings version stamp (Redis)');
  await owner(async () => {
    store._clearCacheForTests();
    await store.setJSON('settings', { icons: {}, name: 'r1' });
    const a = await store.getJSON('settings', {}, { cached: true });
    ok(a.name === 'r1', 'cached read after write');
    // Another instance: writes Neon + bumps the version stamp.
    kv.set('settings', { value: { icons: {}, name: 'r2' }, expires: null });
    const verKey = 'home:ver:settings';
    redisData.set(verKey, String((Number(redisData.get(verKey)) || 0) + 1));
    counts.get = 0;
    const b = await store.getJSON('settings', {}, { cached: true });
    ok(b.name === 'r2' && counts.get === 1, 'version bump makes next cached read re-read Neon once');
    counts.get = 0;
    const c = await store.getJSON('settings', {}, { cached: true });
    ok(c.name === 'r2' && counts.get === 0, 'then back to zero Neon reads');
  });

  console.log('auto-run write diet');
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  const router = require('../api/router');
  async function callAuto() {
    const req = {
      method: 'POST', query: { r: 'auto-run' },
      headers: { 'x-auto-secret': 'test-auto-secret', 'x-forwarded-for': '203.0.113.7' },
      body: {}, socket: {}
    };
    let status = 0, payload = null;
    const res = { setHeader() {}, set statusCode(v) { status = v; }, get statusCode() { return status; },
      end(t) { payload = JSON.parse(t); } };
    await router(req, res);
    return { status, body: payload };
  }
  await owner(async () => {
    store._clearCacheForTests();
    await store.setJSON('settings', { icons: {}, appAutos: {} }); // idle household
    kv.delete('auto:meta'); kv.delete('auto:pending'); kv.delete('auto:prev');
    counts.set = 0;
    let r = await callAuto();
    ok(r.body && r.body.ok && r.body.results.owner.idle, 'idle household run ok');
    const firstSets = counts.set;
    ok(firstSets === 1, 'first idle run persists meta once (got ' + firstSets + ')');
    // Simulate the next minute: lastRun is old again.
    const meta = kv.get('auto:meta').value; meta.lastRun = Date.now() - 60000;
    kv.set('auto:meta', { value: meta, expires: null });
    counts.set = 0;
    r = await callAuto();
    ok(r.body.results.owner.idle && counts.set === 0,
      'next idle minute writes nothing to Neon (meta persist throttled, got ' + counts.set + ')');
  });

  console.log('active automation, unchanged state: no writes');
  await owner(async () => {
    const nowParts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    const auto = { id: 'app-1', name: 'Timer test', enabled: true, match_type: 1,
      conditions: [{ entity_type: 6, entity_id: 'timer', display: { time: nowParts, loops: '1111111', timezone_id: 'Asia/Jakarta' } }],
      actions: [], preconditions: [] };
    await store.setJSON('settings', { icons: {}, appAutos: { home1: [auto] } });
    kv.delete('auto:meta'); kv.delete('auto:pending'); kv.delete('auto:prev');
    counts.set = 0; counts.activity = 0;
    let r = await callAuto();
    ok(r.body.results.owner.fired.length === 1, 'timer automation fires');
    ok(counts.activity === 1, 'fire logged to activity once');
    // Next minute: automation no longer due, states/pending unchanged.
    auto.conditions[0].display.time = '00:00';
    await store.setJSON('settings', { icons: {}, appAutos: { home1: [auto] } });
    const meta = kv.get('auto:meta').value; meta.lastRun = Date.now() - 60000;
    kv.set('auto:meta', { value: meta, expires: null });
    counts.set = 0; counts.activity = 0;
    r = await callAuto();
    ok(r.body.results.owner.fired.length === 0, 'not due next minute');
    ok(counts.set === 0 && counts.activity === 0,
      'unchanged prev/pending/meta not rewritten (sets=' + counts.set + ')');
  });

  console.log('party beats skip activity (router)');
  async function callCommand(body) {
    const req = { method: 'POST', query: { r: 'command' },
      headers: { 'x-app-key': 'owner-password', 'x-forwarded-for': '203.0.113.7' }, body, socket: {} };
    let status = 0, payload = null;
    const res = { setHeader() {}, set statusCode(v) { status = v; }, get statusCode() { return status; },
      end(t) { payload = JSON.parse(t); } };
    await router(req, res);
    return { status, body: payload };
  }
  counts.activity = 0;
  let cr = await callCommand({ deviceId: 'dev123', commands: [{ code: 'switch_1', value: true }], homeId: 'home1', name: 'Lamp', party: true });
  ok(cr.status === 200 && counts.activity === 0, 'party beat runs without activity row');
  cr = await callCommand({ deviceId: 'dev123', commands: [{ code: 'switch_1', value: false }], homeId: 'home1', name: 'Lamp' });
  ok(cr.status === 200 && counts.activity === 1, 'normal command still logged');
  const command = require('../api/_routes/command');
  ok(typeof command === 'function', 'command route loads');
  const appJs = require('fs').readFileSync(__dirname + '/../public/app.js', 'utf8');
  ok(appJs.includes('party: !!opts.party') && appJs.includes('party: true'),
    'client flags party beats');
  ok(appJs.includes('function friendlyError'), 'client friendlyError present');

  console.log('\nAll ' + passed + ' usage checks passed.');
})().catch((e) => { console.error(e); process.exit(1); });
