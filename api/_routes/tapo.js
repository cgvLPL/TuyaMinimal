// Tapo account link (2.95.00), mirroring eWeLink.
// GET  /api/tapo                       → { linked, appConfigured, email, tenant }
// POST /api/tapo { action: 'link', email, password } → test live, store encrypted (admin)
// POST /api/tapo { action: 'unlink' } → wipe stored login + session (admin)
// POST /api/tapo { action: 'devices' } → { devices: [{ id, name, online, homeId, supported, kind }] }
const { handler } = require('../_lib/http');
const { TuyaError } = require('../_lib/tuya');
const tp = require('../_lib/tapo');
const store = require('../_lib/store');
const ctx = require('../_lib/context');
const tenants = require('../_lib/tenants');
const { forget } = require('../_lib/cache');

function needAdmin(req) {
  if (!req.user || req.user.role !== 'admin') throw new TuyaError('Only admins can do this.', 'forbidden', 403);
}
async function deviceAssignments() {
  let s;
  try { s = await store.getJSON('settings', { icons: {} }); } catch (e) { s = { icons: {} }; }
  const byId = {};
  for (const [homeId, ids] of Object.entries((s && s.tapoHomes) || {})) {
    for (const id of Array.isArray(ids) ? ids : []) byId[id] = homeId;
  }
  return byId;
}

module.exports = handler(['GET', 'POST'], async (req, body) => {
  if (req.user && req.user.guest) throw new TuyaError('Guests can\'t manage Tapo in a shared home.', 'forbidden', 403);
  if (req.method === 'GET') {
    const tenant = ctx.current().tenant;
    if (!ctx.isOwnerTenant()) {
      const pub = tenants.publicTapo(tenant);
      return { linked: !!pub, appConfigured: true, email: pub ? pub.email : null, tenant: true };
    }
    await tp.ensureOwnerCreds();
    const cfg = tp.config();
    return { linked: await tp.isLinked(), appConfigured: tp.isConfigured(), email: cfg ? cfg.email : null, tenant: false };
  }
  const action = body && body.action;
  if (action === 'devices') {
    const devices = await tp.getAllDevices();
    const assigned = await deviceAssignments();
    return {
      devices: devices.map((d) => ({
        id: d.id, name: d.name, online: d.online, product: d.product,
        kind: d.kind, supported: d.supported, homeId: assigned[d.id] || null
      }))
    };
  }
  needAdmin(req);
  if (action === 'link') {
    await tenants.rateLimit(req, 'tapo-link', 10, 3600);
    const email = tenants.normalizeEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!password || password.length > 128) throw new TuyaError('Enter your Tapo password.', 'bad_request', 400);
    // Test login + device list live before saving anything.
    try {
      await tp.loginWithPassword({ email, password });
      forget('tapo:devices');
      await tp.getAllDevices();
    } catch (e) {
      await tp.clearSession();
      forget('tapo:devices');
      throw e;
    }
    const tenant = ctx.current().tenant;
    if (!ctx.isOwnerTenant() && tenant) await tenants.setTapo(tenant, email, password);
    // Owner household: save the login encrypted too (2.96.04) so an expired
    // TP-Link session re-signs-in by itself instead of needing a relink.
    else await tp.saveOwnerCreds(email, password);
    return { ok: true, linked: true, email };
  }
  if (action === 'unlink') {
    const tenant = ctx.current().tenant;
    if (!ctx.isOwnerTenant() && tenant) await tenants.clearTapo(tenant);
    else await tp.clearOwnerCreds();
    await tp.clearSession();
    forget('tapo:devices');
    return { ok: true };
  }
  throw new TuyaError('Unknown action.', 'bad_request', 400);
});
