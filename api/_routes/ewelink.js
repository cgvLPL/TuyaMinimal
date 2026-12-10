// eWeLink account link (2.93.00).
// GET  /api/ewelink            → { linked, appConfigured }
// POST /api/ewelink { action: 'auth-url' }                   → { url } (admin)
// POST /api/ewelink { action: 'exchange', code, region }     → { ok, linked } (admin)
// POST /api/ewelink { action: 'unlink' }                     → { ok } (admin)
// POST /api/ewelink { action: 'devices' }                    → { devices: [{ id, name, online, room, homeId }] }
const { handler } = require('../_lib/http');
const { TuyaError } = require('../_lib/tuya');
const ew = require('../_lib/ewelink');
const store = require('../_lib/store');
const ctx = require('../_lib/context');
const tenants = require('../_lib/tenants');

const REGIONS = ['as', 'us', 'eu', 'cn'];

function needAdmin(req) {
  if (!req.user || req.user.role !== 'admin') throw new TuyaError('Only admins can do this.', 'forbidden', 403);
}

// ew-<deviceid> → the Tuya home it's assigned to (or nothing).
async function deviceAssignments() {
  let s;
  try { s = await store.getJSON('settings', { icons: {} }); } catch (e) { s = { icons: {} }; }
  const homes = (s && s.ewelinkHomes) || {};
  const byId = {};
  for (const [homeId, ids] of Object.entries(homes)) {
    for (const id of Array.isArray(ids) ? ids : []) byId[id] = homeId;
  }
  return byId;
}

module.exports = handler(['GET', 'POST'], async (req, body) => {
  // Guests use the host's assigned eWeLink devices via state/command, but
  // never see or change the host's eWeLink link or full device list.
  if (req.user && req.user.guest) throw new TuyaError('Guests can\'t manage eWeLink in a shared home.', 'forbidden', 403);
  if (req.method === 'GET') {
    const tenant = ctx.current().tenant;
    if (!ctx.isOwnerTenant()) {
      // Public households link their own eWeLink account (unofficial route);
      // appConfigured just means the link form is available to them.
      const pub = tenants.publicEwelink(tenant);
      return { linked: !!pub, appConfigured: true, mode: 'unofficial', email: pub ? pub.email : null, tenant: true };
    }
    await ew.ensureOwnerCreds();
    const login = ew.ownerLogin();
    return { linked: await ew.isLinked(), appConfigured: true, mode: ew.mode(),
      email: login ? login.email : null, tenant: false };
  }
  const action = body && body.action;
  if (action === 'devices') {
    const things = await ew.getAllThings();
    const assigned = await deviceAssignments();
    return {
      devices: things.map((t) => {
        const m = ew.mapThing(t);
        return { id: m.id, name: m.name, online: m.online, room: m.room, homeId: assigned[m.id] || null };
      })
    };
  }
  needAdmin(req);
  if (action === 'link') {
    // Test the eWeLink login live, then store it encrypted — per household
    // for public sign-ups, and for the owner household too (2.96.04), so
    // expired tokens re-sign-in by themselves instead of needing a relink.
    const tenant = ctx.current().tenant;
    await tenants.rateLimit(req, 'ewelink-link', 10, 3600);
    const email = tenants.normalizeEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!password || password.length > 128) throw new TuyaError('Enter your eWeLink password.', 'bad_request', 400);
    const cc = /^\+\d{1,4}$/.test(String(body.countryCode || '')) ? String(body.countryCode) : '+86';
    await ew.loginWithPassword({ email, password, countryCode: cc });
    if (!ctx.isOwnerTenant() && tenant) await tenants.setEwelink(tenant, email, password, cc);
    else await ew.saveOwnerCreds(email, password, cc);
    return { ok: true, linked: true, email };
  }
  if (action === 'login') {
    await ew.ensureOwnerCreds();
    if (ew.mode() !== 'unofficial') throw new TuyaError('This server uses the eWeLink sign-in page.', 'bad_request', 400);
    await ew.loginWithPassword();
    return { ok: true, linked: true };
  }
  if (action === 'auth-url') return { url: ew.authUrl() };
  if (action === 'exchange') {
    const code = typeof body.code === 'string' ? body.code : '';
    const region = REGIONS.includes(body.region) ? body.region : 'as';
    if (!code || code.length > 256) throw new TuyaError('Invalid authorization code.', 'bad_request', 400);
    await ew.exchangeCode(code, region);
    return { ok: true, linked: true };
  }
  if (action === 'unlink') {
    const tenant = ctx.current().tenant;
    if (!ctx.isOwnerTenant() && tenant) {
      await tenants.clearEwelink(tenant);
      await ew.clearToken();
      return { ok: true };
    }
    await ew.clearOwnerCreds();
    await ew.revoke();
    return { ok: true };
  }
  throw new TuyaError('Unknown action.', 'bad_request', 400);
});
