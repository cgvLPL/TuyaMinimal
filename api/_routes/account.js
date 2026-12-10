// Household account (2.94.00 public sign-up).
// Public:  POST { op:'config' }                       → what sign-up offers here
//          POST { op:'signup', email, name, password, turnstileToken }
//          POST { op:'verify', token }                → email verification link
//          POST { op:'reset-request', email }        → password reset email
//          POST { op:'reset', token, password }
// Signed in (also before Tuya setup is finished):
//          GET                                        → account status
//          POST { op:'setup', clientId, secret, uid, region, irHub }
//               tests the credentials live, then saves the secret encrypted
//          POST { op:'password', current, password }  (household owner)
//          POST { op:'resend-verify' }
//          POST { op:'delete', password }             (household owner)
// Server owner only (owner household, not People/guests/tenants):
//          POST { op:'admin-households' }             → household list + pause state
//          POST { op:'admin-disable', id, disabled }  → disable/enable a household
//          POST { op:'admin-signup-pause', paused }   → pause/resume new sign-ups
const crypto = require('crypto');
const { handler } = require('../_lib/http');
const { TuyaError, callWith, configFrom, HOSTS } = require('../_lib/tuya');
const auth = require('../_lib/auth');
const store = require('../_lib/store');
const tenants = require('../_lib/tenants');
const secrets = require('../_lib/secrets');
const ctx = require('../_lib/context');
const invites = require('../_lib/invites');

const bad = (m) => new TuyaError(m, 'bad_request', 400);
const shaHex = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

async function signup(req, body) {
  tenants.requireSignup();
  if (await tenants.signupPaused()) {
    throw new TuyaError('New sign-ups are paused right now. Try again later.', 'signup_paused', 403);
  }
  await tenants.rateLimit(req, 'signup', 5, 3600);
  await tenants.verifyTurnstile(req, body.turnstileToken);
  const email = tenants.normalizeEmail(body.email);
  tenants.checkAccountPassword(body.password);
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 40) : '';
  const tenant = await tenants.createTenant({
    email, name, passwordHash: auth.hashPassword(body.password)
  });
  let verifyEmailSent = false;
  if (tenants.emailConfigured()) {
    try { await tenants.issueToken('verify', tenant, req); verifyEmailSent = true; }
    catch (e) { /* account exists; resend-verify can retry */ }
  }
  const user = auth.tenantOwnerUser(tenant);
  const token = await auth.createSession(user, tenant.id);
  return { token, user, account: tenants.publicAccount(tenant), verifyEmailSent, sync: true };
}

const publicHandler = handler(['POST'], async (req, body) => {
  switch (body.op) {
    case 'config':
      return {
        signup: tenants.signupConfigured(),
        signupPaused: await tenants.signupPaused(),
        emailVerification: tenants.emailConfigured(),
        turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null
      };
    case 'signup': return signup(req, body);
    case 'verify': {
      const tenant = await tenants.redeemToken('verify', body.token);
      if (!tenant) throw bad('That verification link is no longer valid. Sign in and resend it from Account.');
      tenant.emailVerified = true;
      await tenants.saveTenant(tenant);
      return { ok: true, verified: true };
    }
    case 'reset-request': {
      await tenants.rateLimit(req, 'reset', 5, 3600);
      if (!tenants.emailConfigured()) {
        throw new TuyaError('Password reset by email is not set up on this server yet.', 'not_configured', 503);
      }
      const email = tenants.normalizeEmail(body.email);
      const tenant = await tenants.tenantByEmail(email);
      // Same answer either way: don't reveal which emails have accounts.
      if (tenant && !tenant.disabled) await tenants.issueToken('reset', tenant, req).catch(() => null);
      return { ok: true };
    }
    case 'reset': {
      tenants.checkAccountPassword(body.password);
      const tenant = await tenants.redeemToken('reset', body.token);
      if (!tenant) throw bad('That reset link is no longer valid. Ask for a new one.');
      tenant.hash = auth.hashPassword(body.password);
      tenant.emailVerified = true;
      await tenants.saveTenant(tenant);
      // Sign out every device of this household.
      const sessions = await store.listPrefix('sess:').catch(() => []);
      for (const s of sessions) {
        if (s.value && s.value.tenantId === tenant.id) await store.rawDel(s.key).catch(() => null);
      }
      return { ok: true };
    }
    default: throw bad('Unknown operation.');
  }
}, { public: true });

// Operator admin: only the server owner's own session (owner household +
// owner role). Tenant owners, guests and People (member or admin) get 403 —
// ctx.tenantId() is 'owner' for guests in the owner home too, so the guest
// flag and owner flag both matter.
function requireOperator(req) {
  if (ctx.tenantId() !== 'owner' || !req.user || !req.user.owner
      || req.user.role !== 'admin' || req.user.guest) {
    throw new TuyaError('Only the server owner can do this.', 'forbidden', 403);
  }
}

function requireTenantOwner(req) {
  if (!req.user || !req.user.owner || ctx.tenantId() === 'owner') {
    throw new TuyaError('Only the household owner can do this.', 'forbidden', 403);
  }
  return ctx.current().tenant;
}

async function setup(req, body) {
  const tenant = requireTenantOwner(req);
  await tenants.rateLimit(req, 'config-test', 10, 3600);
  const clientId = String(body.clientId || '').trim();
  const secret = String(body.secret || '').trim();
  const uid = String(body.uid || '').trim();
  const region = String(body.region || '').trim().toLowerCase();
  const irHub = String(body.irHub || '').trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(clientId)) throw bad('That Access ID / Client ID doesn\'t look right.');
  if (secret.length !== 32) throw bad('That Access Secret is ' + secret.length + ' characters — Tuya Access Secrets are 32. Clear the field completely, then paste once.');
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(uid)) throw bad('That UID doesn\'t look right.');
  if (!HOSTS[region]) throw bad('Pick your Tuya data center region.');
  if (irHub && !/^[A-Za-z0-9_,-]{4,200}$/.test(irHub)) throw bad('That IR hub device ID doesn\'t look right.');
  // Prove the credentials work before saving anything: token + homes list.
  const cfg = configFrom({ clientId, secret, uid, region, irHub });
  let homes;
  try {
    homes = await callWith(cfg, 'GET', `/v1.0/users/${encodeURIComponent(uid)}/homes`);
  } catch (e) {
    throw new TuyaError('Tuya didn\'t accept those credentials: ' + (e.message || 'check the Access ID, Secret, UID and region.')
      + ' Nothing was saved.', e.code || 'tuya_rejected', 400);
  }
  await tenants.mutateTenant(tenant, (t) => {
    t.tuya = { clientId, uid, region, irHub, secretBox: secrets.encrypt(secret) };
  });
  return {
    ok: true,
    homes: Array.isArray(homes) ? homes.map((h) => ({ id: String(h.home_id), name: h.name })) : [],
    account: tenants.publicAccount(tenant)
  };
}

const authHandler = handler(['GET', 'POST'], async (req, body) => {
  if (req.user && req.user.guest) throw new TuyaError('Guests can\'t change the host household\'s account.', 'forbidden', 403);
  if (req.method === 'GET') {
    if (ctx.tenantId() === 'owner') {
      return { account: null, ownerHousehold: true, signup: tenants.signupConfigured(),
        signupPaused: await tenants.signupPaused() };
    }
    const tenant = ctx.current().tenant;
    return {
      account: tenants.publicAccount(tenant),
      invites: tenant ? await invites.pendingFor(tenant.email).catch(() => []) : []
    };
  }
  switch (body.op) {
    case 'admin-households': {
      requireOperator(req);
      return { households: await tenants.listHouseholds(), signupPaused: await tenants.signupPaused() };
    }
    case 'admin-disable': {
      requireOperator(req);
      if (typeof body.disabled !== 'boolean') throw bad('Say whether to disable or enable the household.');
      const household = await tenants.setTenantDisabled(body.id, body.disabled);
      return { ok: true, household, households: await tenants.listHouseholds() };
    }
    case 'admin-signup-pause': {
      requireOperator(req);
      if (typeof body.paused !== 'boolean') throw bad('Say whether sign-ups are paused.');
      return { ok: true, signupPaused: await tenants.setSignupPaused(body.paused) };
    }
    case 'setup': return setup(req, body);
    case 'invite-accept': {
      const tenant = requireTenantOwner(req);
      const inv = await invites.acceptInvite(tenant, String(body.id || ''));
      return { ok: true, account: tenants.publicAccount(tenant), invites: await invites.pendingFor(tenant.email), homeName: inv.homeName };
    }
    case 'invite-decline': {
      const tenant = requireTenantOwner(req);
      await invites.declineInvite(tenant, String(body.id || ''));
      return { ok: true, account: tenants.publicAccount(tenant), invites: await invites.pendingFor(tenant.email) };
    }
    case 'invite-leave': {
      const tenant = requireTenantOwner(req);
      await invites.leaveGrant(tenant, String(body.id || ''));
      return { ok: true, account: tenants.publicAccount(tenant), invites: await invites.pendingFor(tenant.email) };
    }
    case 'password': {
      const tenant = requireTenantOwner(req);
      if (!auth.verifyPassword(String(body.current || ''), tenant.hash)) throw bad('Your current password isn\'t right.');
      tenants.checkAccountPassword(body.password);
      const newHash = auth.hashPassword(body.password);
      await tenants.mutateTenant(tenant, (t) => { t.hash = newHash; });
      // Keep this device signed in; sign out the household's other sessions.
      const mine = 'sess:' + shaHex(req.headers['x-app-key'] || '');
      const sessions = await store.listPrefix('sess:').catch(() => []);
      for (const s of sessions) {
        if (s.value && s.value.tenantId === tenant.id && s.key !== mine) {
          await store.rawDel(s.key).catch(() => null);
        }
      }
      return { ok: true };
    }
    case 'resend-verify': {
      const tenant = requireTenantOwner(req);
      if (tenant.emailVerified) return { ok: true, alreadyVerified: true };
      await tenants.rateLimit(req, 'verify', 5, 3600);
      await tenants.issueToken('verify', tenant, req);
      return { ok: true };
    }
    case 'delete': {
      const tenant = requireTenantOwner(req);
      if (!auth.verifyPassword(String(body.password || ''), tenant.hash)) throw bad('Enter your account password to delete the household.');
      await tenants.deleteTenant(tenant);
      return { ok: true, deleted: true };
    }
    default: throw bad('Unknown operation.');
  }
}, { allowUnconfigured: true });

const PUBLIC_OPS = ['config', 'signup', 'verify', 'reset-request', 'reset'];
module.exports = async (req, res) => {
  const body = typeof req.body === 'string'
    ? (() => { try { return JSON.parse(req.body); } catch (e) { return {}; } })()
    : (req.body || {});
  if (req.method === 'POST' && PUBLIC_OPS.includes(body.op)) return publicHandler(req, res);
  return authHandler(req, res);
};
