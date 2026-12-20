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
    if (uid === 'uidA123') result.push({ home_id: 'home2-uidA123', name: 'Second home of A' });
  } else if (/^\/v1\.0\/users\/[^/]+\/devices$/.test(u.pathname)) result = [];
  else if (/^\/v1\.0\/homes\/[^/]+\/devices$/.test(u.pathname)) result = [{ id: 'dev-' + u.pathname.split('/')[3] }];
  else if (/^\/v1\.0\/homes\/[^/]+\/scenes$/.test(u.pathname) && opts.method === 'POST') result = 'scene-new';
  else if (/^\/v1\.0\/homes\/[^/]+\/(rooms|scenes|automations)$/.test(u.pathname)) result = [];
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
async function call(route, method, body, key, query, headers) {
  const req = {
    method, query: Object.assign({ r: route }, query || {}),
    headers: Object.assign({ 'x-forwarded-for': '203.0.113.7' }, key ? { 'x-app-key': key } : {}, headers || {}),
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
    { op: 'setup', clientId: 'clientA123456', secret: 'secretAplaintext0123456789abcdef', uid: 'uidA123', region: 'sg' }, A);
  ok(setupA.status === 200 && setupA.body.homes[0].name === 'Home of uidA123', 'A setup tested live + saved');
  const setupB = await call('account', 'POST',
    { op: 'setup', clientId: 'clientB123456', secret: 'secretBplaintext0123456789abcdef', uid: 'uidB123', region: 'eu' }, B);
  ok(setupB.status === 200, 'B setup saved');
  ok(!JSON.stringify(setupA.body).includes('secret-A'), 'setup response never returns the secret');

  console.log('secret encryption at rest');
  const recA = kv.get('tenant:' + idA).value;
  ok(recA.tuya.secretBox && recA.tuya.secretBox.ct !== 'secretAplaintext0123456789abcdef'
     && !JSON.stringify(recA).includes('secretAplaintext0123456789abcdef'), 'stored secret is ciphertext, not plaintext');
  ok(secrets.decrypt(recA.tuya.secretBox) === 'secretAplaintext0123456789abcdef', 'encrypt/decrypt round-trip');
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
  r = await call('account', 'POST', { op: 'setup', clientId: 'clientX123456', secret: 'secretX123450123456789abcdef0123', uid: 'uidX123', region: 'sg' }, kidLogin.body.token);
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


  console.log('cross-household invitations');
  const guestHdr = (host) => ({ 'x-home-tenant': host });
  r = await call('users', 'POST', { op: 'invite', email: 'nobody@example.com', homeId: 'home-uidA123', role: 'member' }, A);
  ok(r.status === 400 && /sign up first/.test(r.body.error), 'invite to non-existent account rejected');
  r = await call('users', 'POST', { op: 'invite', email: 'a@example.com', homeId: 'home-uidA123', role: 'member' }, A);
  ok(r.status === 400, 'cannot invite own household');
  r = await call('users', 'POST', { op: 'invite', email: 'b@example.com', homeId: 'home-uidA123', role: 'member' }, A);
  ok(r.status === 200 && r.body.invites.length === 1 && r.body.invites[0].status === 'pending', 'A invites B as member');
  const invAB = r.body.invites[0].id;
  r = await call('users', 'POST', { op: 'invite', email: 'b@example.com', homeId: 'home-uidA123', role: 'admin' }, A);
  ok(r.status === 400, 'duplicate invite rejected');
  r = await call('account', 'GET', null, B);
  ok(r.body.invites.length === 1 && r.body.invites[0].homeName === 'Home of uidA123', 'B sees pending invite');
  r = await call('state', 'GET', null, B, { homeId: 'home-uidB123' });
  ok(r.status === 200 && r.body.homeId === 'home-uidB123', 'B own home works before accepting');
  r = await call('account', 'POST', { op: 'invite-accept', id: invAB }, B);
  ok(r.status === 200 && r.body.account.grants.length === 1 && r.body.account.tuya.clientId === 'clientB123456',
     'B accepts; grant added, own household untouched');
  r = await call('state', 'GET', null, B, { homeId: 'home-uidB123' });
  ok(r.status === 200 && r.body.homes.length === 1 && r.body.homes[0].id === 'home-uidB123' && !r.body.me.guest,
     'B own home still works after accepting shared home');
  r = await call('state', 'GET', null, B, { homeId: 'home-uidA123' }, guestHdr(idA));
  ok(r.status === 200 && r.body.me.guest && r.body.me.role === 'member' && r.body.homes.length === 1
     && r.body.homes[0].id === 'home-uidA123', 'B guest state lists only the granted home');
  r = await call('state', 'GET', null, B, { homeId: 'home2-uidA123' }, guestHdr(idA));
  ok(r.body.homeId === 'home-uidA123' && !r.body.homes.some((h) => h.id === 'home2-uidA123'),
     'B cannot reach A second home');
  r = await call('users', 'GET', null, B, null, guestHdr(idA));
  ok(r.status === 403, 'guest cannot manage People');
  r = await call('ewelink', 'GET', null, B, null, guestHdr(idA));
  ok(r.status === 403, 'guest cannot reach host eWeLink link');
  r = await call('settings', 'POST', { ewelinkHomes: { homeId: 'home-uidA123', ids: [] } }, B, null, guestHdr(idA));
  ok(r.status === 403, 'guest cannot change ewelinkHomes');
  r = await call('scene-edit', 'POST', { op: 'create', homeId: 'home-uidA123', name: 'Guest scene', actions: [] }, B, null, guestHdr(idA));
  ok(r.status === 403, 'member guest cannot edit scenes');
  // Admin grant on the second home: role is per home.
  r = await call('users', 'POST', { op: 'invite', email: 'b@example.com', homeId: 'home2-uidA123', role: 'admin' }, A);
  const invAB2 = r.body.invites.find((i) => i.homeId === 'home2-uidA123').id;
  await call('account', 'POST', { op: 'invite-accept', id: invAB2 }, B);
  r = await call('state', 'GET', null, B, { homeId: 'home2-uidA123' }, guestHdr(idA));
  ok(r.body.me.role === 'admin' && r.body.homes.length === 2, 'admin guest role reflected, both granted homes listed');
  r = await call('scene-edit', 'POST', { op: 'create', homeId: 'home2-uidA123', name: 'Admin guest scene', actions: [{ action_executor: 'device_issue', entity_id: 'dev-home2-uidA123', executor_property: { switch_1: true } }] }, B, null, guestHdr(idA));
  ok(r.status === 200, 'admin guest can edit scenes in granted home');
  r = await call('scene-edit', 'POST', { op: 'create', homeId: 'home-uidA123', name: 'Sneaky', actions: [] }, B, null, guestHdr(idA));
  ok(r.status === 403, 'admin on one home does not leak into member home');
  // An admin guest's rules may only touch devices in the granted home:
  // app automations execute commands directly, so aiming one at another
  // home's device must be refused at save time.
  await call('settings', 'POST', { ewelinkHomes: { homeId: 'home2-uidA123', ids: ['ew-plug2'] } }, A);
  const timerCond = [{ entity_type: 6, entity_id: 'timer', display: { time: '07:00', loops: '1111111' } }];
  r = await call('automation-edit', 'POST', { op: 'create', homeId: 'home2-uidA123', name: 'Cross-home', match_type: 1,
    conditions: timerCond,
    actions: [{ action_executor: 'ewIssue', entity_id: 'ew-plug2', executor_property: { switch_1: true } },
              { action_executor: 'dpIssue', entity_id: 'dev-home-uidA123', executor_property: { switch_1: true } }] },
    B, null, guestHdr(idA));
  ok(r.status === 403, 'admin guest automation cannot control another home\'s device');
  r = await call('automation-edit', 'POST', { op: 'create', homeId: 'home2-uidA123', name: 'Watch other home', match_type: 1,
    conditions: [{ entity_type: 1, entity_id: 'dev-home-uidA123', display: { code: 'switch_1', operator: '==', value: true } }],
    actions: [{ action_executor: 'ewIssue', entity_id: 'ew-plug2', executor_property: { switch_1: true } }] },
    B, null, guestHdr(idA));
  ok(r.status === 403, 'admin guest automation cannot watch another home\'s device');
  r = await call('automation-edit', 'POST', { op: 'create', homeId: 'home2-uidA123', name: 'Guest morning', match_type: 1,
    conditions: timerCond,
    actions: [{ action_executor: 'ewIssue', entity_id: 'ew-plug2', executor_property: { switch_1: true } }] },
    B, null, guestHdr(idA));
  ok(r.status === 200, 'admin guest automation on this home\'s eWeLink device works');
  r = await call('scene-edit', 'POST', { op: 'create', homeId: 'home2-uidA123', name: 'Cross ew',
    actions: [{ action_executor: 'ewIssue', entity_id: 'ew-elsewhere', executor_property: { switch_1: true } }] },
    B, null, guestHdr(idA));
  ok(r.status === 403, 'admin guest scene cannot use an eWeLink device assigned elsewhere');
  r = await call('room-move', 'POST', { deviceId: 'dev-home2-uidA123', homeId: 'home-owneruid123', roomId: '1' },
    B, null, guestHdr(idA));
  ok(r.status === 403, 'guest cannot move a device into a home they have no grant for');
  // Owner household as host.
  r = await call('users', 'POST', { op: 'invite', email: 'b@example.com', homeId: 'home-owneruid123', role: 'member' }, O);
  ok(r.status === 200 && r.body.invites.length === 1, 'owner household can invite');
  const invOB = r.body.invites[0].id;
  await call('account', 'POST', { op: 'invite-accept', id: invOB }, B);
  r = await call('state', 'GET', null, B, { homeId: 'home-owneruid123' }, guestHdr('owner'));
  ok(r.status === 200 && r.body.me.guest && r.body.homes[0].id === 'home-owneruid123', 'guest access to owner home works');
  r = await call('account', 'GET', null, B);
  ok(r.body.account.grants.length === 3, 'B holds grants from multiple households at once');
  // Unconfigured household can accept + use a shared home.
  const c = await call('account', 'POST', { op: 'signup', email: 'c@example.com', name: 'Carol', password: 'carol-password-1' }, null, null, { 'x-forwarded-for': '203.0.113.99' });
  const C = c.body.token;
  r = await call('users', 'POST', { op: 'invite', email: 'c@example.com', homeId: 'home-uidA123', role: 'member' }, A);
  const invAC = r.body.invites.find((i) => i.email === 'c@example.com').id;
  await call('account', 'POST', { op: 'invite-accept', id: invAC }, C);
  r = await call('state', 'GET', null, C, { homeId: 'home-uidA123' }, guestHdr(idA));
  ok(r.status === 200 && r.body.me.guest, 'unconfigured household can use shared home');
  r = await call('state', 'GET', null, C);
  ok(r.status === 409 && r.body.code === 'needs_setup', 'own home still needs setup');
  // Decline + leave.
  r = await call('users', 'POST', { op: 'invite', email: 'c@example.com', homeId: 'home2-uidA123', role: 'member' }, A);
  const invAC2 = r.body.invites.find((i) => i.email === 'c@example.com' && i.homeId === 'home2-uidA123').id;
  r = await call('account', 'POST', { op: 'invite-decline', id: invAC2 }, C);
  ok(r.status === 200 && r.body.invites.length === 0, 'decline removes invite');
  r = await call('account', 'POST', { op: 'invite-leave', id: invAC }, C);
  ok(r.status === 200 && r.body.account.grants.length === 0, 'guest can leave shared home');
  r = await call('state', 'GET', null, C, { homeId: 'home-uidA123' }, guestHdr(idA));
  ok(r.status === 403, 'leaving cuts guest access');
  // Revoke cuts access.
  r = await call('users', 'POST', { op: 'invite-revoke', id: invAB }, A);
  ok(r.status === 200, 'host revokes member grant');
  r = await call('state', 'GET', null, B, { homeId: 'home-uidA123' }, guestHdr(idA));
  ok(r.body.homes.length === 1 && r.body.homes[0].id === 'home2-uidA123', 'revoked home gone, other grant remains');
  await call('users', 'POST', { op: 'invite-revoke', id: invAB2 }, A);
  r = await call('state', 'GET', null, B, { homeId: 'home2-uidA123' }, guestHdr(idA));
  ok(r.status === 403, 'revoking last grant cuts access entirely');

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

  console.log('Tapo per-household link (cloud)');
  // Stub TP-Link V2 cloud: login keyed by email, one plug + one camera per account.
  const tapoCommands = [];
  require('../api/_lib/tapo')._setTransportForTests(async (url, opts) => {
    const u = new URL(url);
    const body = JSON.parse(opts.body);
    const env = (error_code, result, msg) => ({ status: 200, json: { error_code, result: result || {}, msg: msg || '' } });
    if (u.pathname === '/api/v2/account/getAccountStatusAndUrl') {
      return env(0, { appServerUrl: 'https://n-aps1-wap.i.tplinkcloud.com' });
    }
    if (u.pathname === '/api/v2/account/login') {
      if (body.cloudPassword === 'wrong') return env(-20601, {}, 'wrong password');
      if (body.cloudPassword === 'mfa-pass') return env(-20677, { mfaType: 'verifyCodeLogin' });
      return env(0, { token: 'tok-' + body.cloudUserName, refreshToken: 'ref-' + body.cloudUserName });
    }
    const who = (u.searchParams.get('token') || '').replace('tok-', '');
    if (u.pathname === '/') {
      return env(0, { deviceList: [
        { deviceId: 'plug-' + who.replace(/[^A-Za-z0-9]/g, ''), deviceType: 'SMART.TAPOPLUG', deviceModel: 'P110', deviceName: 'P110',
          alias: Buffer.from('Plug ' + who).toString('base64'), status: 1, appServerUrl: 'https://n-aps1-wap.i.tplinkcloud.com' },
        { deviceId: 'cam-' + who.replace(/[^A-Za-z0-9]/g, ''), deviceType: 'SMART.IPCAMERA', deviceModel: 'C210', deviceName: 'C210',
          alias: 'Camera', status: 1, appServerUrl: 'https://n-aps1-wap.i.tplinkcloud.com' }
      ] });
    }
    if (u.pathname === '/api/v2/common/passthrough') {
      const inner = JSON.parse(body.requestData);
      if (inner.method === 'get_device_info') {
        return env(0, { responseData: JSON.stringify({ error_code: 0, result: { device_on: true, nickname: 'x' } }) });
      }
      if (inner.method === 'get_energy_usage') {
        return env(0, { responseData: JSON.stringify({ error_code: 0, result: { current_power: 42100, today_energy: 120 } }) });
      }
      if (inner.method === 'set_device_info') {
        tapoCommands.push({ who, deviceId: body.deviceId, params: inner.params });
        return env(0, { responseData: JSON.stringify({ error_code: 0, result: {} }) });
      }
    }
    return env(-1, {}, 'unknown stub path ' + u.pathname);
  });
  r = await call('tapo', 'GET', null, A);
  ok(r.status === 200 && r.body.tenant && !r.body.linked, 'A Tapo unlinked, link form available');
  r = await call('tapo', 'POST', { action: 'link', email: 'tp-a@example.com', password: 'wrong' }, A);
  ok(r.status === 401, 'wrong Tapo password rejected, nothing saved');
  ok(!kv.get('tenant:' + idA).value.tapo, 'failed Tapo link stored no credentials');
  r = await call('tapo', 'POST', { action: 'link', email: 'tp-a@example.com', password: 'mfa-pass' }, A);
  ok(r.status === 401 && r.body.code === 'mfa_required', 'MFA account gets clear mfa_required error');
  ok(!kv.get('tenant:' + idA).value.tapo, 'MFA link stored no credentials');
  r = await call('tapo', 'POST', { action: 'link', email: 'tp-a@example.com', password: 'tp-pass-A' }, A);
  ok(r.status === 200 && r.body.linked, 'A links Tapo');
  ok(!JSON.stringify(kv.get('tenant:' + idA).value).includes('tp-pass-A'), 'Tapo password encrypted at rest');
  r = await call('tapo', 'POST', { action: 'devices' }, A);
  ok(r.body.devices.length === 2 && r.body.devices[0].id === 'tp-plug-tpaexamplecom'
    && r.body.devices[0].name === 'Plug tp-a@example.com' && r.body.devices[0].supported
    && r.body.devices[1].supported === false, 'A sees A Tapo plug (supported) + camera (unsupported)');
  r = await call('tapo', 'GET', null, B);
  ok(!r.body.linked, 'B still unlinked (no Tapo leak from A)');
  r = await call('tapo', 'GET', null, O);
  ok(!r.body.linked && !r.body.tenant, 'owner unaffected by tenant Tapo link');
  // Assign A's plug to A's home: state shows it, command toggles it.
  await call('settings', 'POST', { tapoHomes: { homeId: 'home-uidA123', ids: ['tp-plug-tpaexamplecom'] } }, A);
  r = await call('state', 'GET', null, A, { homeId: 'home-uidA123' });
  const tpDev = (r.body.devices || []).find((d) => d.id === 'tp-plug-tpaexamplecom');
  ok(tpDev && tpDev.status.switch_1 === true && tpDev.status.cur_power === 421, 'Tapo plug in state with on + energy');
  ok(!(r.body.devices || []).some((d) => d.id.startsWith('tp-cam')), 'camera never shows as a tile');
  r = await call('command', 'POST', { deviceId: 'tp-plug-tpaexamplecom', commands: [{ code: 'switch_1', value: false }] }, A);
  ok(r.status === 200 && tapoCommands.some((c) => c.who === 'tp-a@example.com' && c.params.device_on === false),
    'toggle reaches Tapo cloud as set_device_info device_on=false');
  r = await call('command', 'POST', { deviceId: 'tp-plug-tpaexamplecom', commands: [{ code: 'switch_1', value: true }] }, B);
  ok(r.status === 403, 'B cannot control A Tapo device');
  r = await call('tapo', 'GET', null, B, null, guestHdr(idA));
  ok(r.status === 403, 'guest cannot manage host Tapo link');
  r = await call('settings', 'POST', { tapoHomes: { homeId: 'home-uidA123', ids: [] } }, B, null, guestHdr(idA));
  ok(r.status === 403, 'guest cannot change tapoHomes');
  r = await call('tapo', 'POST', { action: 'unlink' }, A);
  ok(r.status === 200 && !kv.get('tenant:' + idA).value.tapo, 'A Tapo unlink wipes stored login');

  console.log('SmartThings OAuth (2.96.02): code exchange, refresh rotation, PAT');
  {
    const st = require('../api/_lib/svc-smartthings');
    const realFetch = global.fetch;
    const tokenCalls = [];
    let tokenSeq = 0;
    global.fetch = async (url, opts) => {
      const u = new URL(url);
      if (u.pathname === '/oauth/token') {
        tokenSeq++;
        tokenCalls.push({ auth: opts.headers.Authorization, body: String(opts.body) });
        return { ok: true, status: 200, json: async () => ({
          access_token: 'st-access-' + tokenSeq, refresh_token: 'st-refresh-' + tokenSeq,
          expires_in: 86399, token_type: 'bearer', installed_app_id: 'inst-1' }) };
      }
      if (u.pathname === '/v1/devices') {
        return { ok: true, status: 200, json: async () => ({ items: [{
          deviceId: 'wizbulb1', label: 'WiZ bulb', manufacturerName: 'WiZ',
          components: [{ id: 'main', capabilities: [{ id: 'switch' }, { id: 'switchLevel' }, { id: 'colorTemperature' }] }] }] }) };
      }
      if (u.pathname === '/v1/devices/wizbulb1/status') {
        return { ok: true, status: 200, json: async () => ({ components: { main: {
          switch: { switch: { value: 'on' } }, switchLevel: { level: { value: 80 } },
          colorTemperature: { colorTemperature: { value: 4000 } } } } }) };
      }
      throw new Error('unexpected fetch ' + url);
    };
    try {
      // Authorization-code exchange: Basic auth + form body, rotated pair saved.
      let saved = null;
      const devs = await st.listDevices(
        { clientId: 'cid', clientSecret: 'csecret', authCode: 'code-1', redirectUri: 'https://oauth.pstmn.io/v1/callback' },
        async (next) => { saved = next; });
      ok(devs.length === 1 && devs[0].id === 'st-wizbulb1' && devs[0].status.switch_led === true,
        'smartthings oauth: WiZ bulb via SmartThings lists as light');
      ok(tokenCalls.length === 1 &&
        tokenCalls[0].auth === 'Basic ' + Buffer.from('cid:csecret').toString('base64') &&
        /grant_type=authorization_code/.test(tokenCalls[0].body) &&
        /code=code-1/.test(tokenCalls[0].body) &&
        /redirect_uri=https%3A%2F%2Foauth\.pstmn\.io%2Fv1%2Fcallback/.test(tokenCalls[0].body),
        'smartthings oauth: code exchanged with Basic auth + redirect_uri');
      ok(saved && saved.refreshToken === 'st-refresh-1' && saved.accessToken === 'st-access-1' &&
        saved.authCode === '' && saved.accessExpiresAt > Date.now(),
        'smartthings oauth: token pair persisted, code cleared');
      // Unexpired saved access token: no new token call.
      await st.listDevices(saved, async () => { throw new Error('must not save'); });
      ok(tokenCalls.length === 1, 'smartthings oauth: valid access token reused');
      // Expired access token: refresh grant, single-use rotation saved.
      let saved2 = null;
      // (different secret = cold instance: no in-memory token cache)
      await st.listDevices(Object.assign({}, saved, { clientSecret: 'csecret-cold', accessExpiresAt: Date.now() - 1000 }),
        async (next) => { saved2 = next; });
      ok(tokenCalls.length === 2 && /grant_type=refresh_token/.test(tokenCalls[1].body) &&
        /refresh_token=st-refresh-1/.test(tokenCalls[1].body),
        'smartthings oauth: expired token refreshed with refresh grant');
      ok(saved2 && saved2.refreshToken === 'st-refresh-2' && saved2.accessToken === 'st-access-2',
        'smartthings oauth: rotated refresh token persisted');
      // PAT alternative: no OAuth call at all.
      const patDevs = await st.listDevices({ token: 'pat-123' }, async () => { throw new Error('must not save'); });
      ok(patDevs.length === 1 && tokenCalls.length === 2, 'smartthings pat: token still works, no OAuth call');
      ok(st.labelOf({ clientId: 'cid' }) === 'OAuth linked' && st.labelOf({ token: 'x' }) === 'Token linked',
        'smartthings: labels distinguish OAuth vs PAT');
      // Partial OAuth creds refused with guidance.
      let refused = false;
      try { await st.listDevices({ clientId: 'cid' }, async () => {}); } catch (e) { refused = e.status === 401; }
      ok(refused, 'smartthings oauth: partial credentials refused');
    } finally { global.fetch = realFetch; }
    const wiz = require('../api/_lib/svc-wiz');
    ok(/Integrations/.test(wiz.note) && /SmartThings/.test(wiz.note) && /One WiZ home per SmartThings/.test(wiz.note),
      'wiz: page guides the SmartThings route with caveat');
    ok(wiz.staticLabel === 'Via SmartThings', 'wiz: list label says Via SmartThings');
    const cozy = require('../api/_lib/svc-cozylife');
    ok(/SmartThings/.test(cozy.note) && /Add device/.test(cozy.note) && /no hub needed/.test(cozy.note),
      'cozylife: page guides the SmartThings route');
    ok(cozy.staticLabel === 'Via SmartThings' && cozy.fields.length === 0,
      'cozylife: list label says Via SmartThings, no credential form');
    ok(/paid plan/.test(st.note) && /Country Not Supported/.test(st.note) &&
       /15 Dec 2026/.test(st.note) && !/free SmartThings OAuth app/.test(st.note),
      'smartthings: note states paid-plan requirement, no free-app promise');
    ok(/paid SmartThings plan/.test(wiz.note) && /24-hour test/.test(wiz.note),
      'wiz: note carries SmartThings paid-plan caveat');
    ok(/paid SmartThings plan/.test(cozy.note) && /24-hour test/.test(cozy.note),
      'cozylife: note carries SmartThings paid-plan caveat');
  }

  console.log('generic Other Services (2.96.00): per-service link/isolation/command/unlink');
  // Client modules are stubbed at the module boundary (protocol shapes are
  // smoke-tested per client); this proves the shared framework per service:
  // wrong creds save nothing, creds encrypted, B/owner isolation, assign +
  // state merge, command dispatch, guest block, unlink wipes.
  const svcIds = ['govee', 'switchbot', 'lifx', 'shelly', 'smartthings', 'hue',
    'meross', 'yeelight', 'aqara', 'sensibo', 'tado', 'roborock'];
  for (const k of Object.keys(process.env)) {
    if (/^(GOVEE|SWITCHBOT|LIFX|SHELLY|SMARTTHINGS|HUE|MEROSS|XIAOMI|AQARA|SENSIBO|TADO|ROBOROCK)_/.test(k)) delete process.env[k];
  }
  const svcCommands = [];
  for (const svcId of svcIds) {
    const mod = require('../api/_lib/svc-' + svcId);
    const devId = mod.prefix + 'dev1';
    mod.listDevices = async (creds) => {
      if (Object.values(creds || {}).some((v) => String(v).includes('wrong'))) {
        const { TuyaError } = require('../api/_lib/tuya');
        throw new TuyaError(mod.name + ' credentials look wrong.', 'unauthorized', 401);
      }
      return [{ id: devId, name: mod.name + ' device', category: 'dj', product: mod.name,
        online: true, supported: true, kind: 'light', status: { switch_led: true } }];
    };
    mod.command = async (creds, rawId, commands) => { svcCommands.push({ svcId, rawId, commands }); return true; };
    const credsFor = (tag) => Object.fromEntries(mod.fields.map((f) =>
      [f.key, f.type === 'email' ? svcId + '@example.com'
        : f.key === 'server' ? 'shelly-123-eu.shelly.cloud'
        : f.key === 'homeId' ? '12345'
        : tag + '-secret-' + svcId]));
    r = await call('service', 'POST', { s: svcId, action: 'link', creds: credsFor('wrong') }, A);
    ok(r.status === 401, svcId + ': wrong credentials rejected');
    ok(!(kv.get('tenant:' + idA).value.services || {})[svcId], svcId + ': failed link stored nothing');
    r = await call('service', 'POST', { s: svcId, action: 'link', creds: credsFor('good') }, A);
    ok(r.status === 200 && r.body.linked, svcId + ': A links');
    ok(!JSON.stringify(kv.get('tenant:' + idA).value).includes('good-secret-' + svcId),
      svcId + ': credentials encrypted at rest');
    r = await call('service', 'GET', null, B, { s: svcId });
    ok(r.status === 200 && !r.body.linked, svcId + ': B unlinked (isolation)');
    r = await call('service', 'GET', null, O, { s: svcId });
    ok(r.status === 200 && !r.body.linked, svcId + ': owner unlinked (isolation)');
    await call('settings', 'POST', { [svcId + 'Homes']: { homeId: 'home-uidA123', ids: [devId] } }, A);
    r = await call('state', 'GET', null, A, { homeId: 'home-uidA123' });
    ok((r.body.devices || []).some((d) => d.id === devId && d.svc === svcId),
      svcId + ': assigned device merges into state');
    r = await call('command', 'POST', { deviceId: devId, commands: [{ code: 'switch_led', value: false }] }, A);
    ok(r.status === 200 && svcCommands.some((c) => c.svcId === svcId && c.rawId === 'dev1'),
      svcId + ': command dispatched to client');
    r = await call('command', 'POST', { deviceId: devId, commands: [{ code: 'switch_led', value: true }] }, B);
    ok(r.status === 403, svcId + ': B cannot control A device');
    r = await call('service', 'GET', null, B, { s: svcId }, guestHdr(idA));
    ok(r.status === 403, svcId + ': guest cannot manage host link');
    r = await call('settings', 'POST', { [svcId + 'Homes']: { homeId: 'home-uidA123', ids: [] } }, B, null, guestHdr(idA));
    ok(r.status === 403, svcId + ': guest cannot change ' + svcId + 'Homes');
    r = await call('service', 'POST', { s: svcId, action: 'unlink' }, A);
    ok(r.status === 200 && !(kv.get('tenant:' + idA).value.services || {})[svcId],
      svcId + ': unlink wipes stored credentials');
    await call('settings', 'POST', { [svcId + 'Homes']: { homeId: 'home-uidA123', ids: [] } }, A);
  }
  // WiZ has no consumer email/password login: link must refuse honestly.
  r = await call('service', 'POST', { s: 'wiz', action: 'link', creds: {} }, A);
  ok(r.status === 501 && /SmartThings/.test(r.body.error || ''),
    'wiz: link refuses with honest not-linkable explanation');
  ok(!(kv.get('tenant:' + idA).value.services || {}).wiz, 'wiz: nothing stored');
  // CozyLife has no cloud API/login: link must refuse honestly.
  r = await call('service', 'POST', { s: 'cozylife', action: 'link', creds: {} }, A);
  ok(r.status === 501 && /SmartThings/.test(r.body.error || ''),
    'cozylife: link refuses with honest not-linkable explanation');
  ok(!(kv.get('tenant:' + idA).value.services || {}).cozylife, 'cozylife: nothing stored');
  r = await call('service', 'GET', null, A, { s: 'cozylife' });
  ok(r.status === 200 && !r.body.linked && r.body.staticLabel === 'Via SmartThings',
    'cozylife: status shows Via SmartThings, unlinked');

  console.log('owner admin: household list, disable, sign-up pause');
  r = await call('account', 'POST', { op: 'admin-households' }, A);
  ok(r.status === 403, 'tenant owner cannot list households');
  r = await call('account', 'POST', { op: 'admin-disable', id: idB, disabled: true }, A);
  ok(r.status === 403, 'tenant owner cannot disable another household');
  r = await call('account', 'POST', { op: 'admin-signup-pause', paused: true }, A);
  ok(r.status === 403, 'tenant owner cannot pause sign-ups');
  r = await call('account', 'POST', { op: 'admin-households' }, kidLogin.body.token);
  ok(r.status === 403, 'household person cannot list households');
  r = await call('account', 'POST', { op: 'admin-households' }, B, null, guestHdr('owner'));
  ok(r.status === 403, 'guest in owner home cannot list households');
  await call('users', 'POST', { op: 'create', name: 'Helper', password: 'helper-password', role: 'admin' }, O);
  const helperLogin = await call('login', 'POST', { password: 'helper-password' });
  r = await call('account', 'POST', { op: 'admin-households' }, helperLogin.body.token);
  ok(r.status === 403, 'owner-household People admin cannot list households');
  r = await call('account', 'POST', { op: 'admin-households' }, O);
  const listed = r.body.households;
  ok(r.status === 200 && r.body.signupPaused === false, 'owner lists households, sign-ups open');
  const rowA = listed.find((h) => h.id === idA), rowC = listed.find((h) => h.email === 'c@example.com');
  ok(rowA && rowA.configured && !rowA.disabled && rowA.ewelinkLinked === false, 'list shows A configured, enabled, eWeLink unlinked');
  ok(rowC && !rowC.configured, 'list shows C not set up');
  ok(!/secret|hash|clientId|passwordBox/i.test(JSON.stringify(listed)), 'household list carries no secrets');
  // Pause: new sign-ups refused, existing households unaffected.
  r = await call('account', 'POST', { op: 'admin-signup-pause', paused: true }, O);
  ok(r.status === 200 && r.body.signupPaused === true, 'owner pauses sign-ups');
  r = await call('account', 'POST', { op: 'config' });
  ok(r.body.signup === true && r.body.signupPaused === true, 'config reports sign-up paused');
  r = await call('account', 'POST', { op: 'signup', email: 'd@example.com', password: 'dave-password-123' },
    null, null, { 'x-forwarded-for': '203.0.113.50' });
  ok(r.status === 403 && r.body.code === 'signup_paused', 'paused sign-up rejected with clear code');
  r = await call('login', 'POST', { email: 'a@example.com', password: 'alice-password-1' });
  ok(r.status === 200, 'existing household still signs in while paused');
  r = await call('account', 'POST', { op: 'admin-signup-pause', paused: false }, O);
  ok(r.status === 200 && r.body.signupPaused === false, 'owner resumes sign-ups');
  r = await call('account', 'POST', { op: 'signup', email: 'd@example.com', password: 'dave-password-123' },
    null, null, { 'x-forwarded-for': '203.0.113.50' });
  ok(r.status === 200 && r.body.account.email === 'd@example.com', 'sign-up works again after unpause');
  // Disable C: session + sign-in blocked at once; enable restores sign-in
  // but not the revoked session.
  const idC = rowC.id;
  r = await call('account', 'POST', { op: 'admin-disable', id: idC, disabled: true }, O);
  ok(r.status === 200 && r.body.household.disabled === true, 'owner disables C');
  r = await call('account', 'GET', null, C);
  ok(r.status === 401, 'disabled household session blocked immediately');
  r = await call('login', 'POST', { email: 'c@example.com', password: 'carol-password-1' });
  ok(r.status === 401, 'disabled household cannot sign in');
  r = await call('account', 'GET', null, A);
  ok(r.status === 200, 'other households unaffected by disable');
  r = await call('account', 'POST', { op: 'admin-disable', id: 'h_nope', disabled: true }, O);
  ok(r.status === 404, 'disabling unknown household 404s');
  r = await call('account', 'POST', { op: 'admin-disable', id: idC, disabled: false }, O);
  ok(r.status === 200 && r.body.household.disabled === false, 'owner re-enables C');
  r = await call('login', 'POST', { email: 'c@example.com', password: 'carol-password-1' });
  ok(r.status === 200, 're-enabled household signs in again');
  r = await call('account', 'GET', null, C);
  ok(r.status === 401, 'old session stays revoked after re-enable');

  console.log('Other Services survive logout / login / password change (2.96.04)');
  // Link eWeLink + Tapo + a generic service as household A again.
  r = await call('ewelink', 'POST', { action: 'link', email: 'ew-a@example.com', password: 'ew-pass-A', countryCode: '+62' }, A);
  ok(r.status === 200 && r.body.linked, 'relink: A links eWeLink');
  r = await call('tapo', 'POST', { action: 'link', email: 'tp-a@example.com', password: 'tp-pass-A' }, A);
  ok(r.status === 200 && r.body.linked, 'relink: A links Tapo');
  r = await call('service', 'POST', { s: 'govee', action: 'link', creds: { apiKey: 'good-secret-govee' } }, A);
  ok(r.status === 200 && r.body.linked, 'relink: A links Govee');
  const linkedEverywhere = async (key, label) => {
    const ew = await call('ewelink', 'GET', null, key);
    const tp = await call('tapo', 'GET', null, key);
    const gv = await call('service', 'GET', null, key, { s: 'govee' });
    const list = await call('service', 'GET', null, key);
    ok(ew.body.linked && ew.body.email === 'ew-a@example.com'
      && tp.body.linked && tp.body.email === 'tp-a@example.com'
      && gv.body.linked
      && list.body.services.find((s) => s.id === 'govee').linked, label);
  };
  await linkedEverywhere(A, 'relink: all three show linked in the linking session');
  // Logout ends only that session; links are household state, not session state.
  const sess1 = (await call('login', 'POST', { email: 'a@example.com', password: 'alice-password-1' })).body.token;
  await linkedEverywhere(sess1, 'relink: second concurrent session sees the same links');
  r = await call('logout', 'POST', null, sess1);
  ok(r.status === 200, 'relink: logout succeeds');
  r = await call('account', 'GET', null, sess1);
  ok(r.status === 401, 'relink: logged-out session is dead');
  const sess2 = (await call('login', 'POST', { email: 'a@example.com', password: 'alice-password-1' })).body.token;
  ok(sess2 && sess2 !== sess1, 'relink: fresh login mints a new session');
  await linkedEverywhere(sess2, 'relink: still linked after logout + login, no relink');
  r = await call('tapo', 'POST', { action: 'devices' }, sess2);
  ok(r.body.devices.length === 2, 'relink: Tapo devices list after relogin');
  r = await call('ewelink', 'POST', { action: 'devices' }, sess2);
  ok(r.body.devices.length === 1, 'relink: eWeLink devices list after relogin');
  // Password change signs out other sessions but must not touch links.
  const sess3 = (await call('login', 'POST', { email: 'a@example.com', password: 'alice-password-1' })).body.token;
  r = await call('account', 'POST', { op: 'password', current: 'alice-password-1', password: 'alice-password-2' }, sess2);
  ok(r.status === 200, 'relink: password change succeeds');
  await linkedEverywhere(sess2, 'relink: still linked in the password-changing session');
  await call('logout', 'POST', null, sess2);
  r = await call('login', 'POST', { email: 'a@example.com', password: 'alice-password-1' });
  ok(r.status === 401, 'relink: old password no longer signs in');
  const sess4 = (await call('login', 'POST', { email: 'a@example.com', password: 'alice-password-2' })).body.token;
  await linkedEverywhere(sess4, 'relink: still linked after password change + relogin');
  ok(sess3 !== sess4, 'relink: sessions are distinct tokens');
  // Setup re-save (Tuya config) must not drop service links either.
  r = await call('account', 'POST',
    { op: 'setup', clientId: 'clientA123456', secret: 'secretAplaintext0123456789abcdef', uid: 'uidA123', region: 'sg' }, sess4);
  ok(r.status === 200, 'relink: Tuya setup re-save succeeds');
  await linkedEverywhere(sess4, 'relink: still linked after Tuya setup re-save');

  console.log('owner household links persist without env (2.96.04)');
  // Tapo: form link saves the login encrypted; losing the TP-Link session
  // (refresh-token expiry) re-signs-in by itself instead of needing a relink.
  r = await call('tapo', 'POST', { action: 'link', email: 'tp-owner@example.com', password: 'tp-pass-O' }, O);
  ok(r.status === 200 && r.body.linked, 'owner tapo: form link succeeds');
  ok(kv.has('tapo:creds') && !JSON.stringify(kv.get('tapo:creds').value).includes('tp-pass-O'),
    'owner tapo: login saved encrypted');
  r = await call('tapo', 'GET', null, O);
  ok(r.body.linked && r.body.email === 'tp-owner@example.com', 'owner tapo: shows linked with email');
  kv.delete('tapo:session');
  await ctx.run({ tenantId: 'owner' }, async () => cache.forget('tapo:devices'));
  r = await call('tapo', 'POST', { action: 'devices' }, O);
  ok(r.status === 200 && r.body.devices.length === 2, 'owner tapo: expired session re-signs-in, no relink');
  r = await call('tapo', 'POST', { action: 'unlink' }, O);
  ok(r.status === 200 && !kv.has('tapo:creds'), 'owner tapo: unlink wipes saved login');
  r = await call('tapo', 'GET', null, O);
  ok(!r.body.linked, 'owner tapo: unlinked after unlink');
  // eWeLink: same for the owner form link.
  r = await call('ewelink', 'POST', { action: 'link', email: 'ew-owner@example.com', password: 'ew-pass-O', countryCode: '+62' }, O);
  ok(r.status === 200 && r.body.linked, 'owner ewelink: form link succeeds');
  ok(kv.has('ewelink:creds') && !JSON.stringify(kv.get('ewelink:creds').value).includes('ew-pass-O'),
    'owner ewelink: login saved encrypted');
  r = await call('ewelink', 'GET', null, O);
  ok(r.body.linked && r.body.email === 'ew-owner@example.com', 'owner ewelink: shows linked with email');
  kv.delete('ewelink:token');
  await ctx.run({ tenantId: 'owner' }, async () => cache.forget('ewelink:things'));
  r = await call('ewelink', 'POST', { action: 'devices' }, O);
  ok(r.status === 200 && r.body.devices.length === 1, 'owner ewelink: expired token re-signs-in, no relink');
  r = await call('ewelink', 'POST', { action: 'unlink' }, O);
  ok(r.status === 200 && !kv.has('ewelink:creds'), 'owner ewelink: unlink wipes saved login');
  r = await call('ewelink', 'GET', null, O);
  ok(!r.body.linked, 'owner ewelink: unlinked after unlink');
  // Generic service: a form link wins over env and survives env removal
  // (OAuth rotation persists the same way, so env copies going stale is fine).
  process.env.GOVEE_API_KEY = 'env-secret-govee';
  r = await call('service', 'POST', { s: 'govee', action: 'link', creds: { apiKey: 'form-secret-govee' } }, O);
  ok(r.status === 200 && r.body.linked, 'owner govee: form link succeeds with env set');
  ok(kv.has('svc:govee') && !JSON.stringify(kv.get('svc:govee').value).includes('form-secret-govee'),
    'owner govee: form credentials saved encrypted despite env');
  delete process.env.GOVEE_API_KEY;
  r = await call('service', 'GET', null, O, { s: 'govee' });
  ok(r.body.linked, 'owner govee: still linked after env removed, no relink');
  // Rotation race: stored creds change mid-call (another instance rotated a
  // single-use refresh token); the call retries once with the fresh copy.
  {
    const services = require('../api/_lib/services');
    const govee = require('../api/_lib/svc-govee');
    const realList = govee.listDevices;
    let attempts = 0;
    govee.listDevices = async (creds) => {
      attempts++;
      if (attempts === 1) {
        await store.setJSON('svc:govee', { label: 'API key linked', box: secrets.encrypt(JSON.stringify({ apiKey: 'rotated-secret-govee' })) });
        const { TuyaError } = require('../api/_lib/tuya');
        throw new TuyaError('refresh token already used', 'unauthorized', 401);
      }
      return [{ id: 'gv-dev1', name: 'Govee device', online: true, supported: true, kind: 'light', status: {} }];
    };
    try {
      const devs = await ctx.run({ tenantId: 'owner', tenant: null },
        () => services.listDevices(services.byId('govee'), { fresh: true }));
      ok(attempts === 2 && devs.length === 1, 'rotation race: retry with fresh stored credentials succeeds');
    } finally { govee.listDevices = realList; }
  }
  r = await call('service', 'POST', { s: 'govee', action: 'unlink' }, O);
  ok(r.status === 200 && !kv.has('svc:govee'), 'owner govee: unlink wipes saved credentials');


  console.log('party mode engine + scene setup (2.96.06)');
  {
    const fs = require('fs');
    const appJs = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const m = appJs.match(/\/\/ PARTY-ENGINE-START[\s\S]*?\/\/ PARTY-ENGINE-END/);
    ok(!!m, 'party engine helpers present in app.js');
    const eng = new Function(m[0] + '\n; return { partyClampBpm, partyBeatMs, partyNextAt, partyExpired, PARTY_MAX_MS, PARTY_MAX_FAILURES };')();
    ok(eng.partyClampBpm(10) === 30 && eng.partyClampBpm(999) === 180 && eng.partyClampBpm(120) === 120
      && eng.partyClampBpm('x') === 120, 'party BPM clamps to 30-180, default 120');
    ok(eng.partyBeatMs(120) === 500 && eng.partyBeatMs(60) === 1000, 'party beat interval from BPM');
    ok(eng.partyNextAt(1000, 120, 1100) === 1500, 'party beats stay on a steady grid');
    ok(eng.partyNextAt(1000, 120, 5000) === 5500, 'party re-anchors after a long stall instead of bursting');
    ok(!eng.partyExpired(0, eng.PARTY_MAX_MS - 1) && eng.partyExpired(0, eng.PARTY_MAX_MS), 'party auto-stops at 30 minutes');
    ok(eng.PARTY_MAX_FAILURES === 3, 'party stops after 3 failed commands');
    ok(appJs.includes("case 'party-scene'") && appJs.includes("case 'party-toggle'"), 'party scene tile + device toggle wired');
  }
  r = await call('settings', 'POST', { party: { homeId: 'home-uidA123', ids: ['devA', 'devA', 'bad id!'], bpm: 999, colour: true } }, sess4);
  ok(r.status === 200 && r.body.party['home-uidA123'].bpm === 180
    && JSON.stringify(r.body.party['home-uidA123'].ids) === '["devA"]'
    && r.body.party['home-uidA123'].colour === true, 'party setup saved per home, BPM clamped, ids cleaned');
  // B's earlier grants were revoked above: re-invite (member + admin) for these checks.
  r = await call('users', 'POST', { op: 'invite', email: 'b@example.com', homeId: 'home-uidA123', role: 'member' }, sess4);
  await call('account', 'POST', { op: 'invite-accept', id: r.body.invites.find((i) => i.homeId === 'home-uidA123' && i.status === 'pending').id }, B);
  r = await call('users', 'POST', { op: 'invite', email: 'b@example.com', homeId: 'home2-uidA123', role: 'admin' }, sess4);
  await call('account', 'POST', { op: 'invite-accept', id: r.body.invites.find((i) => i.homeId === 'home2-uidA123' && i.status === 'pending').id }, B);
  r = await call('settings', 'POST', { party: { homeId: 'home-uidA123', ids: [], bpm: 120 } }, B, null, guestHdr(idA));
  ok(r.status === 403, 'member guest cannot change party setup');
  r = await call('settings', 'POST', { party: { homeId: 'home2-uidA123', ids: ['dev-home2-uidA123'], bpm: 90 } }, B, null, guestHdr(idA));
  ok(r.status === 200 && r.body.party['home2-uidA123'].bpm === 90, 'admin guest can change party setup in granted home');
  r = await call('settings', 'GET', null, B, null, guestHdr(idA));
  ok(r.body.party && r.body.party['home-uidA123'] && r.body.party['home2-uidA123'], 'guest sees party setup for granted homes only');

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
  const stillA = await call('settings', 'GET', null, sess4);
  ok(stillA.body.icons.devA === 'lamp', 'A untouched by B deletion');
  const stillO = await call('settings', 'GET', null, O);
  ok(stillO.body.icons.devO === 'fan', 'owner untouched by B deletion');

  console.log('no swipe-back edge guard (2.96.07)');
  {
    const fs = require('fs'); const path = require('path');
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok(!appJs.includes('Swipe back from the left edge'), 'app swipe-back gesture removed');
    const m = appJs.match(/const EDGE_GUARD_PX = (\d+);\s*const edgeGuardBlocks = ([^;]+);/);
    ok(!!m, 'edge guard logic present');
    const EDGE_GUARD_PX = Number(m[1]);
    const edgeGuardBlocks = eval(m[2]);
    ok(edgeGuardBlocks(0, 60, 4) === true, 'rightward drag from left edge blocked');
    ok(edgeGuardBlocks(24, 60, 4) === true, 'drag starting at 24px blocked');
    ok(edgeGuardBlocks(25, 60, 4) === false, 'drag starting past edge zone untouched');
    ok(edgeGuardBlocks(0, 8, 2) === false, 'small movement untouched');
    ok(edgeGuardBlocks(0, 60, 80) === false, 'vertical-dominant drag untouched (scroll/dim)');
    ok(edgeGuardBlocks(0, -60, 4) === false, 'leftward drag untouched');
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
    ok(css.includes('overscroll-behavior-x: none'), 'overscroll-behavior-x none set');
  }


  console.log('saved switch names at boot (2.96.08)');
  {
    const fs = require('fs'); const path = require('path');
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const m = appJs.match(/\/\/ APP-NAMES-START[\s\S]*?\/\/ APP-NAMES-END/);
    ok(!!m, 'app-names helpers present');
    const h = new Function(m[0] + '\n; return { collectAppNames, pickChannelName };')();
    const keys = ['ewelinkNames', 'tapoNames', 'smartthingsNames'];
    const settings = { ewelinkNames: { 'ew-1': { switch_2: 'Luma' } },
      tapoNames: { 'tp-1': { switch_1: 'Kettle' } },
      smartthingsNames: { 'st-1': { switch_2: 'Desk' } } };
    const names = h.collectAppNames(settings, keys);
    ok(h.pickChannelName(names, undefined, 'ew-1', 'switch_2') === 'Luma',
      'boot with no spec loaded: saved eWeLink name shows, not Switch 2');
    ok(h.pickChannelName(names, 'loading', 'ew-1', 'switch_2') === 'Luma',
      'spec still loading (deferred prefetch): saved name shows');
    ok(h.pickChannelName(names, { codes: {}, failed: true }, 'ew-1', 'switch_2') === 'Luma',
      'spec failed/offline eWeLink: saved name still shows');
    ok(h.pickChannelName(names, { names: { switch_2: 'Switch 2' } }, 'ew-1', 'switch_2') === 'Luma',
      'stale spec never overwrites a known saved name');
    ok(h.pickChannelName(names, { names: {} }, 'tp-1', 'switch_1') === 'Kettle'
      && h.pickChannelName(names, null, 'st-1', 'switch_2') === 'Desk',
      'Tapo + Other Services names fixed on the same path');
    ok(h.pickChannelName(names, { names: { switch_1: 'Monitor' } }, 'dev12', 'switch_1') === 'Monitor',
      'Tuya spec names still work when no app-layer name exists');
    ok(h.collectAppNames(null, keys) === null && h.collectAppNames({}, keys) === null,
      'absent settings keep known names instead of wiping them');
    ok(appJs.includes('applyAppNames(snap.settings)') && appJs.includes('applyAppNames(data.settings)'),
      'names seeded from boot snapshot and every state payload');
    const services = require('../api/_lib/services');
    const host = { ewelinkHomes: { h1: ['ew-1'], h2: ['ew-2'] },
      ewelinkNames: { 'ew-1': { switch_2: 'Luma' }, 'ew-2': { switch_1: 'Secret' } },
      smartthingsHomes: { h1: ['st-1'] }, smartthingsNames: { 'st-1': { switch_2: 'Desk' } } };
    const guest = services.namesForHomes(host, ['h1']);
    ok(guest.ewelinkNames['ew-1'].switch_2 === 'Luma' && !guest.ewelinkNames['ew-2']
      && guest.smartthingsNames['st-1'].switch_2 === 'Desk',
      'guest gets saved names for granted homes only');
  }


  console.log('Tuya-native switch names at boot (2.96.17)');
  {
    const fs = require('fs'); const path = require('path');
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const m = appJs.match(/\/\/ APP-NAMES-START[\s\S]*?\/\/ APP-NAMES-END/);
    const h = new Function(m[0] + '\n; return { collectAppNames, pickChannelName, mergeAppNames };')();
    // Donut Lamp: Tuya wall-switch channel renamed in Tuya, mirrored to settings.
    const names = h.collectAppNames({ tuyaNames: { dev9: { switch_2: 'Donut Lamp' } } },
      ['ewelinkNames', 'tapoNames', 'tuyaNames']);
    ok(h.pickChannelName(names, undefined, 'dev9', 'switch_2') === 'Donut Lamp',
      'boot before spec prefetch: mirrored Tuya name shows, not Switch 2');
    ok(h.pickChannelName(names, 'loading', 'dev9', 'switch_2') === 'Donut Lamp',
      'spec still queued/loading: mirrored Tuya name shows');
    const merged = h.mergeAppNames({ dev9: { switch_2: 'Donut Lamp' } }, { 'ew-1': { switch_2: 'Luma' } });
    ok(merged.dev9.switch_2 === 'Donut Lamp' && merged['ew-1'].switch_2 === 'Luma'
      && h.mergeAppNames(merged, null).dev9.switch_2 === 'Donut Lamp',
      'persisted names survive a payload that does not mention them');
    ok(h.mergeAppNames({ dev9: { switch_2: 'Old' } }, { dev9: { switch_2: 'Donut Lamp' } }).dev9.switch_2 === 'Donut Lamp',
      'settings overlay wins over a stale persisted name');
    ok(appJs.includes("'tuyaNames'") && appJs.includes('seedPersistedAppNames();')
      && appJs.includes('persistAppNames();'),
      'client seeds persisted names before first paint and persists learned names');
    const specJs = fs.readFileSync(path.join(__dirname, '..', 'api/_routes/spec.js'), 'utf8');
    const renameJs = fs.readFileSync(path.join(__dirname, '..', 'api/_routes/rename.js'), 'utf8');
    const stateJs = fs.readFileSync(path.join(__dirname, '..', 'api/_routes/state.js'), 'utf8');
    ok(specJs.includes('settings.tuyaNames') && renameJs.includes('settings.tuyaNames'),
      'spec fetch and rename both mirror Tuya names into settings');
    ok(stateJs.includes('tuyaNames: Object.fromEntries'),
      'guest state payload scopes tuyaNames to payload devices');
  }

  // ---- 2.96.09: one UIX at every regular size ----
  console.log('unified responsive UIX (2.96.09)');
  {
    const fs = require('fs'); const path = require('path');
    const appJs2 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const appCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
    ok(appJs2.includes("matchMedia('(min-width: 99999px)')"),
      'no separate wide layout: laptop/tablet render the mobile views');
    ok(appCss.includes('@media (min-width: 700px)') && appCss.includes('html:not(.kiosk) .rail'),
      'rail/panel retired at tablet+laptop, kiosk exempt');
    ok(appCss.includes('width: min(430px, calc(100vw - 28px))'),
      'floating tab pill centred and capped like mobile');
    ok(appCss.includes('grid-template-columns: repeat(3, minmax(0, 1fr))')
      && appCss.includes('grid-template-columns: repeat(4, minmax(0, 1fr))'),
      'extra width buys tile columns, same proportions');
    ok(appCss.includes('max-width: 720px; margin-inline: auto'),
      'reading pages stay a centred column, not stretched');
    ok(!appCss.includes('html.kiosk .tabbar { display: grid'),
      'wall-tablet HomeView untouched by the unified block');
  }


  // ---- 2.96.10: SmartThings garage doors / binary covers ----
  console.log('binary covers: garage door buttons (2.96.10)');
  {
    // Earlier sections stubbed these modules in the require cache; reload fresh.
    delete require.cache[require.resolve('../api/_lib/svc-smartthings')];
    delete require.cache[require.resolve('../api/_lib/svc-shelly')];
    const st = require('../api/_lib/svc-smartthings');
    const realFetch = global.fetch;
    const sent = [];
    const dev = (id, label, caps) => ({ deviceId: id, label, components: [{ id: 'main', capabilities: caps.map((c) => ({ id: c })) }] });
    const statuses = {
      garage1: { garageDoorControl: { door: { value: 'closed' } } },
      garage2: { garageDoorControl: { door: { value: 'opening' } } },
      shade1: { windowShade: { windowShade: { value: 'partially open' } } },
      shade2: { windowShade: { windowShade: { value: 'opening' } }, windowShadeLevel: { shadeLevel: { value: 40 } } },
      door1: { doorControl: { door: { value: 'unknown' } } }
    };
    global.fetch = async (url, opts) => {
      const u = new URL(url);
      if (u.pathname === '/v1/devices') return { ok: true, status: 200, json: async () => ({ items: [
        dev('garage1', 'Garage door', ['garageDoorControl']),
        dev('garage2', 'Garage two', ['garageDoorControl']),
        dev('shade1', 'Shade', ['windowShade']),
        dev('shade2', 'Level shade', ['windowShade', 'windowShadeLevel']),
        dev('door1', 'Door', ['doorControl'])
      ] }) };
      const m = u.pathname.match(/^\/v1\/devices\/([^/]+)\/(status|commands)$/);
      if (m && m[2] === 'status') return { ok: true, status: 200, json: async () => ({ components: { main: statuses[m[1]] } }) };
      if (m && m[2] === 'commands') { sent.push({ id: m[1], body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({ results: [{ status: 'ACCEPTED' }] }) }; }
      throw new Error('unexpected fetch ' + url);
    };
    try {
      const creds = { token: 'pat-garage-test' };
      const devs = await st.listDevices(creds, async () => {});
      const byId = Object.fromEntries(devs.map((d) => [d.id, d]));
      const g = byId['st-garage1'].status;
      ok(g.cover_binary === true && g.control === 'close' && g.percent_control === 0 && g.percent_state === 0 && g.cover_state === 'closed',
        'garage closed: binary + control + percent exposed (buttons/quick control key off these)');
      const g2 = byId['st-garage2'].status;
      ok(g2.cover_state === 'opening' && g2.control === 'open' && g2.percent_control === 100 && !('percent_state' in g2),
        'garage opening: target + moving state, no faked current position');
      const sh = byId['st-shade1'].status;
      ok(sh.cover_binary === true && sh.cover_state === 'partially open' && 'control' in sh && !('percent_control' in sh),
        'shade partially open: buttons via control, no faked percent');
      const sh2 = byId['st-shade2'].status;
      ok(!sh2.cover_binary && sh2.percent_state === 40 && sh2.percent_control === 40 && sh2.cover_state === 'opening',
        'shade with level: real position kept, not binary');
      ok(byId['st-door1'].status.cover_state === 'unknown' && 'control' in byId['st-door1'].status,
        'door unknown: still controllable');
      await st.command(creds, 'garage1', [{ code: 'control', value: 'open' }], async () => {});
      ok(sent.at(-1).body.commands[0].capability === 'garageDoorControl' && sent.at(-1).body.commands[0].command === 'open',
        'garage Open button -> garageDoorControl open');
      await st.command(creds, 'garage1', [{ code: 'percent_control', value: 80 }], async () => {});
      ok(sent.at(-1).body.commands[0].command === 'open', 'garage drag past halfway -> open');
      await st.command(creds, 'garage1', [{ code: 'percent_control', value: 20 }], async () => {});
      ok(sent.at(-1).body.commands[0].command === 'close', 'garage drag below halfway -> close');
      let stopErr = null;
      try { await st.command(creds, 'garage1', [{ code: 'control', value: 'stop' }], async () => {}); } catch (e) { stopErr = e; }
      ok(stopErr && /no Stop command/.test(stopErr.message) && sent.length === 3,
        'garage Stop: refused honestly, no invalid command sent');
      await st.command(creds, 'shade1', [{ code: 'control', value: 'stop' }], async () => {});
      ok(sent.at(-1).body.commands[0].capability === 'windowShade' && sent.at(-1).body.commands[0].command === 'pause',
        'shade Stop -> windowShade pause');
      await st.command(creds, 'shade2', [{ code: 'percent_control', value: 65 }], async () => {});
      ok(sent.at(-1).body.commands[0].capability === 'windowShadeLevel' && sent.at(-1).body.commands[0].command === 'setShadeLevel'
        && sent.at(-1).body.commands[0].arguments[0] === 65, 'level shade drag -> setShadeLevel');
    } finally { global.fetch = realFetch; }

    // Shelly uncalibrated cover: same binary gap, same fix.
    const shelly = require('../api/_lib/svc-shelly');
    const shellySent = [];
    global.fetch = async (url, opts) => {
      const u = new URL(url);
      if (u.pathname === '/device/all_status') return { ok: true, status: 200, text: async () => JSON.stringify({ isok: true, data: {
        devices_status: { shcover1: { online: true, device_status: { 'cover:0': { state: 'closed' } } } },
        devices: { shcover1: { name: 'Shelly shutter', type: 'SNSW-102P16EU' } } } }) };
      shellySent.push({ path: u.pathname, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, text: async () => JSON.stringify({ isok: true }) };
    };
    try {
      const creds = { authKey: 'testkey', server: 'shelly-1-eu.shelly.cloud' };
      const devs = await shelly.listDevices(creds);
      ok(devs[0].status.cover_binary === true && devs[0].status.control === 'close' && devs[0].status.percent_control === 0,
        'shelly state-only cover: binary + control exposed');
      await shelly.command(creds, 'shcover1', [{ code: 'percent_control', value: 90 }]);
      ok(shellySent.at(-1).body.position === 'open', 'shelly binary drag -> open, not a position');
    } finally { global.fetch = realFetch; }

    const fs = require('fs'); const path = require('path');
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    ok(appJs.includes("v !== 'stop' || ('control' in d.status && !coverBinary(d))"),
      'client hides Stop on binary covers');
    ok(appJs.includes("coverBinary(d) ? [['Open', 'open'], ['Close', 'close']]"),
      'scene editor drops Stop chip for binary covers');
    ok(appJs.includes('const v = coverBinary(x) ? (pct >= 50 ? 100 : 0) : pct'),
      'client drag snaps binary covers to open/closed');
    const iconKeys = ['blackdesk', 'whitecolumn', 'orangedonut', 'bluetable', 'whiteac', 'paperlantern', 'orangestar'];
    const iconNames = ['Black desk lamp', 'White column lamp', 'Orange donut lamp', 'Blue table lamp', 'White air conditioner', 'Paper lantern lamp', 'Orange star lamp'];
    ok(iconKeys.every((k, i) => appJs.includes(k + ':') && appJs.includes("['" + k + "', '" + iconNames[i] + "']") && /^[a-z]{1,16}$/.test(k)),
      'seven Apple Home-style device icons registered with picker labels (sync-safe keys)');
    ok(iconKeys.every((k) => {
      const pf = appJs.slice(appJs.indexOf('const PF = {'));
      const line = pf.split('\n').find((l) => l.trim().startsWith(k + ':')) || '';
      const pLine = appJs.split('\n').find((l) => l.trim().startsWith(k + ':')) || '';
      return line.includes('{ b:') && !/#[0-9a-fA-F]{3,8}/.test(line) && !/#[0-9a-fA-F]{3,8}/.test(pLine);
    }), 'seven icons are single-colour filled glyphs (PF body, no product colours)');

    // Running-fan spin (2.96.16): blades group, speed-mapped duration, reduced-motion off.
    const appCssFan = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
    ok(appJs.includes('<g class="fan-blades">') && appJs.includes(' fan-spin') && appJs.includes('--fan-dur:'),
      'fan glyph blades wrapped for spinning, duration passed as CSS var');
    const fanFn = appJs.slice(appJs.indexOf('function fanDurFromStatus'), appJs.indexOf('function deviceIcon'));
    const fanDur = eval('(' + fanFn.replace('function fanDurFromStatus', 'function') + ')');
    ok(fanDur({}) === 1.2 && fanDur({ fan_speed_percent: 1 }) === 2.5 && fanDur({ fan_speed_percent: 100 }) === 0.4 &&
       fanDur({ fan_speed_percent: 60 }) > 0.4 && fanDur({ fan_speed_percent: 60 }) < 2.5 &&
       fanDur({ fan_speed_enum: 'low' }) > fanDur({ fan_speed_enum: 'high' }) &&
       fanDur({ fan_speed: 1 }) > fanDur({ fan_speed: 5 }),
      'fan spin duration maps speed to 2.5s..0.4s per revolution, 1.2s default');
    ok(appCssFan.includes('@keyframes fan-spin') && appCssFan.includes('.fan-spin .fan-blades') &&
       /prefers-reduced-motion: reduce\) \{[^}]*\.fan-spin \.fan-blades \{ animation: none/.test(appCssFan),
      'fan spin keyframes present, disabled under prefers-reduced-motion');
    ok(appJs.includes("id: 'dev22', name: 'Ceiling fan', category: 'fs'") && appJs.includes('fan_speed_percent: 60'),
      'demo mode has a running ceiling fan');

  }

  console.log('\nAll ' + passed + ' checks passed.');
})().catch((e) => { console.error('\nFAILED:', e.message); process.exit(1); });
