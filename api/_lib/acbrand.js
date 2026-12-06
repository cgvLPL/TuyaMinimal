// The lowest temperature each AC brand's remote will accept (cooling, °C).
// Server mirror of the table in public/app.js (2.93.43): IR AC commands are
// raised to their brand's floor instead of sending a one-size 16° (2.93.44).
const { call } = require('./tuya');
const { persisted } = require('./cache');

const AC_BRAND_MIN = [
  ['daikin', 18], ['mitsubishi heavy', 18], ['fujitsu', 18], ['general', 18], ['lg', 18],
  ['midea', 17], ['toshiba', 17], ['carrier', 17],
  ['panasonic', 16], ['mitsubishi', 16], ['samsung', 16], ['gree', 16], ['sharp', 16],
  ['hitachi', 16], ['tcl', 16], ['hisense', 16], ['haier', 16], ['aqua', 16],
  ['polytron', 16], ['changhong', 16], ['aux', 16], ['york', 16], ['sanyo', 16], ['electrolux', 16]
];

function acBrandMin(brand) {
  const b = String(brand || '').toLowerCase();
  for (const [name, min] of AC_BRAND_MIN) if (b.includes(name)) return min;
  return 16;
}

// Raises a numeric IR temperature prop (T) to the brand's floor; anything else
// (missing, non-numeric, already at/above the floor) is returned unchanged.
function clampIrTemp(props, brand) {
  if (!props || typeof props.T !== 'number' || !Number.isFinite(props.T)) return props;
  const min = acBrandMin(brand);
  return props.T >= min ? props : Object.assign({}, props, { T: min });
}

// Same remembered lookup state.js uses for a hub's remotes (shared cache key),
// so brand resolution here costs nothing once the app has loaded once.
const KEEP_REMOTES = 6 * 3600 * 1000;
const remotesOf = (hubId) => persisted('p:remotes:' + hubId, KEEP_REMOTES, () => call('GET', `/v2.0/infrareds/${hubId}/remotes`)
  .then((list) => (Array.isArray(list) ? list : []).map((r) => ({ remote_id: r.remote_id, category_id: r.category_id,
    remote_index: r.remote_index, brand_name: r.brand_name, remote_name: r.remote_name }))));

async function brandOf(hubId, remoteId) {
  const list = await remotesOf(hubId);
  const r = (list || []).find((x) => String(x.remote_id) === String(remoteId));
  return r && r.brand_name ? String(r.brand_name) : null;
}

module.exports = { AC_BRAND_MIN, acBrandMin, clampIrTemp, remotesOf, brandOf };
