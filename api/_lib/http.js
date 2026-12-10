const { TuyaError, warm } = require('./tuya');
const auth = require('./auth');
const ctx = require('./context');

function send(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

// opts.public: no sign-in needed (login/account endpoints). opts.admin: admins
// only. opts.allowUnconfigured: reachable before a public household finishes
// Tuya setup (account setup itself, sign-out).
function handler(methods, fn, opts) {
  opts = opts || {};
  return async (req, res) => {
    try {
      if (!methods.includes(req.method)) {
        res.setHeader('Allow', methods.join(', '));
        return send(res, 405, { error: 'Method not allowed.' });
      }
      let context = { tenantId: 'owner', tuyaCfg: null, tenant: null };
      if (!opts.public) {
        // Valid sessions go straight through; only failed attempts touch the rate limiter.
        const resolved = await auth.resolve(req);
        if (!resolved) {
          await auth.checkRate(req);
          await auth.noteFail(req);
          return send(res, 401, { error: 'Please sign in again.', code: 'unauthorized' });
        }
        let user = resolved.user;
        context = resolved.context || context;
        const parsedBody = typeof req.body === 'string' ? safeJson(req.body) : (req.body || {});
        req.bodyParsed = parsedBody;
        // Shared home (invitation): the client names the host household when
        // the selected home belongs to another household. Verify this account
        // holds a grant there, then run the request in the host's context as a
        // guest restricted to the granted home(s). The guest's own household,
        // role and config are untouched — this is per-request only, and it
        // happens before the needs_setup gate so an account that hasn't
        // finished its own Tuya setup can still use a shared home.
        const homeTenant = String(req.headers['x-home-tenant'] || '');
        if (homeTenant && homeTenant !== context.tenantId) {
          const own = context.tenant;
          const grants = own && user.owner && Array.isArray(own.grants)
            ? own.grants.filter((g) => g && g.hostTenantId === homeTenant) : [];
          if (!grants.length) {
            return send(res, 403, { error: 'You don\'t have access to that shared home.', code: 'forbidden' });
          }
          const tenants = require('./tenants');
          if (homeTenant === 'owner') {
            context = { tenantId: 'owner', tuyaCfg: null, tenant: null };
          } else {
            const host = await tenants.getTenant(homeTenant);
            if (!host || host.disabled) {
              return send(res, 403, { error: 'That shared home is no longer available.', code: 'forbidden' });
            }
            context = auth.tenantContext(host);
          }
          // Role for the home this request targets; without a target home the
          // lowest granted role wins, so a member grant can't borrow admin
          // from another home in the same household.
          const nested = ['order', 'hidden', 'shown', 'split', 'hiddenChannels', 'ewelinkHomes', 'tapoHomes', 'floors', 'party',
            ...require('./services').HOMES_KEYS]
            .map((k) => parsedBody[k] && parsedBody[k].homeId).find(Boolean);
          const targetHome = String((req.query && req.query.homeId) || parsedBody.homeId || nested || '');
          const forHome = grants.find((g) => String(g.homeId) === targetHome);
          const role = forHome ? forHome.role
            : (grants.every((g) => g.role === 'admin') ? 'admin' : 'member');
          user = {
            id: 'guest:' + own.id, name: own.name || own.email, role,
            owner: false, guest: true, tenantId: homeTenant, homeTenantId: own.id,
            homes: grants.map((g) => String(g.homeId))
          };
        }
        if (opts.admin && user.role !== 'admin') {
          return send(res, 403, { error: 'Only admins can do this.', code: 'forbidden' });
        }
        // A public household without Tuya credentials yet can only reach
        // account setup / sign-out; everything else says what to do first.
        if (context.tenantId !== 'owner' && !context.tuyaCfg && !opts.allowUnconfigured) {
          return send(res, 409, { error: 'Connect your Tuya project first.', code: 'needs_setup' });
        }
        req.user = user;
        req.tenantId = context.tenantId;
      }
      const body = req.bodyParsed || (typeof req.body === 'string' ? safeJson(req.body) : (req.body || {}));
      // Everything downstream (Tuya config, storage keys, caches, activity)
      // is scoped to this household through the context.
      const data = await ctx.run(context, async () => {
        if (!opts.public) warm(); // fetch this household's Tuya token early
        return fn(req, body);
      });
      send(res, 200, data === undefined ? { ok: true } : data);
    } catch (e) {
      const status = e instanceof TuyaError ? e.status : 500;
      const message = e instanceof TuyaError ? e.message : 'Unexpected server error.';
      if (!(e instanceof TuyaError)) console.error(e);
      send(res, status, { error: message, code: e.code || 'server_error' });
    }
  };
}

function safeJson(text) {
  try { return JSON.parse(text); } catch (e) { return {}; }
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
function requireId(value, label) {
  if (typeof value !== 'string' || !ID.test(value)) {
    throw new TuyaError('Invalid ' + label + '.', 'bad_request', 400);
  }
  return value;
}

module.exports = { handler, requireId, send };
