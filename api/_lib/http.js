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
        const user = resolved.user;
        context = resolved.context || context;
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
      const body = typeof req.body === 'string' ? safeJson(req.body) : (req.body || {});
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
