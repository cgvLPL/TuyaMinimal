// The app's only serverless function. Vercel's free (Hobby) plan allows 12 functions per
// deployment, so every endpoint lives in api/_routes/ (folders starting with "_" aren't
// deployed as functions) and is reached through here: /api/router?r=<name>&...
const routes = {
  state: require('./_routes/state'),
  status: require('./_routes/status'),
  command: require('./_routes/command'),
  spec: require('./_routes/spec'),
  scene: require('./_routes/scene'),
  'scene-edit': require('./_routes/scene-edit'),
  automation: require('./_routes/automation'),
  'automation-edit': require('./_routes/automation-edit'),
  rename: require('./_routes/rename'),
  'room-move': require('./_routes/room-move'),
  ir: require('./_routes/ir'),
  login: require('./_routes/login'),
  account: require('./_routes/account'),
  logout: require('./_routes/logout'),
  users: require('./_routes/users'),
  settings: require('./_routes/settings'),
  weather: require('./_routes/weather'),
  energy: require('./_routes/energy'),
  activity: require('./_routes/activity'),
  irspec: require('./_routes/irspec'),
  history: require('./_routes/history'),
  timer: require('./_routes/timer'),
  lock: require('./_routes/lock'),
  firmware: require('./_routes/firmware'),
  ewelink: require('./_routes/ewelink'),
  tapo: require('./_routes/tapo'),
  service: require('./_routes/service'),
  'auto-run': require('./_routes/auto-run'),
  'migrate-db': require('./_routes/migrate-db') // temporary (2.96.14): Neon -> Turso copy/merge, secret-guarded
};

module.exports = async (req, res) => {
  const name = String((req.query && req.query.r) || '');
  const route = Object.prototype.hasOwnProperty.call(routes, name) ? routes[name] : null;
  if (!route) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Unknown endpoint.', code: 'not_found' }));
  }
  return route(req, res);
};
