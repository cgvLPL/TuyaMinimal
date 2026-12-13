// Shelly service client (Shelly Cloud Control API) for TuyaMinimal 2.96.00.
// Auth: per-account auth_key + the account's server host
// (e.g. shelly-123-eu.shelly.cloud), from the Shelly app's
// "Authorization cloud key" page. Discovery/status uses the long-standing
// POST /device/all_status (the official v2 API has no list endpoint — it
// needs device ids up front); control uses the official v2.0-beta endpoints
// POST /v2/devices/api/set/{switch,cover,light}?auth_key=…, which cover
// Gen1 and Gen2+ relays, covers and lights alike. Docs:
// shelly-api-docs.shelly.cloud/cloud-control-api/ (communication-v2).
// The cloud API is limited to ~1 request/second per account.
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function credsOf(creds) {
  const authKey = creds && String(creds.authKey || '').trim();
  let server = creds && String(creds.server || '').trim().toLowerCase();
  server = server.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!authKey || !server) throw new TuyaError('Shelly is not linked. Add your auth key and server in Me.', 'not_linked', 401);
  // The auth key is sent to this host, so only accept real Shelly cloud hosts.
  if (!/^[a-z0-9-]+\.shelly\.cloud$/.test(server)) {
    throw new TuyaError('Shelly server must look like shelly-123-eu.shelly.cloud (copy it from the Shelly app, next to your auth key).', 'bad_request', 400);
  }
  return { authKey, server };
}
const keyOf = (c) => crypto.createHash('sha256').update(c.server + '|' + c.authKey).digest('hex');

async function call(creds, path, { form, json } = {}) {
  const c = credsOf(creds);
  let res;
  try {
    res = await globalThis.fetch('https://' + c.server + path, {
      method: 'POST',
      headers: form
        ? { 'Content-Type': 'application/x-www-form-urlencoded' }
        : { 'Content-Type': 'application/json' },
      body: form ? new URLSearchParams(form).toString() : JSON.stringify(json || {}),
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new TuyaError('Shelly Cloud took too long to answer. Try again in a moment.', 'timeout', 504);
    }
    throw new TuyaError('Could not reach Shelly Cloud. Check the server host.', 'network', 502);
  }
  const text = await res.text().catch(() => '');
  let body = null;
  try { body = JSON.parse(text); } catch (e) { /* plain-text/empty replies happen on v2 success */ }
  if (res.status === 401 || res.status === 403) {
    throw new TuyaError('Shelly rejected the auth key. Copy a fresh one from the Shelly app (it changes when you change your password).', 'unauthorized', 401);
  }
  if (res.status === 429) throw new TuyaError('Shelly Cloud is rate-limiting requests (about 1 per second). Try again in a moment.', 'rate_limited', 429);
  if (body && body.isok === false) {
    const msg = JSON.stringify(body.errors || body.data || '');
    if (/auth|unauthor|invalid.*key/i.test(msg)) {
      throw new TuyaError('Shelly rejected the auth key. Copy a fresh one from the Shelly app (it changes when you change your password).', 'unauthorized', 401);
    }
    throw new TuyaError('Shelly Cloud returned an error.', 'bad_response', 502);
  }
  if (!res.ok) {
    const err = body && body.error;
    if (err === 'DEVICE_OFFLINE') throw new TuyaError('That Shelly device is offline.', 'offline', 502);
    if (err === 'DEVICE_NOT_FOUND') throw new TuyaError('Shelly could not find that device on this server. Check the server host matches your account.', 'not_found', 404);
    if (err === 'BAD_REQUEST' || err === 'DEVICE_INVALID_CHANNEL' || err === 'DEVICE_INVALID_MODE') {
      throw new TuyaError('That Shelly device does not support this command.', 'bad_request', 400);
    }
    throw new TuyaError('Shelly Cloud returned an error (HTTP ' + res.status + ').', err || 'bad_response', 502);
  }
  return body;
}

// ---- status-shape parsing (Gen1 arrays vs Gen2+ components) ---------------
function components(s, prefix) {
  // Gen2+: keys like "switch:0", "light:1", "cover:0", "temperature:0".
  return Object.keys(s)
    .filter((k) => k.startsWith(prefix + ':'))
    .sort((a, b) => Number(a.split(':')[1]) - Number(b.split(':')[1]))
    .map((k) => s[k] || {});
}
function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  return { h: Math.round(h), s: Math.round(mx ? (d / mx) * 1000 : 0), v: Math.round(mx * 1000) };
}
function hsvToRgb(h, s, v) {
  h = ((h % 360) + 360) % 360; s = clamp(s, 0, 1000) / 1000; v = clamp(v, 0, 1000) / 1000;
  const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  const seg = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h / 60) % 6];
  return seg.map((n) => Math.round((n + m) * 255));
}
const kelvinToTempValue = (k) => Math.round(clamp((k - 2700) / 3800, 0, 1) * 1000); // 2700–6500 K
const tempValueToKelvin = (v) => Math.round(2700 + clamp(v, 0, 1000) / 1000 * 3800);

// One raw device_status -> {kind, category, supported, status, control}
// control: 'switch' | 'light' | 'cover' | null (which v2 endpoint drives it).
function mapStatus(s) {
  s = s || {};
  const covers = components(s, 'cover');
  const rollers = Array.isArray(s.rollers) ? s.rollers : [];
  if (covers.length || rollers.length) {
    const c = covers[0] || rollers[0] || {};
    const pos = num(c.current_pos);
    const st = {};
    // Shelly position: 100 = fully open, same as Tuya percent.
    if (pos !== null && pos >= 0 && pos <= 100) { st.percent_state = Math.round(pos); st.percent_control = st.percent_state; }
    else if (c.state === 'open' || c.state === 'close' || c.state === 'closed' || c.state === 'opening' || c.state === 'closing') {
      // Uncalibrated cover: state only, no position. Mark binary like
      // SmartThings doors so buttons/quick control appear and drags snap.
      const open = c.state === 'open' || c.state === 'opening';
      st.cover_binary = true;
      st.cover_state = c.state === 'close' ? 'closed' : c.state;
      st.control = open ? 'open' : 'close';
      st.percent_control = open ? 100 : 0;
      if (c.state === 'open') st.percent_state = 100;
      if (c.state === 'close' || c.state === 'closed') st.percent_state = 0;
    }
    const watts = num(c.apower) ?? num(c.power);
    if (watts !== null) st.cur_power = Math.round(watts * 10);
    return { kind: 'cover', category: 'cl', supported: true, status: st, control: 'cover' };
  }

  const lights2 = [...components(s, 'light'), ...components(s, 'rgbw'), ...components(s, 'rgb'), ...components(s, 'cct')];
  const lights1 = Array.isArray(s.lights) ? s.lights : [];
  const lights = lights2.length ? lights2 : lights1;
  if (lights.length === 1) {
    const l = lights[0] || {};
    const st = { switch_led: !!(l.output ?? l.ison) };
    const bright = num(l.brightness) ?? num(l.gain);
    if (bright !== null) st.bright_value_v2 = clamp(Math.round(bright * 10), 10, 1000);
    const kelvin = num(l.temp) ?? num(l.temperature);
    if (kelvin !== null && kelvin > 0) st.temp_value_v2 = kelvinToTempValue(kelvin);
    let rgb = null;
    if (Array.isArray(l.rgb) && l.rgb.length >= 3) rgb = l.rgb;
    else if (num(l.red) !== null) rgb = [l.red, l.green || 0, l.blue || 0];
    if (rgb) {
      const hsv = rgbToHsv(rgb[0], rgb[1], rgb[2]);
      if (bright !== null) hsv.v = clamp(Math.round(bright * 10), 10, 1000);
      st.colour_data_v2 = hsv;
    }
    st.work_mode = l.mode === 'color' || (rgb && kelvin === null) ? 'colour' : 'white';
    const watts = num(l.apower);
    if (watts !== null) st.cur_power = Math.round(watts * 10);
    return { kind: 'light', category: 'dj', supported: true, status: st, control: 'light' };
  }
  if (lights.length > 1) {
    // e.g. RGBW2 in white mode: one switch per channel.
    const st = {};
    lights.forEach((l, i) => { st['switch_' + (i + 1)] = !!((l || {}).output ?? (l || {}).ison); });
    return { kind: 'plug', category: 'cz', supported: true, status: st, control: 'light' };
  }

  const switches = components(s, 'switch');
  const relays = Array.isArray(s.relays) ? s.relays : [];
  const outputs = switches.length ? switches : relays;
  if (outputs.length) {
    const st = {};
    let watts = null;
    outputs.forEach((o, i) => {
      st['switch_' + (i + 1)] = !!((o || {}).output ?? (o || {}).ison);
      const w = num((o || {}).apower);
      if (w !== null) watts = (watts || 0) + w;
    });
    // Gen1 metering lives in meters[]/emeters[] alongside the relays.
    const meters = [...(Array.isArray(s.meters) ? s.meters : []), ...(Array.isArray(s.emeters) ? s.emeters : [])];
    if (watts === null && meters.length) {
      watts = meters.reduce((sum, m) => sum + (num((m || {}).power) || 0), 0);
    }
    if (watts !== null) st.cur_power = Math.round(watts * 10);
    return { kind: 'plug', category: 'cz', supported: true, status: st, control: 'switch' };
  }

  // Sensors: Gen2 temperature:/humidity:/devicepower:, Gen1 tmp/hum/bat,
  // Door/Window reports sensor.state + tmp/lux/bat.
  const temp2 = components(s, 'temperature')[0];
  const hum2 = components(s, 'humidity')[0];
  const pow2 = components(s, 'devicepower')[0];
  const temp = num(temp2 && temp2.tC) ?? num(s.tmp && s.tmp.tC);
  const hum = num(hum2 && hum2.rh) ?? num(s.hum && s.hum.value);
  const battery = num(pow2 && pow2.battery && pow2.battery.percent) ?? num(s.bat && s.bat.value);
  if (s.sensor && typeof s.sensor.state === 'string') {
    const st = { doorcontact_state: /open/i.test(s.sensor.state) };
    if (temp !== null) st.va_temperature = Math.round(temp * 10);
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
    return { kind: 'sensor', category: 'mcs', supported: true, status: st, control: null };
  }
  if (temp !== null || hum !== null) {
    const st = {};
    if (temp !== null) st.va_temperature = Math.round(temp * 10);
    if (hum !== null) st.va_humidity = clamp(Math.round(hum), 0, 100);
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
    return { kind: 'sensor', category: 'wsdcg', supported: true, status: st, control: null };
  }

  // Energy-meter-only devices (EM / PM1): read-only power.
  const ems = [...components(s, 'em'), ...components(s, 'em1'), ...components(s, 'pm1')];
  const emeters = Array.isArray(s.emeters) ? s.emeters : [];
  if (ems.length || emeters.length) {
    let watts = 0, seen = false;
    for (const m of ems) {
      const w = num(m.total_act_power) ?? num(m.act_power) ?? num(m.apower);
      if (w !== null) { watts += w; seen = true; }
    }
    for (const m of emeters) { const w = num(m && m.power); if (w !== null) { watts += w; seen = true; } }
    const st = seen ? { cur_power: Math.round(watts * 10) } : {};
    return { kind: 'plug', category: 'tdq', supported: true, status: st, control: null };
  }

  return { kind: 'generic', category: 'cz', supported: false, status: {}, control: null };
}

// Inventory cache so command() knows which v2 endpoint/channel layout a
// device has without re-listing. 30 s, keyed by a hash of the credentials.
const inventories = new Map();

async function listDevices(creds) {
  const c = credsOf(creds);
  const body = await call(c, '/device/all_status', { form: { auth_key: c.authKey, show_info: 'true' } });
  const data = (body && body.data) || {};
  // Shapes seen in the wild: data.devices_status{id:{online,device_status}},
  // optionally data.devices{id|[]:{name,type,…}} with show_info, or data
  // itself as the id map. Parse all of them defensively.
  const statusMap = data.devices_status || data.device_status || (data.devices ? {} : data);
  const infoMap = {};
  if (Array.isArray(data.devices)) {
    for (const d of data.devices) if (d && d.id) infoMap[d.id] = d;
  } else if (data.devices && typeof data.devices === 'object') {
    Object.assign(infoMap, data.devices);
  }

  const ids = [...new Set([...Object.keys(statusMap || {}), ...Object.keys(infoMap)])]
    .filter((id) => /^[A-Za-z0-9_-]{1,60}$/.test(id));
  const byId = new Map();
  const out = ids.map((id) => {
    const entry = (statusMap && statusMap[id]) || {};
    const info = infoMap[id] || entry.info || entry.device || {};
    const raw = entry.device_status || entry.status || entry;
    const mapped = mapStatus(raw && typeof raw === 'object' ? raw : {});
    byId.set(id, mapped);
    const type = info.type || info.code || info.model || entry.type || '';
    return {
      id: 'sh-' + id,
      name: info.name || entry.name || (type ? 'Shelly ' + type : 'Shelly ' + id.slice(-6)),
      category: mapped.category,
      product: type ? 'Shelly ' + type : 'Shelly',
      online: entry.online === undefined ? true : !!(entry.online === true || entry.online === 1 || entry.online === '1'),
      supported: mapped.supported,
      kind: mapped.kind,
      status: mapped.status
    };
  });
  inventories.set(keyOf(c), { at: Date.now(), byId });
  return out;
}

async function command(creds, rawId, commands) {
  const c = credsOf(creds);
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(String(rawId || ''))) {
    throw new TuyaError('Unknown Shelly device.', 'bad_request', 400);
  }
  let inv = inventories.get(keyOf(c));
  if (!inv || inv.at < Date.now() - 30000 || !inv.byId.has(String(rawId))) {
    await listDevices(c);
    inv = inventories.get(keyOf(c));
  }
  const dev = inv && inv.byId.get(String(rawId));
  if (!dev || !dev.supported || !dev.control) {
    throw new TuyaError('That Shelly device cannot be controlled here.', 'bad_request', 400);
  }
  const auth = '?auth_key=' + encodeURIComponent(c.authKey);
  let applied = 0;

  for (const cmd of commands || []) {
    if (!cmd || typeof cmd.code !== 'string') continue;
    const v = cmd.value;
    const switchMatch = cmd.code.match(/^switch_(\d+)$/);
    if (switchMatch && typeof v === 'boolean' && (dev.control === 'switch' || dev.control === 'light')) {
      await call(c, '/v2/devices/api/set/' + dev.control + auth, {
        json: { id: String(rawId), channel: Number(switchMatch[1]) - 1, on: v }
      });
      applied++;
    } else if (dev.control === 'light' && cmd.code === 'switch_led' && typeof v === 'boolean') {
      await call(c, '/v2/devices/api/set/light' + auth, { json: { id: String(rawId), channel: 0, on: v } });
      applied++;
    } else if (dev.control === 'light' && /^bright_value(_v2)?$/.test(cmd.code) && typeof v === 'number') {
      await call(c, '/v2/devices/api/set/light' + auth, {
        json: { id: String(rawId), channel: 0, on: true, brightness: clamp(Math.round(v / 10), 0, 100) }
      });
      applied++;
    } else if (dev.control === 'light' && /^temp_value(_v2)?$/.test(cmd.code) && typeof v === 'number') {
      await call(c, '/v2/devices/api/set/light' + auth, {
        json: { id: String(rawId), channel: 0, on: true, mode: 'white', temperature: tempValueToKelvin(v) }
      });
      applied++;
    } else if (dev.control === 'light' && /^colour_data(_v2)?$/.test(cmd.code) && v && typeof v === 'object') {
      const [r, g, b] = hsvToRgb(num(v.h) || 0, num(v.s) || 0, 1000);
      const body = { id: String(rawId), channel: 0, on: true, mode: 'color', red: r, green: g, blue: b, white: 0 };
      if (typeof v.v === 'number') body.gain = clamp(Math.round(v.v / 10), 0, 100);
      await call(c, '/v2/devices/api/set/light' + auth, { json: body });
      applied++;
    } else if (dev.control === 'cover' && cmd.code === 'percent_control' && typeof v === 'number') {
      // Binary (uncalibrated) covers take open/close, not a position.
      const position = dev.status && dev.status.cover_binary ? (v >= 50 ? 'open' : 'close') : clamp(Math.round(v), 0, 100);
      await call(c, '/v2/devices/api/set/cover' + auth, {
        json: { id: String(rawId), channel: 0, position }
      });
      applied++;
    } else if (dev.control === 'cover' && cmd.code === 'control' && ['open', 'close', 'stop'].includes(v)) {
      await call(c, '/v2/devices/api/set/cover' + auth, {
        json: { id: String(rawId), channel: 0, position: v }
      });
      applied++;
    }
    // work_mode alone and anything unknown: ignored.
  }
  if (!applied) throw new TuyaError('Nothing to do for that Shelly device.', 'bad_request', 400);
  return true;
}

module.exports = {
  id: 'shelly',
  name: 'Shelly',
  prefix: 'sh-',
  fields: [
    { key: 'authKey', label: 'Shelly auth key', type: 'password', required: true, hint: 'Shelly app → Settings → Authorization cloud key' },
    { key: 'server', label: 'Shelly server', type: 'text', required: true, hint: 'Shown next to the auth key, e.g. shelly-123-eu.shelly.cloud' }
  ],
  env: { authKey: 'SHELLY_AUTH_KEY', server: 'SHELLY_SERVER' },
  note: 'Relays, plugs, lights, covers and sensors via Shelly Cloud (Gen1 and Gen2+). Devices must have cloud enabled in the Shelly app. The auth key changes if you change your Shelly password.',
  labelOf: (creds) => (creds && creds.server ? String(creds.server).replace(/^https?:\/\//, '').replace(/\/.*$/, '') : 'Key linked'),
  listDevices,
  command
};
