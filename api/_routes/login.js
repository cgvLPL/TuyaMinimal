// POST /api/login { password }                    owner household / People
// POST /api/login { email, password }             public household
const { handler } = require('../_lib/http');
const auth = require('../_lib/auth');
const store = require('../_lib/store');
const activity = require('../_lib/activity');
const ctx = require('../_lib/context');

module.exports = handler(['POST'], async (req, body) => {
  const password = typeof body.password === 'string' ? body.password : '';
  const email = typeof body.email === 'string' && body.email.trim() ? body.email : null;
  const r = await auth.login(req, password, email);
  if (store.enabled()) {
    await ctx.run(r.context, () =>
      activity.log(Object.assign(req, { user: r.user }), { kind: 'signin', text: 'signed in' }));
  }
  const out = { token: r.token, user: r.user, sync: store.enabled() };
  if (r.account) out.account = r.account;
  return out;
}, { public: true });
