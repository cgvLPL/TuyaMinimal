// migrate-db endpoint tests (2.96.14; AUTO_RUN_SECRET auth 2.96.15). Plain node:
//   node tests/migrate.test.js
// Fake in-memory raw backends are injected via store._setRawForTests; the
// real route handler is invoked with mock req/res. No database drivers or
// env credentials needed.
'use strict';
const assert = require('assert');
const crypto = require('crypto');

delete process.env.DATABASE_URL;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_ACTIVE;
process.env.AUTO_RUN_SECRET = 'test-migrate-secret';

const store = require('../api/_lib/store');
const route = require('../api/_routes/migrate-db');

let passed = 0;
function ok(cond, label) { assert(cond, label); passed++; console.log('  ok - ' + label); }

function fakeRaw() {
  const kv = new Map(), act = new Map();
  return {
    _kv: kv, _act: act,
    configured: () => true,
    counts: async () => ({ kv: kv.size, activity: act.size }),
    listAllKv: async () => Array.from(kv.values()).map((r) => ({ ...r })),
    listAllActivity: async () => Array.from(act.values()).map((r) => ({ ...r })),
    upsertKvRows: async (rows) => { for (const r of rows) kv.set(r.key, { ...r }); return rows.length; },
    insertActivityRows: async (rows) => {
      for (const r of rows) if (!act.has(r.id)) act.set(r.id, { ...r });
      return rows.length;
    }
  };
}

async function call(body, headers) {
  const req = { method: 'POST', headers: headers || {}, query: {}, body };
  const res = {
    statusCode: null, headers: {}, body: null,
    setHeader(k, v) { this.headers[k] = v; },
    end(s) { this.body = s ? JSON.parse(s) : null; }
  };
  await route(req, res);
  return res;
}
const auth = { 'x-migrate-secret': 'test-migrate-secret' };
const hash = (value, expires) => crypto.createHash('sha256')
  .update(String(value) + '|' + (expires || '')).digest('hex');

(async () => {
  const neon = fakeRaw(), turso = fakeRaw();
  store._setRawForTests({ neon, turso });

  // ---- auth ----
  let res = await call({ op: 'status' }, {});
  ok(res.statusCode === 401, 'missing secret rejected 401');
  res = await call({ op: 'status' }, { 'x-migrate-secret': 'wrong' });
  ok(res.statusCode === 401, 'wrong secret rejected 401');
  const savedSecret = process.env.AUTO_RUN_SECRET;
  delete process.env.AUTO_RUN_SECRET;
  res = await call({ op: 'status' }, auth);
  ok(res.statusCode === 404, 'AUTO_RUN_SECRET unset -> 404 disabled');
  process.env.AUTO_RUN_SECRET = savedSecret;
  res = await call({ op: 'nope' }, auth);
  ok(res.statusCode === 400, 'unknown op rejected 400');

  // ---- seed source ----
  const future = Date.now() + 86400000;
  neon._kv.set('settings', { key: 'settings', value: '{"a":1}', expires_at: null });
  neon._kv.set('sess:abc', { key: 'sess:abc', value: '{"u":1}', expires_at: future });
  neon._kv.set('fail:1.2.3.4', { key: 'fail:1.2.3.4', value: '3', expires_at: future });
  neon._act.set('a1', { id: 'a1', at: 1000, user_id: null, user_name: 'Ray', home_id: 'h1', kind: 'x', text: 'one', tenant_id: null });
  neon._act.set('a2', { id: 'a2', at: 2000, user_id: null, user_name: 'Ray', home_id: null, kind: 'x', text: 'two', tenant_id: 'h_t1' });

  // ---- status ----
  res = await call({ op: 'status' }, auth);
  ok(res.statusCode === 200 && res.body.neon.counts.kv === 3 && res.body.neon.counts.activity === 2,
    'status reports source counts');
  ok(res.body.turso.counts.kv === 0 && res.body.turso.counts.activity === 0, 'status reports empty target');
  ok(!JSON.stringify(res.body).includes('"a":1'), 'status leaks no values');

  // ---- copy ----
  res = await call({ op: 'copy' }, auth);
  ok(res.statusCode === 200 && res.body.copied.kv === 3 && res.body.copied.activity === 2, 'copy counts');
  ok(turso._kv.get('settings').value === '{"a":1}', 'copy moved settings value');
  ok(turso._kv.get('sess:abc').expires_at === future, 'copy preserves expires_at verbatim');
  ok(turso._kv.get('settings').expires_at === null, 'copy preserves null expiry');
  ok(turso._act.size === 2 && turso._act.get('a2').tenant_id === 'h_t1', 'copy moved activity rows');
  const manifest = res.body.manifest;
  ok(manifest.kv.settings === hash('{"a":1}', null), 'manifest hash for settings correct');
  ok(manifest.kv['sess:abc'] === hash('{"u":1}', future), 'manifest hash includes expiry');
  ok(manifest.activityIds.length === 2 && manifest.activityIds.includes('a1'), 'manifest lists activity ids');
  ok(!JSON.stringify(res.body).includes('{"a":1}'), 'copy response leaks no values');

  // idempotent second run
  res = await call({ op: 'copy' }, auth);
  ok(res.statusCode === 200 && turso._kv.size === 3 && turso._act.size === 2, 'second copy idempotent');

  // ---- merge: set up divergence since flip ----
  // source-only change -> copied
  neon._kv.set('settings', { key: 'settings', value: '{"a":2}', expires_at: null });
  // both changed differently -> conflict, target kept
  neon._kv.set('sess:abc', { key: 'sess:abc', value: '{"u":2}', expires_at: future });
  turso._kv.set('sess:abc', { key: 'sess:abc', value: '{"u":3}', expires_at: future });
  // target-only change -> stands, not overwritten, no conflict
  turso._kv.set('fail:1.2.3.4', { key: 'fail:1.2.3.4', value: '7', expires_at: future });
  // new in source -> copied
  neon._kv.set('tenant:new', { key: 'tenant:new', value: '{"t":1}', expires_at: null });
  // created on both sides differently -> conflict
  neon._kv.set('invite:x', { key: 'invite:x', value: '"src"', expires_at: null });
  turso._kv.set('invite:x', { key: 'invite:x', value: '"tgt"', expires_at: null });
  // deleted in source -> reported, kept in target
  neon._kv.set('gone', { key: 'gone', value: '"x"', expires_at: null }); // present at flip in manifest? no — add below
  const manifest2 = JSON.parse(JSON.stringify(manifest));
  manifest2.kv.gone = hash('"x"', null);
  turso._kv.set('gone', { key: 'gone', value: '"x"', expires_at: null });
  neon._kv.delete('gone');
  // activity union: a3 only in source, a4 only in target
  neon._act.set('a3', { id: 'a3', at: 3000, user_id: null, user_name: 'Ray', home_id: null, kind: 'x', text: 'three', tenant_id: null });
  turso._act.set('a4', { id: 'a4', at: 4000, user_id: null, user_name: 'Ray', home_id: null, kind: 'x', text: 'four', tenant_id: null });

  res = await call({ op: 'merge', manifest: manifest2 }, auth);
  ok(res.statusCode === 200, 'merge succeeds');
  ok(turso._kv.get('settings').value === '{"a":2}', 'merge copies source-only change');
  ok(turso._kv.get('sess:abc').value === '{"u":3}', 'merge keeps target on both-changed conflict');
  ok(res.body.conflicts.includes('sess:abc'), 'both-changed key listed as conflict');
  ok(turso._kv.get('fail:1.2.3.4').value === '7', 'merge leaves target-only change standing');
  ok(!res.body.conflicts.includes('fail:1.2.3.4'), 'target-only change is not a conflict');
  ok(turso._kv.get('tenant:new').value === '{"t":1}', 'merge copies new source key');
  ok(turso._kv.get('invite:x').value === '"tgt"' && res.body.conflicts.includes('invite:x'),
    'both-created-differently is a conflict, target kept');
  ok(res.body.deletedInSource.includes('gone') && turso._kv.has('gone'),
    'deleted-in-source reported, not deleted from target');
  ok(turso._act.has('a3') && turso._act.has('a4') && turso._act.size === 4, 'activity union by id');
  ok(res.body.copied.kv === 2 && res.body.copied.activity === 1, 'merge copied counts (settings + tenant:new, a3)');
  ok(!JSON.stringify(res.body).includes('"a":2'), 'merge response leaks no values');

  // merge without manifest -> 400
  res = await call({ op: 'merge' }, auth);
  ok(res.statusCode === 400, 'merge without manifest rejected 400');

  // re-running merge with same manifest: settings now equal, conflicts persist
  res = await call({ op: 'merge', manifest: manifest2 }, auth);
  ok(res.body.copied.kv === 0 && res.body.conflicts.includes('sess:abc'), 'merge re-run copies nothing new');

  console.log('\nAll ' + passed + ' migrate checks passed.');
})().catch((e) => { console.error('\nFAILED:', e && e.message); process.exit(1); });
