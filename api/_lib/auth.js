// Sign-in: the owner household uses APP_PASSWORD; its People each get their
// own password. Public households (2.94.00) sign in with email + password
// (the household owner) or household email + their People password.
// Signing in returns a session token, so passwords aren't sent with every
// request. Sessions carry the tenant id; resolve() also returns the tenant
// context (decrypted Tuya config) for http.js to install.
const crypto = require('crypto');
const store = require('./store');
const ctx = require('./context');
const { TuyaError } = require('./tuya');

const OWNER = { id: 'owner', name: process.env.OWNER_NAME || 'Owner', role: 'admin', owner: true, tenantId: 'owner' };
const ownerContext = () => ({ tenantId: 'owner', tuyaCfg: null, tenant: null });
const SESSION_DAYS = 180;
const MAX_FAILS = 10, FAIL_WINDOW = 15 * 60;

const sha = (t) => crypto.createHash('sha256').update(String(t)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 32);
  return 'scrypt$' + salt.toString('hex') + '$' + key.toString('hex');
}
function verifyPassword(pw, stored) {
  const [kind, saltHex, keyHex] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !saltHex || !keyHex) return false;
  const key = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 32);
  return crypto.timingSafeEqual(key, Buffer.from(keyHex, 'hex'));
}
const publicUser = (u) => ({ id: u.id, name: u.name, role: u.role, owner: !!u.owner, tenantId: u.tenantId || ctx.tenantId(), homes: Array.isArray(u.homes) ? u.homes : null });

// Users and sessions are read on every request, so a warm server keeps them for a few seconds.
// Changes made through this server clear the copy at once; other instances catch up within 15 s.
const memo = new Map();
const MEMO_MS = 15000;
async function remember(key, fn) {
  const hit = memo.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = await fn();
  memo.set(key, { value, until: Date.now() + MEMO_MS });
  return value;
}
async function listUsers() { return store.enabled() ? remember('users:' + ctx.tenantId(), () => store.getJSON('users', [])) : []; }
async function saveUsers(list) { await store.setJSON('users', list); memo.clear(); }

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || 'unknown';
}
async function checkRate(req) {
  if (!store.enabled()) return;
  if (await store.count('fail:' + clientIp(req)) >= MAX_FAILS) {
    throw new TuyaError('Too many wrong attempts. Try again in 15 minutes.', 'rate_limited', 429);
  }
}
async function noteFail(req) {
  if (store.enabled()) await store.incr('fail:' + clientIp(req), FAIL_WINDOW).catch(() => null);
}

function requireOwnerPassword() {
  if (!process.env.APP_PASSWORD) throw new TuyaError('Server is missing APP_PASSWORD.', 'not_configured', 503);
}

// Build the request context for a tenant record (decrypts its Tuya secret;
// a household that hasn't finished setup gets tuyaCfg: null).
function tenantContext(tenant) {
  const tenants = require('./tenants');
  let tuyaCfg = null;
  if (tenant.tuya) tuyaCfg = tenants.tuyaConfigOf(tenant);
  return { tenantId: tenant.id, tuyaCfg, tenant };
}
const tenantOwnerUser = (tenant) => ({
  id: 'owner', name: tenant.name || 'Owner', role: 'admin', owner: true,
  tenantId: tenant.id, email: tenant.email
});

// Who is making this request? Returns { user, context } or null.
async function resolve(req) {
  const given = String(req.headers['x-app-key'] || '');
  if (!given) return null;
  if (process.env.APP_PASSWORD && safeEqual(given, process.env.APP_PASSWORD)) {
    return { user: OWNER, context: ownerContext() };
  }
  if (given.startsWith('sess_') && store.enabled()) {
    const k = 'sess:' + sha(given).toString('hex');
    const sess = await remember(k, () => store.getJSON(k, null));
    if (!sess) return null;
    const tenantId = sess.tenantId || 'owner';
    if (tenantId === 'owner') {
      if (sess.uid === 'owner') return { user: OWNER, context: ownerContext() };
      const u = (await listUsers()).find((x) => x.id === sess.uid);
      if (u) return { user: publicUser(u), context: ownerContext() };
      return null;
    }
    const tenants = require('./tenants');
    const tenant = await tenants.getTenant(tenantId);
    if (!tenant || tenant.disabled) return null;
    const context = tenantContext(tenant);
    if (sess.uid === 'owner') return { user: tenantOwnerUser(tenant), context };
    const u = await ctx.run(context, async () =>
      (await listUsers()).find((x) => x.id === sess.uid));
    if (u) return { user: Object.assign(publicUser(u), { tenantId }), context };
  }
  return null;
}

async function createSession(user, tenantId) {
  const token = 'sess_' + crypto.randomBytes(32).toString('base64url');
  await store.setJSON('sess:' + sha(token).toString('hex'),
    { uid: user.id, tenantId: tenantId || 'owner', at: Date.now() }, SESSION_DAYS * 86400);
  return token;
}

// body: { password } owner/People legacy, or { email, password } household.
async function login(req, password, email) {
  await checkRate(req);
  const fail = async () => {
    await noteFail(req);
    throw new TuyaError(email ? 'That email or password isn\'t right.' : 'That password isn\'t right.', 'unauthorized', 401);
  };
  if (email) {
    const tenants = require('./tenants');
    let normalized;
    try { normalized = tenants.normalizeEmail(email); } catch (e) { return fail(); }
    const tenant = store.enabled() ? await tenants.tenantByEmail(normalized) : null;
    if (!tenant || tenant.disabled || !password) return fail();
    if (verifyPassword(password, tenant.hash)) {
      const user = tenantOwnerUser(tenant);
      const token = await createSession(user, tenant.id);
      return { token, user, context: tenantContext(tenant), account: tenants.publicAccount(tenant) };
    }
    // A Person in that household: household email + their own password.
    const context = tenantContext(tenant);
    const person = await ctx.run(context, async () =>
      (await listUsers()).find((u) => verifyPassword(password, u.hash)));
    if (person) {
      const user = Object.assign(publicUser(person), { tenantId: tenant.id });
      const token = await createSession(user, tenant.id);
      return { token, user, context, account: tenants.publicAccount(tenant) };
    }
    return fail();
  }
  requireOwnerPassword();
  let user = null;
  if (password && safeEqual(password, process.env.APP_PASSWORD)) user = OWNER;
  else if (password) user = (await listUsers()).find((u) => verifyPassword(password, u.hash)) || null;
  if (!user) return fail();
  if (!store.enabled()) return { token: password, user: publicUser(user), context: ownerContext() };
  const token = await createSession(user, 'owner');
  return { token, user: publicUser(user), context: ownerContext() };
}

async function logout(req) {
  const given = String(req.headers['x-app-key'] || '');
  if (given.startsWith('sess_') && store.enabled()) { await store.del('sess:' + sha(given).toString('hex')); memo.clear(); }
}

module.exports = { OWNER, resolve, login, logout, createSession, tenantContext, tenantOwnerUser, hashPassword, verifyPassword, listUsers, saveUsers, publicUser, checkRate, noteFail, safeEqual, clientIp };
