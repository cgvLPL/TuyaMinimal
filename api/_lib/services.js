// Generic Other Services framework (2.96.00). eWeLink and Tapo keep their
// own modules/routes; every newer service is a small client module
// (svc-<id>.js) behind this shared pattern:
//   per-household credentials encrypted at rest (tenants.services[id]),
//   owner credentials from env or an encrypted KV record,
//   30 s device-list cache, home assignment via settings.<id>Homes,
//   scene/automation actions riding the ewIssue overlay.
// Client module interface:
//   { id, name, prefix, fields:[{key,label,type,required,hint}], env:{key:ENV},
//     note, labelOf(creds), listDevices(creds, saveCreds),
//     command(creds, rawId, commands, saveCreds) }
// listDevices returns app-shaped devices (id = prefix+rawId, Tuya-style
// status codes); command takes Tuya-style [{code, value}].
const ctx = require('./context');
const store = require('./store');
const secrets = require('./secrets');
const tenants = require('./tenants');
const { cached, forget } = require('./cache');
const { TuyaError } = require('./tuya');

const MODULES = [
  'govee', 'switchbot', 'lifx', 'shelly', 'smartthings', 'hue',
  'wiz', 'cozylife', 'meross', 'yeelight', 'aqara', 'sensibo', 'tado', 'roborock'
];
const SERVICES = MODULES.map((id) => require('./svc-' + id));
const byId = (id) => SERVICES.find((s) => s.id === id) || null;
const byPrefix = (deviceId) => SERVICES.find((s) => String(deviceId).startsWith(s.prefix)) || null;
const homesKey = (svc) => svc.id + 'Homes';
const HOMES_KEYS = SERVICES.map(homesKey);
const PREFIXES = SERVICES.map((s) => s.prefix);

// Owner household credentials: an encrypted record saved from the link form
// (or by token rotation) wins; env vars are the fallback seed. Saved-first
// matters for OAuth services (Hue/tado/SmartThings): their refresh tokens
// rotate and the env copy goes stale, so rotation must persist somewhere —
// and a form link must not silently revert to different env credentials on
// the next login. Unlink deletes the record and env applies again.
function envCreds(svc) {
  const creds = {};
  let any = false;
  for (const f of svc.fields) {
    const envName = svc.env && svc.env[f.key];
    const v = envName ? process.env[envName] : '';
    if (v) { creds[f.key] = v; any = true; }
    else if (f.required) return null;
  }
  return any ? creds : null;
}
async function ownerRecord(svc, opts) {
  if (!store.enabled()) return null;
  // svc:<id> is cached 5 minutes in the warm instance (2.96.11, store.js);
  // {fresh:true} bypasses it when a rotation may have landed elsewhere.
  try { return await store.getJSON('svc:' + svc.id, null, opts); } catch (e) { return null; }
}
async function credsFor(svc, opts) {
  if (!ctx.isOwnerTenant()) return tenants.serviceConfigOf(ctx.current().tenant, svc.id);
  const rec = await ownerRecord(svc, opts);
  if (rec && rec.box) {
    try { return JSON.parse(secrets.decrypt(rec.box)); } catch (e) { /* fall through to env */ }
  }
  return envCreds(svc);
}
async function labelFor(svc) {
  if (!ctx.isOwnerTenant()) {
    const pub = tenants.publicService(ctx.current().tenant, svc.id);
    return pub ? pub.label : null;
  }
  const rec = await ownerRecord(svc);
  if (rec && rec.box) return rec.label || 'Linked';
  const env = envCreds(svc);
  return env ? svc.labelOf(env) : null;
}
async function isLinked(svc) { return !!(await credsFor(svc)); }

// Persist (possibly rotated) credentials — OAuth refresh tokens change under
// us (Hue/tado/SmartThings); clients call saveCreds(newCreds) when that
// happens. Rotation saves are best-effort (a storage hiccup must not break
// the device list that just succeeded); the link form passes
// { required: true } so a link that cannot be stored fails loudly instead
// of looking linked until the next login.
async function saveCreds(svc, creds, opts) {
  const label = svc.labelOf(creds);
  // A (re)link must not keep serving the cached "unlinked" device list.
  if (opts && opts.required) forget(svc.id + ':devices');
  try {
    if (!ctx.isOwnerTenant()) {
      const tenant = ctx.current().tenant;
      if (tenant) await tenants.setService(tenant, svc.id, label, creds);
      return;
    }
    if (!store.enabled() || !secrets.configured()) {
      const names = svc.fields.map((f) => svc.env && svc.env[f.key]).filter(Boolean).join(' + ');
      throw new TuyaError(
        'Saving ' + svc.name + ' credentials needs the database and TENANT_SECRET_KEY (see README), ' +
        'or set ' + names + ' in the server environment.', 'not_configured', 503);
    }
    await store.setJSON('svc:' + svc.id, { label, box: secrets.encrypt(JSON.stringify(creds)) });
  } catch (e) {
    if (opts && opts.required) throw e;
  }
}
// Run fn(creds); if it fails and the stored credentials changed underneath
// us (another instance rotated a single-use refresh token first), retry
// once with the fresh copy instead of surfacing a spurious auth error.
async function withFreshCreds(svc, fn) {
  const creds = await credsFor(svc);
  if (!creds) return null;
  try { return await fn(creds); } catch (e) {
    const next = await credsFor(svc, { fresh: true }).catch(() => null);
    if (next && JSON.stringify(next) !== JSON.stringify(creds)) return fn(next);
    throw e;
  }
}
async function clearCreds(svc) {
  forget(svc.id + ':devices');
  if (!ctx.isOwnerTenant()) {
    const tenant = ctx.current().tenant;
    if (tenant) await tenants.clearService(tenant, svc.id);
    return;
  }
  if (store.enabled()) { try { await store.del('svc:' + svc.id); } catch (e) {} }
}

// Devices with live status, shared ~30 s per household between state/status/
// routes (same cadence as Tapo). Unlinked -> [] without touching the network.
// The credentials check lives INSIDE the cached loader (2.96.11): it used to
// run before the cache check, so every status poll paid a database read even
// when the device list itself was cached.
async function listDevices(svc, opts) {
  const load = async () => {
    if (!(await credsFor(svc))) return [];
    return withFreshCreds(svc,
      (creds) => svc.listDevices(creds, (next) => saveCreds(svc, next)));
  };
  if (opts && opts.fresh) { forget(svc.id + ':devices'); return load(); }
  return cached(svc.id + ':devices', 30000, load);
}
async function command(svc, rawId, commands) {
  const ok = await withFreshCreds(svc,
    (creds) => svc.command(creds, rawId, commands, (next) => saveCreds(svc, next)));
  if (ok === null) throw new TuyaError(svc.name + ' is not linked. Link it in Me > Other Services.', 'not_linked', 401);
  forget(svc.id + ':devices');
  return ok;
}
// Scene/automation actions [{deviceId, props}] across all generic services.
// Never throws; returns {ok, failed} like eWeLink/Tapo runActions.
async function runActions(actions) {
  const ok = [], failed = [];
  for (const a of actions || []) {
    const id = a && a.deviceId;
    const svc = byPrefix(id);
    if (!svc) { failed.push(id); continue; }
    try {
      const commands = Object.entries((a && a.props) || {}).map(([code, value]) => ({ code, value }));
      if (!commands.length) throw new Error('empty action');
      await command(svc, String(id).slice(svc.prefix.length), commands);
      ok.push(id);
    } catch (e) { failed.push(id); }
  }
  return { ok, failed };
}
// Every external device id assigned to a home (eWeLink + Tapo + generic).
function assignedIds(settings, homeId) {
  const out = new Set();
  if (!settings) return out;
  for (const k of ['ewelinkHomes', 'tapoHomes', ...HOMES_KEYS]) {
    for (const id of ((settings[k] || {})[homeId] || [])) out.add(String(id));
  }
  return out;
}
// App-layer switch names (eWeLink/Tapo/Other Services renames, settings.<x>Names)
// for devices assigned to the given homes only — guests get the names of their
// granted homes' devices with the state payload, never the host's other homes.
const NAME_SOURCES = [['ewelinkNames','ewelinkHomes'], ['tapoNames','tapoHomes'],
  ...SERVICES.map((s) => [s.id + 'Names', homesKey(s)])];
function namesForHomes(settings, homeIds) {
  const out = {};
  if (!settings) return out;
  for (const [namesKey, homes] of NAME_SOURCES) {
    const ids = new Set();
    for (const h of homeIds || []) for (const id of ((settings[homes] || {})[h] || [])) ids.add(String(id));
    out[namesKey] = {};
    for (const [id, names] of Object.entries(settings[namesKey] || {})) if (ids.has(id)) out[namesKey][id] = names;
  }
  return out;
}
function publicMeta(svc) {
  return {
    id: svc.id, name: svc.name, prefix: svc.prefix, note: svc.note || '',
    staticLabel: svc.staticLabel || null,
    fields: svc.fields.map((f) => ({
      key: f.key, label: f.label, type: f.type || 'text',
      required: !!f.required, hint: f.hint || f.help || ''
    }))
  };
}

module.exports = {
  SERVICES, byId, byPrefix, homesKey, HOMES_KEYS, PREFIXES,
  credsFor, labelFor, isLinked, saveCreds, clearCreds,
  listDevices, command, runActions, assignedIds, namesForHomes, publicMeta
};
