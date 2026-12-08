// Multi-household isolation tests (2.94.00). Plain node, no deps:
//   node tests/multihousehold.test.js
// In-memory fake store + stubbed Tuya fetch. Proves two public households and
// the owner household cannot see each other's settings/users/activity/cache/
// automation state/config, secrets are encrypted at rest, and deletion wipes.
'use strict';
const assert = require('assert');
const crypto = require('crypto');

process.env.APP_PASSWORD = 'owner-password-123';
process.env.TUYA_CLIENT_ID = 'ownerclientid123';
process.env.TUYA_CLIENT_SECRET = 'owner-secret-123';
process.env.TUYA_UID = 'owneruid123';
process.env.TUYA_REGION = 'sg';
process.env.TENANT_SECRET_KEY = crypto.randomBytes(32).toString('base64');
delete process.env.RESEND_API_KEY; delete process.env.EMAIL_FROM;
delete process.env.TURNSTILE_SECRET_KEY;

// ---- fake store backend (same interface as the Neon backend) ----
const kv = new Map();       // key -> { value, expires }
const activityRows = [];
const backend = {
  async getJSON(key, fallback) {
    const e = kv.get(key);
    if (!e || (e.expires && e.expires <= Date.now())) return fallback;
    return JSON.parse(JSON.stringify(e.value));
  },
  async setJSON(key, value, ttl) {
    kv.set(key, { value: JSON.parse(JSON.stringify(value)), expires: ttl ? Date.now() + ttl * 1000 : null });
  },
  async del(key) { kv.delete(key); },
  async count(key) { const e = kv.get(key); return e && (!e.expires || e.expires > Date.now()) ? Number(e.value) || 0 : 0; },
  async incr(key, ttl) {
    const now = Date.now(); const e = kv.get(key);
    const v = (!e || (e.expires && e.expires <= now)) ? 1 : (Number(e.value) || 0) + 1;
    kv.set(key, { value: String(v), expires: now + ttl * 1000 });
    return v;
  },
  async addActivity(e) { activityRows.push(Object.assign({ id: 'a' + activityRows.length, at: Date.now() }, e)); },
  async listActivity({ homeId, includeGlobal, before, limit, tenantId }) {
    const owner = !tenantId || tenantId === 'owner';
    return activityRows
      .filter((r) => owner ? (!r.tenantId || r.tenantId === 'owner') : r.tenantId === tenantId)
      .filter((r) => r.homeId === homeId || (includeGlobal && !r.homeId))
      .filter((r) => r.at < (before || Date.now() + 1))
      .sort((a, b) => b.at - a.at).slice(0, limit || 50)
      .map((r) => ({ id: r.id, at: r.at, user_name: r.userName, home_id: r.homeId, kind: r.kind, text: r.text }));
  },
  async deletePrefix(prefix) { for (const k of Array.from(kv.keys())) if (k.startsWith(prefix)) kv.delete(k); },
  async listPrefix(prefix) {
    return Array.from(kv.entries())
      .filter(([k, e]) => k.startsWith(prefix) && (!e.expires || e.expires > Date.now()))
      .map(([key, e]) => ({ key, value: JSON.parse(JSON.stringify(e.value)) }));
  },
  async deleteActivityTenant(tenantId) {
    for (let i = activityRows.length - 1; i >= 0; i--) if (activityRows[i].tenantId === tenantId) activityRows.splice(i, 1);
  }
};
require('../api/_lib/store')._setBackendForTests(backend);

// ---- stubbed Tuya fetch: token per client_id, homes per uid ----
const tuyaCalls = [];
global.fetch = async (url, opts) => {
  const u = new URL(url);
  if (u.host.includes('coolkit')) {
    // eWeLink stub: login keyed by email, one family, one thing per account.
    let data = {};
    if (u.pathname === '/v2/user/login') {
      const creds = JSON.parse(opts.body);
      if (creds.password === 'wrong') return { ok: true, status: 200, json: async () => ({ error: 10014, msg: 'account or password error' }) };
      data = { at: 'at-' + creds.email, rt: 'rt', region: 'as', user: { apikey: 'key-' + creds.email } };
    } else if (u.pathname === '/v2/family') data = { familyList: [{ id: 'fam1', name: 'EW Home', roomList: [] }] };
    else if (u.pathname === '/v2/device/thing') {
      const who = (opts.headers.Authorization || '').replace('Bearer at-', '');
      data = { total: 1, thingList: [{ itemType: 1, itemData: { deviceid: 'dev-' + who, apikey: 'k', name: 'Plug ' + who, online: true, params: { switch: 'on' }, family: {} } }] };
    }
    return { ok: true, status: 200, json: async () => ({ error: 0, data }) };
  }
  const clientId = opts.headers.client_id;
  tuyaCalls.push({ host: u.host, path: u.pathname, clientId });
  let result;
  if (u.pathname === '/v1.0/token') result = { access_token: 'tok-' + clientId, expire_time: 3600 };
  else if (/^\/v1\.0\/users\/[^/]+\/homes$/.test(u.pathname)) {
    const uid = u.pathname.split('/')[3];
    result = [{ home_id: 'home-' + uid, name: 'Home of ' + uid }];
  } else if (/^\/v1\.0\/users\/[^/]+\/devices$/.test(u.pathname)) result = [];
  else result = {};
  return { ok: true, status: 200, json: async () => ({ success: true, result }) };
};

const router = require('../api/router');
const ctx = require('../api/_lib/context');
const store = require('../api/_lib/store');
const cache = require('../api/_lib/cache');
const secrets = require('../api/_lib/secrets');

let passed = 0;
function ok(cond, label) { assert(cond, label); passed++; console.log('  ok - ' + label); }
async function call(route, method, body, key, query) {
  const req = {
    method, query: Object.assign({ r: route }, query || {}),
    headers: Object.assign({ 'x-forwarded-for': '203.0.113.7' }, key ? { 'x-app-key': key } : {}),
    body: body || {}, socket: {}
  };
  let status = 0, payload = null;
  const res = {
    setHeader() {}, set statusCode(v) { status = v; }, get statusCode() { return status; },
    end(text) { payload = JSON.parse(text); }
  };
  await router(req, res);
  return { status, body: payload };
}

(async () => {
  console.log('signup validation');
  let r = await call('account', 'POST', { op: 'signup', email: 'not-an-email', password: 'long-enough-1' });
  ok(r.status === 400, 'bad email rejected');
  r = await call('account', 'POST', { op: 'signup', email: 'a@example.com', password: 'short' });
  ok(r.status === 400, 'short password rejected');

  console.log('two households sign up + connect Tuya');
  const a = await call('account', 'POST', { op: 'signup', email: 'A@Example.com', name: 'Alice', password: 'alice-password-1' });
  ok(a.status === 200 && a.body.token && a.body.account.needsSetup, 'household A created, needs setup');
  const b = await call('account', 'POST', { op: 'signup', email: 'b@example.com', name: 'Bob', password: 'bob-password-123' });
  ok(b.status === 200 && b.body.account.id !== a.body.account.id, 'household B created with different id');
  r = await call('account', 'POST', { op: 'signup', email: 'a@example.com', password: 'another-password' });
  ok(r.status === 409, 'duplicate email rejected');
  const A = a.body.token, B = b.body.token;
  const idA = a.body.account.id, idB = b.body.account.id;

  // Before setup: app routes refuse, account route works.
  r = await call('state', 'GET', null, A);
  ok(r.status === 409 && r.body.code === 'needs_setup', 'state blocked before Tuya setup');
  r = await call('account', 'GET', null, A);
  ok(r.status === 200 && r.body.account.email === 'a@example.com', 'account status readable before setup');
  ok(!JSON.stringify(r.body).includes('secretBox'), 'account status has no secret material');

  const setupA = await call('account', 'POST',
    { op: 'setup', clientId: 'clientA123456', secret: 'secret-A-plaintext', uid: 'uidA123', region: 'sg' }, A);
  ok(setupA.status === 200 && setupA.body.homes[0].name === 'Home of uidA123', 'A setup tested live + saved');
  const setupB = await call('account', 'POST',
    { op: 'setup', clientId: 'clientB123456', secret: 'secret-B-plaintext', uid: 'uidB123', region: 'eu' }, B);
  ok(setupB.status === 200, 'B setup saved');
  ok(!JSON.stringify(setupA.body).includes('secret-A'), 'setup response never returns the secret');

  console.log('secret encryption at rest');
  const recA = kv.get('tenant:' + idA).value;
  ok(recA.tuya.secretBox && recA.tuya.secretBox.ct !== 'secret-A-plaintext'
     && !JSON.stringify(recA).includes('secret-A-plaintext'), 'stored secret is ciphertext, not plaintext');
  ok(secrets.decrypt(recA.tuya.secretBox) === 'secret-A-plaintext', 'encrypt/decrypt round-trip');
  const box = secrets.encrypt('hello');
  ok(box.ct !== 'hello' && secrets.decrypt(box) === 'hello', 'secrets module round-trip');

  console.log('login paths');
  r = await call('login', 'POST', { email: 'a@example.com', password: 'wrong-password' });
  ok(r.status === 401, 'A wrong password rejected');
  const loginA = await call('login', 'POST', { email: 'a@example.com', password: 'alice-password-1' });
  ok(loginA.status === 200 && loginA.body.account.id === idA, 'A email login works');
  const owner = await call('login', 'POST', { password: 'owner-password-123' });
  ok(owner.status === 200 && owner.body.user.owner && !owner.body.account, 'owner APP_PASSWORD login unchanged');
  const O = owner.body.token;

  console.log('settings isolation');
  await call('settings', 'POST', { icons: { devA: 'lamp' } }, A);
  await call('settings', 'POST', { icons: { devB: 'plug' } }, B);
  await call('settings', 'POST', { icons: { devO: 'fan' } }, O);
  const sA = await call('settings', 'GET', null, A);
  const sB = await call('settings', 'GET', null, B);
  const sO = await call('settings', 'GET', null, O);
  ok(sA.body.icons.devA === 'lamp' && !sA.body.icons.devB && !sA.body.icons.devO, 'A sees only A settings');
  ok(sB.body.icons.devB === 'plug' && !sB.body.icons.devA, 'B sees only B settings');
  ok(sO.body.icons.devO === 'fan' && !sO.body.icons.devA, 'owner sees only owner settings');
  ok(kv.has('settings') && kv.has('t:' + idA + ':settings') && kv.has('t:' + idB + ':settings'),
     'owner key unprefixed, tenant keys t:<id>: prefixed');

  console.log('people isolation');
  r = await call('users', 'POST', { op: 'create', name: 'Kid A', password: 'kid-a-password', role: 'member' }, A);
  ok(r.status === 200, 'A adds a person');
  const usersB = await call('users', 'GET', null, B);
  ok(usersB.body.users.length === 0, 'B people list is empty');
  const kidLogin = await call('login', 'POST', { email: 'a@example.com', password: 'kid-a-password' });
  ok(kidLogin.status === 200 && kidLogin.body.user.name === 'Kid A', 'person signs in with household email + own password');
  r = await call('login', 'POST', { email: 'b@example.com', password: 'kid-a-password' });
  ok(r.status === 401, 'same person password does not work in household B');
  r = await call('account', 'POST', { op: 'setup', clientId: 'clientX123456', secret: 'secret-X-12345', uid: 'uidX123', region: 'sg' }, kidLogin.body.token);
  ok(r.status === 403, 'person cannot change household Tuya config');

  console.log('config isolation');
  const accB = await call('account', 'GET', null, B);
  ok(accB.body.account.tuya.clientId === 'clientB123456', 'B session reads only B config');
  ok(!JSON.stringify(accB.body).includes('clientA'), 'B account view contains nothing of A');

  console.log('cache + automation-state isolation');
  await ctx.run({ tenantId: idA }, async () => {
    await cache.cached('homedevs:home1', 60000, async () => ['A-device']);
    await store.setJSON('auto:meta', { lastRun: 111 });
    await store.setJSON('settings', Object.assign({}, await store.getJSON('settings', {}), {}));
  });
  await ctx.run({ tenantId: idB }, async () => {
    const v = await cache.cached('homedevs:home1', 60000, async () => ['B-device']);
    ok(v[0] === 'B-device', 'same cache key, different household value');
    const meta = await store.getJSON('auto:meta', {});
    ok(!meta.lastRun, 'B automation state untouched by A');
  });
  await ctx.run({ tenantId: 'owner' }, async () => {
    const v = await cache.cached('homedevs:home1', 60000, async () => ['owner-device']);
    ok(v[0] === 'owner-device', 'owner cache separate too');
  });

  console.log('activity isolation');
  const actA = await call('activity', 'GET', null, A, { homeId: 'home-uidA123' });
  const actB = await call('activity', 'GET', null, B, { homeId: 'home-uidA123' });
  ok(actA.body.entries.some((e) => e.text === 'signed in'), 'A activity has A sign-in');
  ok(!actB.body.entries.some((e) => e.who === 'Alice'), 'B activity has no A entries');

  console.log('tuya calls carry each household credentials');
  tuyaCalls.length = 0;
  await call('status', 'GET', null, A, { ids: '' });
  await call('status', 'GET', null, B, { ids: '' });
  const clients = tuyaCalls.filter((c) => c.path.includes('/devices')).map((c) => c.clientId);
  ok(clients.includes('clientA123456') && clients.includes('clientB123456'), 'status polls signed per household');

  console.log('eWeLink per-household link (unofficial)');
  r = await call('ewelink', 'GET', null, A);
  ok(r.status === 200 && r.body.tenant && !r.body.linked, 'A eWeLink unlinked, link form available');
  r = await call('ewelink', 'POST', { action: 'link', email: 'ew-a@example.com', password: 'wrong', countryCode: '+62' }, A);
  ok(r.status === 401, 'wrong eWeLink password rejected, nothing saved');
  ok(!kv.get('tenant:' + idA).value.ewelink, 'failed link stored no credentials');
  r = await call('ewelink', 'POST', { action: 'link', email: 'ew-a@example.com', password: 'ew-pass-A', countryCode: '+62' }, A);
  ok(r.status === 200 && r.body.linked, 'A links eWeLink');
  ok(!JSON.stringify(kv.get('tenant:' + idA).value).includes('ew-pass-A'), 'eWeLink password encrypted at rest');
  r = await call('ewelink', 'POST', { action: 'devices' }, A);
  ok(r.body.devices.length === 1 && r.body.devices[0].id === 'ew-dev-ew-a@example.com', 'A sees A eWeLink device');
  r = await call('ewelink', 'GET', null, B);
  ok(!r.body.linked, 'B still unlinked (no leak from A)');
  r = await call('ewelink', 'GET', null, O);
  ok(!r.body.linked && !r.body.tenant, 'owner unaffected by tenant link');
  r = await call('ewelink', 'POST', { action: 'unlink' }, A);
  ok(r.status === 200 && !kv.get('tenant:' + idA).value.ewelink, 'A unlink wipes stored login');

  console.log('delete account wipes the household');
  r = await call('account', 'POST', { op: 'delete', password: 'wrong-password' }, B);
  ok(r.status === 400, 'delete needs the account password');
  r = await call('account', 'POST', { op: 'delete', password: 'bob-password-123' }, B);
  ok(r.status === 200 && r.body.deleted, 'B deleted');
  ok(!kv.has('tenant:' + idB), 'tenant record gone');
  ok(!Array.from(kv.keys()).some((k) => k.startsWith('t:' + idB + ':')), 'all t:<B>: keys gone');
  ok(!activityRows.some((x) => x.tenantId === idB), 'B activity rows gone');
  r = await call('account', 'GET', null, B);
  ok(r.status === 401, 'B session no longer works');
  r = await call('login', 'POST', { email: 'b@example.com', password: 'bob-password-123' });
  ok(r.status === 401, 'B cannot sign in after deletion');
  const stillA = await call('settings', 'GET', null, A);
  ok(stillA.body.icons.devA === 'lamp', 'A untouched by B deletion');
  const stillO = await call('settings', 'GET', null, O);
  ok(stillO.body.icons.devO === 'fan', 'owner untouched by B deletion');

  console.log('\nAll ' + passed + ' checks passed.');
})().catch((e) => { console.error('\nFAILED:', e.message); process.exit(1); });
