// Public households (2.94.00): each sign-up is a tenant with its own Tuya
// Cloud project credentials. Records live in the shared KV under global keys:
//   tenant:<id>            the account record (secret encrypted, see secrets.js)
//   tenantemail:<sha256>   email -> tenant id (duplicate sign-up check)
//   tenants:index          [tenantId, …] for the automation runner
//   tenants:signup-paused  true while the owner has paused new sign-ups
// Everything a household owns (settings, users, activity, caches, automation
// state) lives under t:<id>: keys via store.js/context.js.
const crypto = require('crypto');
const store = require('./store');
const secrets = require('./secrets');
const { TuyaError, configFrom } = require('./tuya');

const bad = (m) => new TuyaError(m, 'bad_request', 400);
const shaHex = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const emailKey = (email) => 'tenantemail:' + shaHex(email);
const tenantKey = (id) => 'tenant:' + id;

function normalizeEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw bad('Enter a valid email address.');
  return email;
}
function checkAccountPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10 || pw.length > 128) {
    throw bad('Passwords need at least 10 characters.');
  }
}
// Public sign-up needs the database (accounts live there) and the master key
// (their Tuya secret is stored encrypted). Owner mode needs neither.
function signupConfigured() { return store.enabled() && secrets.configured(); }
function requireSignup() {
  if (!store.enabled()) throw new TuyaError('Public sign-up is not set up on this server yet (database).', 'not_configured', 503);
  if (!secrets.configured()) throw new TuyaError('Public sign-up is not set up on this server yet (TENANT_SECRET_KEY).', 'not_configured', 503);
}

// Tenant records are cached in the warm instance for 5 minutes (2.96.11,
// store.js) — auth and the automation runner read them constantly. Mutation
// paths pass {fresh:true} so they never save over a newer record.
async function getTenant(id, opts) {
  if (!id || id === 'owner') return null;
  return store.rawGetJSON(tenantKey(id), null, opts);
}
async function tenantByEmail(email) {
  const id = await store.rawGetJSON(emailKey(email), null);
  return id ? getTenant(id) : null;
}
async function saveTenant(t) { await store.rawSetJSON(tenantKey(t.id), t); }
async function listTenantIds(opts) {
  const ids = await store.rawGetJSON('tenants:index', [], opts);
  return Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : [];
}

// Sign-up pause (owner admin): existing households are unaffected; only the
// public signup op checks this. Key sits under tenants: so store.js GLOBAL
// already keeps it unprefixed in every tenant context.
async function signupPaused() {
  if (!store.enabled()) return false;
  return !!(await store.rawGetJSON('tenants:signup-paused', false));
}
async function setSignupPaused(paused) {
  await store.rawSetJSON('tenants:signup-paused', !!paused);
  return !!paused;
}

// Owner-admin view of a household: identity + status only, never secrets,
// hashes or Tuya/eWeLink credentials.
function adminHousehold(tenant) {
  return {
    id: tenant.id, email: tenant.email, name: tenant.name || '',
    created: tenant.created, disabled: !!tenant.disabled,
    configured: !!tenant.tuya, ewelinkLinked: !!(tenant.ewelink && tenant.ewelink.email),
    tapoLinked: !!(tenant.tapo && tenant.tapo.email), servicesLinked: Object.keys(tenant.services || {})
  };
}
async function listHouseholds() {
  const out = [];
  for (const id of await listTenantIds()) {
    const t = await getTenant(id);
    if (t) out.push(adminHousehold(t));
  }
  return out.sort((a, b) => (a.created || 0) - (b.created || 0));
}
// Disable = sign-in and existing sessions stop at once (auth.resolve checks
// disabled on every request; sessions are also deleted so re-enabling does
// not resurrect old tokens). Data is kept; enable reverses it.
async function setTenantDisabled(id, disabled) {
  const tenant = await getTenant(String(id || ''), { fresh: true });
  if (!tenant) throw new TuyaError('No such household.', 'not_found', 404);
  tenant.disabled = !!disabled;
  await saveTenant(tenant);
  if (tenant.disabled) {
    const sessions = await store.listPrefix('sess:').catch(() => []);
    for (const sess of sessions) {
      if (sess.value && sess.value.tenantId === tenant.id) await store.rawDel(sess.key).catch(() => null);
    }
  }
  return adminHousehold(tenant);
}

async function createTenant({ email, name, passwordHash }) {
  requireSignup();
  const existing = await store.rawGetJSON(emailKey(email), null);
  if (existing) throw new TuyaError('That email already has an account. Sign in instead.', 'email_taken', 409);
  const id = 'h_' + crypto.randomBytes(9).toString('hex');
  const tenant = {
    id, email, name: name || '', hash: passwordHash,
    created: Date.now(), disabled: false, emailVerified: !emailConfigured(),
    tuya: null // { clientId, uid, region, irHub, secretBox } once setup is done
  };
  // Claim the email first; a crash between writes leaves a dangling claim the
  // owner can clear, which is safer than two households sharing one email.
  await store.rawSetJSON(emailKey(email), id);
  await saveTenant(tenant);
  const ids = await listTenantIds({ fresh: true });
  if (!ids.includes(id)) { ids.push(id); await store.rawSetJSON('tenants:index', ids); }
  return tenant;
}

// Decrypted Tuya config for the request context, or null before setup.
function tuyaConfigOf(tenant) {
  if (!tenant || !tenant.tuya) return null;
  const t = tenant.tuya;
  return configFrom({
    clientId: t.clientId, secret: secrets.decrypt(t.secretBox),
    uid: t.uid, region: t.region, irHub: t.irHub || ''
  });
}
// What the browser may see about the saved config: never the secret.
function publicTuya(tenant) {
  if (!tenant || !tenant.tuya) return null;
  const t = tenant.tuya;
  return { clientId: t.clientId, uid: t.uid, region: t.region, irHub: t.irHub || '', secretSet: true };
}
// eWeLink account login for a public household (unofficial route, like the
// owner's env-based login): email + country code in the clear, password
// encrypted with the same master key as the Tuya secret, never returned.
function ewelinkConfigOf(tenant) {
  if (!tenant || !tenant.ewelink || !tenant.ewelink.email) return null;
  return { email: tenant.ewelink.email, countryCode: tenant.ewelink.countryCode || '+86',
    password: secrets.decrypt(tenant.ewelink.passwordBox) };
}
function publicEwelink(tenant) {
  if (!tenant || !tenant.ewelink || !tenant.ewelink.email) return null;
  return { email: tenant.ewelink.email, countryCode: tenant.ewelink.countryCode || '+86' };
}
// Mutate the freshest copy of the record: the tenant object in the request
// context was read at sign-in resolution, so saving it whole after a parallel
// request linked another service (or rotated a token) would silently drop
// that link — the household would look unlinked on next login. Re-read,
// mutate, save, then sync the caller's copy.
async function mutateTenant(tenant, fn) {
  const fresh = (await getTenant(tenant.id, { fresh: true })) || tenant;
  fn(fresh);
  await saveTenant(fresh);
  if (fresh !== tenant) {
    for (const k of Object.keys(tenant)) delete tenant[k];
    Object.assign(tenant, fresh);
  }
  return fresh;
}
async function setEwelink(tenant, email, password, countryCode) {
  await mutateTenant(tenant, (t) => {
    t.ewelink = { email, countryCode: countryCode || '+86', passwordBox: secrets.encrypt(password) };
  });
}
async function clearEwelink(tenant) {
  await mutateTenant(tenant, (t) => { delete t.ewelink; });
}
// Tapo account login for a public household (2.95.00), same shape as eWeLink:
// email in the clear, password encrypted, never returned.
function tapoConfigOf(tenant) {
  if (!tenant || !tenant.tapo || !tenant.tapo.email) return null;
  return { email: tenant.tapo.email, password: secrets.decrypt(tenant.tapo.passwordBox) };
}
function publicTapo(tenant) {
  if (!tenant || !tenant.tapo || !tenant.tapo.email) return null;
  return { email: tenant.tapo.email };
}
async function setTapo(tenant, email, password) {
  await mutateTenant(tenant, (t) => { t.tapo = { email, passwordBox: secrets.encrypt(password) }; });
}
async function clearTapo(tenant) {
  await mutateTenant(tenant, (t) => { delete t.tapo; });
}
// Generic Other Services credentials (2.96.00): tenant.services[id] =
// { label, box } where box encrypts the whole credentials object (API keys,
// tokens, passwords). Label (email / "API key linked") is safe to show.
function serviceConfigOf(tenant, id) {
  if (!tenant || !tenant.services || !tenant.services[id]) return null;
  try { return JSON.parse(secrets.decrypt(tenant.services[id].box)); } catch (e) { return null; }
}
function publicService(tenant, id) {
  if (!tenant || !tenant.services || !tenant.services[id]) return null;
  return { label: tenant.services[id].label || 'Linked' };
}
async function setService(tenant, id, label, creds) {
  await mutateTenant(tenant, (t) => {
    t.services = t.services || {};
    t.services[id] = { label: label || 'Linked', box: secrets.encrypt(JSON.stringify(creds || {})) };
  });
}
async function clearService(tenant, id) {
  await mutateTenant(tenant, (t) => { if (t.services) delete t.services[id]; });
}
function publicServices(tenant) {
  const out = {};
  for (const id of Object.keys((tenant && tenant.services) || {})) out[id] = publicService(tenant, id);
  return out;
}
function publicAccount(tenant) {
  if (!tenant) return null;
  return {
    id: tenant.id, email: tenant.email, name: tenant.name || '',
    created: tenant.created, emailVerified: !!tenant.emailVerified,
    tuya: publicTuya(tenant), ewelink: publicEwelink(tenant), tapo: publicTapo(tenant), services: publicServices(tenant), needsSetup: !tenant.tuya,
    // Shared homes other households invited this account into. Accepting one
    // never replaces this household; grants sit alongside it.
    grants: (Array.isArray(tenant.grants) ? tenant.grants : []).map((g) => ({
      inviteId: g.inviteId, hostTenantId: g.hostTenantId, hostName: g.hostName,
      homeId: String(g.homeId), homeName: g.homeName, role: g.role
    }))
  };
}

// Delete everything a household owns: its t:<id>: keys, activity rows,
// sessions, email claim, index entry and the account record itself.
async function deleteTenant(tenant) {
  const id = tenant.id;
  await require('./invites').cleanupTenant(id).catch(() => null);
  await store.deletePrefix('t:' + id + ':');
  await store.deleteActivityTenant(id).catch(() => null);
  const sessions = await store.listPrefix('sess:').catch(() => []);
  for (const s of sessions) {
    if (s.value && s.value.tenantId === id) await store.rawDel(s.key).catch(() => null);
  }
  await store.rawDel(emailKey(tenant.email)).catch(() => null);
  const ids = (await listTenantIds({ fresh: true })).filter((x) => x !== id);
  await store.rawSetJSON('tenants:index', ids).catch(() => null);
  await store.rawDel(tenantKey(id));
}

// ---- Rate limits (per IP, fixed window, shared KV counters) ----
async function rateLimit(req, bucket, max, windowSeconds) {
  if (!store.enabled()) return;
  const ip = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim()
    || (req.socket && req.socket.remoteAddress) || 'unknown';
  const key = 'rl:' + bucket + ':' + shaHex(ip).slice(0, 24);
  if (await store.count(key) >= max) {
    throw new TuyaError('Too many attempts. Try again later.', 'rate_limited', 429);
  }
  await store.incr(key, windowSeconds).catch(() => null);
}

// ---- Email (verification + password reset), gated on Resend env ----
// Without RESEND_API_KEY + EMAIL_FROM nothing is sent and nothing pretends
// to be: sign-up works unverified and reset reports not-configured. Setting
// both turns verification on for new sign-ups. Launch blocker until set.
function emailConfigured() { return !!(process.env.RESEND_API_KEY && process.env.EMAIL_FROM); }
async function sendEmail(to, subject, text) {
  if (!emailConfigured()) throw new TuyaError('Email is not set up on this server yet.', 'not_configured', 503);
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [to], subject, text }),
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new TuyaError('Could not send the email. Try again in a moment.', 'email_failed', 502);
}
function appUrl(req) {
  const host = (req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '';
  return host ? 'https://' + host : '';
}
// One-time token links: verify:<sha256(token)> / reset:<sha256(token)> -> tenantId.
async function issueToken(kind, tenant, req) {
  const token = crypto.randomBytes(32).toString('base64url');
  await store.rawSetJSON(kind + ':' + shaHex(token), tenant.id, kind === 'reset' ? 3600 : 86400);
  const link = appUrl(req) + '/#' + kind + '/' + token;
  const subject = kind === 'reset' ? 'Reset your Home password' : 'Verify your Home account';
  const text = kind === 'reset'
    ? 'Open this link within an hour to choose a new password:\n\n' + link + '\n\nIf you did not ask for this, ignore this email.'
    : 'Welcome to Home. Open this link to verify your email:\n\n' + link;
  await sendEmail(tenant.email, subject, text);
}
async function redeemToken(kind, token) {
  const key = kind + ':' + shaHex(String(token || ''));
  const id = await store.rawGetJSON(key, null);
  if (!id) return null;
  await store.rawDel(key).catch(() => null);
  return getTenant(id);
}

// ---- Turnstile bot check, gated on TURNSTILE_SECRET_KEY ----
// Unset = skipped (flagged as a launch blocker); set = enforced on sign-up.
async function verifyTurnstile(req, token) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return;
  if (!token) throw bad('Please complete the bot check.');
  const ip = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret, response: token, remoteip: ip || undefined }),
    signal: AbortSignal.timeout(8000)
  }).catch(() => null);
  const json = res ? await res.json().catch(() => null) : null;
  if (!json || !json.success) throw bad('Bot check failed. Try again.');
}

module.exports = {
  normalizeEmail, checkAccountPassword, signupConfigured, requireSignup,
  getTenant, tenantByEmail, saveTenant, listTenantIds, createTenant,
  tuyaConfigOf, ewelinkConfigOf, publicEwelink, setEwelink, clearEwelink,
  tapoConfigOf, publicTapo, setTapo, clearTapo,
  serviceConfigOf, publicService, setService, clearService, publicServices,
  publicAccount, deleteTenant, rateLimit, mutateTenant,
  signupPaused, setSignupPaused, listHouseholds, setTenantDisabled,
  emailConfigured, issueToken, redeemToken, verifyTurnstile
};
