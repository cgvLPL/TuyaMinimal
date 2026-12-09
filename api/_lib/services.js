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
  'wiz', 'meross', 'yeelight', 'aqara', 'sensibo', 'tado', 'roborock'
];
const SERVICES = MODULES.map((id) => require('./svc-' + id));
const byId = (id) => SERVICES.find((s) => s.id === id) || null;
const byPrefix = (deviceId) => SERVICES.find((s) => String(deviceId).startsWith(s.prefix)) || null;
const homesKey = (svc) => svc.id + 'Homes';
const HOMES_KEYS = SERVICES.map(homesKey);
const PREFIXES = SERVICES.map((s) => s.prefix);

// Owner household credentials: env vars win (documented in README/.env.example);
// otherwise an encrypted record saved from the link form (needs the database
// + TENANT_SECRET_KEY, both already required for public households).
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
async function ownerRecord(svc) {
  if (!store.enabled()) return null;
  try { return await store.getJSON('svc:' + svc.id, null); } catch (e) { return null; }
}
async function credsFor(svc) {
  if (!ctx.isOwnerTenant()) return tenants.serviceConfigOf(ctx.current().tenant, svc.id);
  const env = envCreds(svc);
  if (env) return env;
  const rec = await ownerRecord(svc);
  if (!rec || !rec.box) return null;
  try { return JSON.parse(secrets.decrypt(rec.box)); } catch (e) { return null; }
}
async function labelFor(svc) {
  if (!ctx.isOwnerTenant()) {
    const pub = tenants.publicService(ctx.current().tenant, svc.id);
    return pub ? pub.label : null;
  }
  const env = envCreds(svc);
  if (env) return svc.labelOf(env);
  const rec = await ownerRecord(svc);
  return rec ? (rec.label || 'Linked') : null;
}
async function isLinked(svc) { return !!(await credsFor(svc)); }

// Persist (possibly rotated) credentials — OAuth refresh tokens change under
// us (Hue/tado); clients call saveCreds(newCreds) when that happens.
async function saveCreds(svc, creds) {
  const label = svc.labelOf(creds);
  if (!ctx.isOwnerTenant()) {
    const tenant = ctx.current().tenant;
    if (tenant) await tenants.setService(tenant, svc.id, label, creds);
    return;
  }
  if (envCreds(svc)) return; // env is the owner's source of truth
  if (!store.enabled() || !secrets.configured()) {
    const names = svc.fields.map((f) => svc.env && svc.env[f.key]).filter(Boolean).join(' + ');
    throw new TuyaError(
      'Saving ' + svc.name + ' credentials needs the database and TENANT_SECRET_KEY (see README), ' +
      'or set ' + names + ' in the server environment.', 'not_configured', 503);
  }
  await store.setJSON('svc:' + svc.id, { label, box: secrets.encrypt(JSON.stringify(creds)) });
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
async function listDevices(svc, opts) {
  const creds = await credsFor(svc);
  if (!creds) return [];
  const load = () => svc.listDevices(creds, (next) => saveCreds(svc, next));
  if (opts && opts.fresh) { forget(svc.id + ':devices'); return load(); }
  return cached(svc.id + ':devices', 30000, load);
}
async function command(svc, rawId, commands) {
  const creds = await credsFor(svc);
  if (!creds) throw new TuyaError(svc.name + ' is not linked. Link it in Me > Other Services.', 'not_linked', 401);
  const ok = await svc.command(creds, rawId, commands, (next) => saveCreds(svc, next));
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
  listDevices, command, runActions, assignedIds, publicMeta
};
