// GET /api/spec?deviceId=...  → value ranges, scales and modes for a device's controls,
// plus custom names for multi-outlet devices (e.g. "Switch 1" renamed to "Lamp").
const { call, TuyaError } = require('../_lib/tuya');
const { handler, requireId } = require('../_lib/http');
const access = require('../_lib/access');
const store = require('../_lib/store');
const ew = require('../_lib/ewelink');
const tp = require('../_lib/tapo');
const services = require('../_lib/services');
const { cached } = require('../_lib/cache');

function parse(values) {
  if (!values) return {};
  if (typeof values === 'object') return values;
  try { return JSON.parse(values); } catch (e) { return {}; }
}

// Tuya documents this endpoint under two spellings, so try both.
async function channelNames(deviceId) {
  for (const path of ['multiple-name', 'multiple-names']) {
    try {
      const list = await call('GET', `/v1.0/devices/${deviceId}/${path}`);
      const names = {};
      for (const n of list || []) {
        if (n && n.identifier && n.identifier !== 'main' && n.name) names[n.identifier] = String(n.name);
      }
      return names;
    } catch (e) { /* try the other spelling */ }
  }
  return {};
}

module.exports = handler(['GET'], async (req) => {
  const deviceId = requireId(String((req.query && req.query.deviceId) || ''), 'device');
  // eWeLink devices have no Tuya specification. Their switch names are the
  // app-layer ones saved by rename.js; the codes are synthesized from the
  // channels the device reports, so the switch UI works like a Tuya device.
  if (deviceId.startsWith('ew-')) {
    const settings = store.enabled() ? await store.getJSON('settings', { icons: {} }, { cached: true }) : {};
    const homes = settings.ewelinkHomes || {};
    const ok = Object.keys(homes).some((h) => Array.isArray(homes[h]) && homes[h].includes(deviceId) && access.homeAllowed(req.user, h));
    if (!ok) throw new TuyaError('You don\'t have access to this device.', 'forbidden', 403);
    const names = (settings.ewelinkNames && settings.ewelinkNames[deviceId]) || {};
    let codes = {};
    try {
      const things = await ew.getAllThings();
      const t = things.find((x) => 'ew-' + x.deviceid === deviceId);
      if (t) for (const c of Object.keys(ew.switchStatus(t.params, ew.channelCap(t.uiid)))) codes[c] = { type: 'Boolean' };
    } catch (e) { /* names still work without codes */ }
    return { deviceId, category: 'cz', codes, writable: Object.keys(codes), names };
  }
  if (deviceId.startsWith('tp-')) {
    const settings = store.enabled() ? await store.getJSON('settings', { icons: {} }, { cached: true }) : {};
    const homes = settings.tapoHomes || {};
    const ok = Object.keys(homes).some((h) => Array.isArray(homes[h]) && homes[h].includes(deviceId) && access.homeAllowed(req.user, h));
    if (!ok) throw new TuyaError('You don\'t have access to this device.', 'forbidden', 403);
    const names = (settings.tapoNames && settings.tapoNames[deviceId]) || {};
    let codes = {}, category = 'cz';
    try {
      const d = (await tp.getAllDevices()).find((x) => x.id === deviceId);
      if (d) {
        category = d.category;
        for (const c of Object.keys(d.status)) {
          codes[c] = c === 'cur_power' ? { type: 'Integer', scale: 1 }
            : /^(bright|temp)_value/.test(c) ? { type: 'Integer', min: c.startsWith('bright') ? 10 : 0, max: 1000, scale: 0, step: 1 }
            : { type: typeof d.status[c] === 'boolean' ? 'Boolean' : 'String' };
        }
      }
    } catch (e) { /* names still work without codes */ }
    return { deviceId, category, codes, writable: Object.keys(codes).filter((c) => c !== 'cur_power'), names };
  }
  const svc = services.byPrefix(deviceId);
  if (svc) {
    const settings = store.enabled() ? await store.getJSON('settings', { icons: {} }, { cached: true }) : {};
    const homes = settings[services.homesKey(svc)] || {};
    const ok = Object.keys(homes).some((h) => Array.isArray(homes[h]) && homes[h].includes(deviceId) && access.homeAllowed(req.user, h));
    if (!ok) throw new TuyaError('You don\'t have access to this device.', 'forbidden', 403);
    const names = (settings[svc.id + 'Names'] && settings[svc.id + 'Names'][deviceId]) || {};
    let codes = {}, category = 'cz';
    try {
      const d = (await services.listDevices(svc)).find((x) => x.id === deviceId);
      if (d) {
        category = d.category;
        for (const c of Object.keys(d.status || {})) {
          codes[c] = /^(cur_power|va_temperature|va_humidity|battery_percentage|percent_state|temp_current)$/.test(c)
            ? { type: 'Integer', scale: c === 'va_temperature' || c === 'cur_power' ? 1 : 0 }
            : /^(bright|temp)_value/.test(c) ? { type: 'Integer', min: c.startsWith('bright') ? 10 : 0, max: 1000, scale: 0, step: 1 }
            : c === 'percent_control' ? { type: 'Integer', min: 0, max: 100, scale: 0, step: 1 }
            : c === 'temp_set' ? { type: 'Integer', min: 5, max: 35, scale: 0, step: 1 }
            : { type: typeof d.status[c] === 'boolean' ? 'Boolean' : 'String' };
        }
      }
    } catch (e) { /* names still work without codes */ }
    const readOnly = ['cur_power', 'va_temperature', 'va_humidity', 'battery_percentage', 'percent_state', 'temp_current', 'doorcontact_state', 'pir', 'cover_binary', 'cover_state'];
    return { deviceId, category, codes, writable: Object.keys(codes).filter((c) => !readOnly.includes(c)), names };
  }
  await access.requireDevice(req.user, deviceId);
  // A device's specification (and its outlet names) barely ever changes, but
  // the app prefetches one per light/multi-outlet device on open. Cache it on
  // a warm instance for 6 hours (tenant-scoped by cache.js) so repeat opens
  // don't spend a Tuya call per device; rename.js drops the entry on rename.
  return cached('spec:' + deviceId, 6 * 3600 * 1000, async () => {
    const r = await call('GET', `/v1.0/devices/${deviceId}/specifications`);
    const codes = {};
    for (const f of [...(r.status || []), ...(r.functions || [])]) {
      codes[f.code] = Object.assign({ type: f.type }, parse(f.values), codes[f.code] || {});
    }
    const writable = (r.functions || []).map((f) => f.code);
    const switchCount = Object.keys(codes).filter((c) => /^switch_(usb)?\d+$/.test(c)).length;
    const names = switchCount >= 2 ? await channelNames(deviceId) : {};
    // Write-through mirror into settings.tuyaNames (2.96.17): Tuya-native
    // outlet names otherwise only exist in this deferred spec response, so
    // tiles flashed "Switch 2" on boot. Mirroring here also catches renames
    // made in the Smart Life app. Best-effort; empty names never clear a
    // known mirror (channelNames returns {} on a transient Tuya error).
    if (Object.keys(names).length && store.enabled()) {
      try {
        const settings = await store.getJSON('settings', { icons: {} });
        const cur = (settings.tuyaNames && settings.tuyaNames[deviceId]) || {};
        if (Object.entries(names).some(([c, n]) => cur[c] !== n)) {
          settings.tuyaNames = settings.tuyaNames || {};
          settings.tuyaNames[deviceId] = Object.assign({}, cur, names);
          await store.setJSON('settings', settings);
        }
      } catch (e) { /* mirror only */ }
    }
    return { deviceId, category: r.category, codes, writable, names };
  });
});
