// Generic Other Services link route (2.96.00), mirroring eWeLink/Tapo.
// GET  /api/service                 -> { services: [{id,name,linked,label}] }
// GET  /api/service?s=<id>          -> { linked, label, fields, note, name }
// POST /api/service { s, action:'link', creds:{...} } -> test live, store encrypted (admin)
// POST /api/service { s, action:'unlink' }            -> wipe stored credentials (admin)
// POST /api/service { s, action:'devices' }           -> { devices:[...] }
const { handler } = require('../_lib/http');
const { TuyaError } = require('../_lib/tuya');
const services = require('../_lib/services');
const store = require('../_lib/store');
const ctx = require('../_lib/context');
const tenants = require('../_lib/tenants');

function needAdmin(req) {
  if (!req.user || req.user.role !== 'admin') throw new TuyaError('Only admins can do this.', 'forbidden', 403);
}
async function deviceAssignments(svc) {
  let s;
  try { s = await store.getJSON('settings', { icons: {} }); } catch (e) { s = { icons: {} }; }
  const byId = {};
  for (const [homeId, ids] of Object.entries((s && s[services.homesKey(svc)]) || {})) {
    for (const id of Array.isArray(ids) ? ids : []) byId[id] = homeId;
  }
  return byId;
}

module.exports = handler(['GET', 'POST'], async (req, body) => {
  if (req.user && req.user.guest) {
    throw new TuyaError('Guests can\'t manage Other Services in a shared home.', 'forbidden', 403);
  }
  const id = String((req.query && req.query.s) || (body && body.s) || '');
  if (req.method === 'GET' && !id) {
    const out = [];
    for (const svc of services.SERVICES) {
      const label = await services.labelFor(svc);
      out.push({ id: svc.id, name: svc.name, linked: !!label, label: label || svc.staticLabel || null });
    }
    return { services: out, tenant: !ctx.isOwnerTenant() };
  }
  const svc = services.byId(id);
  if (!svc) throw new TuyaError('Unknown service.', 'not_found', 404);
  if (req.method === 'GET') {
    const label = await services.labelFor(svc);
    return Object.assign(services.publicMeta(svc), {
      linked: !!label, label, tenant: !ctx.isOwnerTenant()
    });
  }
  const action = body && body.action;
  if (action === 'devices') {
    const devices = await services.listDevices(svc);
    const assigned = await deviceAssignments(svc);
    return {
      devices: devices.map((d) => ({
        id: d.id, name: d.name, online: !!d.online, product: d.product || '',
        kind: d.kind || '', supported: d.supported !== false,
        homeId: assigned[d.id] || null
      }))
    };
  }
  needAdmin(req);
  if (action === 'link') {
    await tenants.rateLimit(req, svc.id + '-link', 10, 3600);
    const raw = (body && body.creds) || {};
    const creds = {};
    for (const f of svc.fields) {
      let v = typeof raw[f.key] === 'string' ? raw[f.key].trim() : '';
      if (f.type === 'email' && v) v = tenants.normalizeEmail(v);
      if (f.required && !v) throw new TuyaError('Enter your ' + f.label + '.', 'bad_request', 400);
      if (v.length > 512) throw new TuyaError('That ' + f.label + ' is too long.', 'bad_request', 400);
      if (v) creds[f.key] = v;
    }
    // Test against the real service before saving anything. A client may
    // rotate credentials during the test (OAuth); keep the newest copy.
    let latest = creds;
    await svc.listDevices(creds, async (next) => { latest = next; });
    await services.saveCreds(svc, latest, { required: true });
    const { forget } = require('../_lib/cache');
    forget(svc.id + ':devices');
    return { ok: true, linked: true, label: svc.labelOf(latest) };
  }
  if (action === 'unlink') {
    await services.clearCreds(svc);
    return { ok: true };
  }
  throw new TuyaError('Unknown action.', 'bad_request', 400);
});
