// Turso (libSQL) backend tests (2.96.13, TURSO_ACTIVE flag 2.96.14). Plain node:
//   node tests/turso.test.js
// Needs @libsql/client installed (npm install). Runs the real store against
// a local in-memory libSQL database via the env-gated selection path, with
// no Neon env set — proving both the SQL port and the gating.
'use strict';
const assert = require('assert');

delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.NEON_DATABASE_URL;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
process.env.TURSO_DATABASE_URL = ':memory:';
delete process.env.TURSO_AUTH_TOKEN; // local URLs need no token
process.env.TURSO_ACTIVE = '1'; // 2.96.14: configured is not active without the flag

const store = require('../api/_lib/store');
const ctx = require('../api/_lib/context');

let passed = 0;
function ok(cond, label) { assert(cond, label); passed++; console.log('  ok - ' + label); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // ---- gating ----
  ok(store.enabled() === true, 'enabled with TURSO_DATABASE_URL=:memory: + TURSO_ACTIVE=1 (no Neon env)');
  delete process.env.TURSO_ACTIVE;
  ok(store.enabled() === false, 'Turso configured but flag off does not enable (Neon path would be used)');
  ok(store._backendState().tursoConfigured === true && store._backendState().tursoActive === false,
    'backend state distinguishes configured from active');
  process.env.TURSO_ACTIVE = '1';
  const savedUrl = process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_DATABASE_URL;
  ok(store.enabled() === false, 'disabled with no database env at all');
  process.env.TURSO_DATABASE_URL = 'libsql://example.turso.io';
  ok(store.enabled() === false, 'remote Turso URL without token does not enable (falls back)');
  process.env.TURSO_DATABASE_URL = savedUrl;
  ok(store.enabled() === true, 're-enabled with local Turso URL');

  // ---- KV set/get/del ----
  ok(await store.rawGetJSON('test:missing', 'fb') === 'fb', 'missing key returns fallback');
  await store.rawSetJSON('test:kv', { a: 1, b: [1, 2, 3], c: 'x' });
  const got = await store.rawGetJSON('test:kv', null);
  ok(got && got.a === 1 && got.b.length === 3 && got.c === 'x', 'set/get round-trip');
  await store.rawSetJSON('test:kv', { a: 2 });
  ok((await store.rawGetJSON('test:kv', null)).a === 2, 'upsert overwrites');
  await store.rawDel('test:kv');
  ok(await store.rawGetJSON('test:kv', 'gone') === 'gone', 'delete removes');

  // ---- expiry ----
  await store.rawSetJSON('test:ttl', 'alive', 60);
  ok(await store.rawGetJSON('test:ttl', null) === 'alive', 'unexpired value visible');
  await store.rawSetJSON('test:ttl-short', 'brief', 0.05); // 50 ms
  ok(await store.rawGetJSON('test:ttl-short', null) === 'brief', 'short-TTL value visible at once');
  await sleep(90);
  ok(await store.rawGetJSON('test:ttl-short', 'expired') === 'expired', 'expired value invisible');
  const ttlList = await store.listPrefix('test:ttl');
  ok(ttlList.length === 1 && ttlList[0].key === 'test:ttl', 'listPrefix hides expired rows');

  // ---- incr counter incl. expiry reset ----
  ok(await store.incr('test:counter', 60) === 1, 'incr starts at 1');
  ok(await store.incr('test:counter', 60) === 2, 'incr increments');
  ok(await store.incr('test:counter', 60) === 3, 'incr increments again');
  ok(await store.count('test:counter') === 3, 'count reads counter');
  ok(await store.incr('test:counter-short', 0.05) === 1, 'short-window counter starts at 1');
  ok(await store.incr('test:counter-short', 0.05) === 2, 'short-window counter increments in window');
  await sleep(90);
  ok(await store.incr('test:counter-short', 60) === 1, 'counter resets to 1 after window passes');
  ok(await store.count('test:never') === 0, 'count of missing key is 0');

  // ---- prefix list/delete with LIKE-special chars ----
  await store.rawSetJSON('pre%_\\:one', 1);
  await store.rawSetJSON('pre%_\\:two', 2);
  await store.rawSetJSON('preXYZ:three', 3);   // would match if %/_ were wildcards
  await store.rawSetJSON('other:four', 4);
  const listed = await store.listPrefix('pre%_\\:');
  ok(listed.length === 2, 'listPrefix escapes %, _ and backslash (got ' + listed.length + ')');
  ok(listed.every((r) => r.key.startsWith('pre%_\\:')), 'listed keys all carry the literal prefix');
  await store.deletePrefix('pre%_\\:');
  ok((await store.listPrefix('pre%_\\:')).length === 0, 'deletePrefix removes escaped-prefix keys');
  ok(await store.rawGetJSON('preXYZ:three', null) === 3, 'deletePrefix leaves wildcard-lookalike key');
  ok(await store.rawGetJSON('other:four', null) === 4, 'deletePrefix leaves other keys');

  // ---- settings-sized blob + unicode ----
  const blob = { icons: {}, order: [], note: 'Ünïcödé — 日本語 🏠 éè' };
  for (let i = 0; i < 400; i++) { blob.icons['dev' + i] = 'icon-' + i; blob.order.push('dev' + i); }
  await store.rawSetJSON('test:blob', blob);
  const blobBack = await store.rawGetJSON('test:blob', null);
  ok(blobBack && blobBack.order.length === 400 && blobBack.icons.dev399 === 'icon-399', 'settings-sized blob round-trips');
  ok(blobBack.note === blob.note, 'unicode round-trips');

  // ---- activity: owner vs tenant scoping, home filter, limit, ordering ----
  await store.addActivity({ homeId: 'home1', kind: 'test', text: 'owner home1 first', userName: 'Ray' });
  await sleep(5);
  await store.addActivity({ homeId: 'home1', kind: 'test', text: 'owner home1 second', userName: 'Ray' });
  await sleep(5);
  await store.addActivity({ homeId: null, kind: 'test', text: 'owner global', userName: 'Ray' });
  await sleep(5);
  await store.addActivity({ homeId: 'home2', kind: 'test', text: 'owner home2', userName: 'Ray' });
  await ctx.run({ tenantId: 'h_tenant1' }, async () => {
    await store.addActivity({ homeId: 'home1', kind: 'test', text: 'tenant home1', userName: 'Guest' });
  });

  const ownerHome1 = await store.listActivity({ homeId: 'home1', includeGlobal: false, limit: 50 });
  ok(ownerHome1.length === 2, 'owner home1 sees only own home1 rows (got ' + ownerHome1.length + ')');
  ok(ownerHome1[0].text === 'owner home1 second' && ownerHome1[1].text === 'owner home1 first',
    'activity ordered newest first');
  ok(typeof ownerHome1[0].at === 'number' && ownerHome1[0].at > 0, 'activity at coerced to Number');
  ok(ownerHome1[0].user_name === 'Ray' && ownerHome1[0].home_id === 'home1', 'activity fields mapped');

  const ownerWithGlobal = await store.listActivity({ homeId: 'home1', includeGlobal: true, limit: 50 });
  ok(ownerWithGlobal.length === 3, 'includeGlobal adds household-global rows (got ' + ownerWithGlobal.length + ')');
  ok(ownerWithGlobal.some((r) => r.text === 'owner global'), 'global row present with includeGlobal');

  const limited = await store.listActivity({ homeId: 'home1', includeGlobal: true, limit: 1 });
  ok(limited.length === 1, 'limit respected');

  const before = await store.listActivity({ homeId: 'home1', includeGlobal: true, limit: 50, before: ownerHome1[0].at });
  ok(before.every((r) => r.at < ownerHome1[0].at), 'before cursor excludes newer rows');

  const tenantRows = await ctx.run({ tenantId: 'h_tenant1' }, () =>
    store.listActivity({ homeId: 'home1', includeGlobal: true, limit: 50 }));
  ok(tenantRows.length === 1 && tenantRows[0].text === 'tenant home1',
    'tenant sees only own rows, not owner rows (got ' + tenantRows.length + ')');

  await store.deleteActivityTenant('h_tenant1');
  const tenantAfter = await ctx.run({ tenantId: 'h_tenant1' }, () =>
    store.listActivity({ homeId: 'home1', includeGlobal: true, limit: 50 }));
  ok(tenantAfter.length === 0, 'deleteActivityTenant wipes tenant activity');
  const ownerAfter = await store.listActivity({ homeId: 'home1', includeGlobal: true, limit: 50 });
  ok(ownerAfter.length === 3, 'deleteActivityTenant leaves owner activity');

  // ---- friendly errors: raw JSON never surfaces ----
  const jsonErr = store._dbErrorMessage('{"error":"blocked: quota exceeded","code":402}');
  ok(!jsonErr.includes('{') && !jsonErr.includes('402'), 'JSON driver error mapped to plain sentence');
  const longErr = store._dbErrorMessage('x'.repeat(300));
  ok(longErr.length < 100, 'over-long driver error mapped to plain sentence');

  console.log('\nAll ' + passed + ' turso checks passed.');
})().catch((e) => { console.error('\nFAILED:', e && e.message); process.exit(1); });
