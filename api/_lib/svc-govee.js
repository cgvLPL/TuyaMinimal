// Govee service client (official Govee Developer Platform API).
// Docs: https://developer.govee.com/reference/control-you-devices
// Auth: static API key in the `Govee-API-Key` header (applied for in the
// Govee Home app: Settings -> About Us -> Apply for API Key; sent by email,
// and re-applying rotates/invalidates the previous key).
// Endpoints (capability-based "v2" platform API):
//   GET  https://openapi.api.govee.com/router/api/v1/user/devices
//   POST https://openapi.api.govee.com/router/api/v1/device/state
//   POST https://openapi.api.govee.com/router/api/v1/device/control
// Rate limits are tight (per Govee docs/community references: device
// discovery ~30/min/account, state ~30/min/device, control ~2/s/device and
// ~12/s/account; older v1 docs quoted 10,000 requests/24h/account), so
// listDevices costs 1 + N requests and command costs 1 per capability.
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

const BASE = 'https://openapi.api.govee.com/router/api/v1';
const PREFIX = 'gv-';

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function apiKeyOf(creds) {
  const key = creds && typeof creds.apiKey === 'string' ? creds.apiKey.trim() : '';
  if (!key) throw new TuyaError('Enter your Govee API key first.', 'unauthorized', 401);
  return key;
}

async function request(creds, method, path, body) {
  let res;
  try {
    res = await globalThis.fetch(BASE + path, {
      method,
      headers: {
        'Govee-API-Key': apiKeyOf(creds),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    if (e instanceof TuyaError) throw e;
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new TuyaError('Govee took too long to answer. Try again in a moment.', 'timeout', 504);
    }
    throw new TuyaError('Could not reach Govee. Check your connection and try again.', 'network', 502);
  }
  let json = null;
  try {
    if (typeof res.text === 'function') {
      const text = await res.text();
      json = text ? JSON.parse(text) : null;
    } else if (typeof res.json === 'function') {
      json = await res.json();
    }
  } catch (e) { json = null; }
  const status = res.status || (res.ok ? 200 : 502);
  const code = json && typeof json.code === 'number' ? json.code : null;
  if (status === 401 || status === 403 || code === 401 || code === 403) {
    throw new TuyaError('That Govee API key looks wrong. Check it and try again.', 'unauthorized', 401);
  }
  if (status === 429 || code === 429) {
    throw new TuyaError('Govee is rate-limiting requests right now. Wait a moment and try again.', 'rate_limited', 429);
  }
  if (status < 200 || status >= 300 || (code !== null && code !== 200)) {
    const msg = json && (json.message || json.msg);
    throw new TuyaError(
      'Govee could not complete that request' + (msg ? ': ' + String(msg).slice(0, 120) : ' (HTTP ' + status + ')') + '.',
      'bad_response', 502);
  }
  return json || {};
}

// Commands need both the model (sku) and the device id (usually a MAC), so
// both are encoded into rawId: "<sku>_<MAC without colons>" when possible,
// otherwise base64url of "sku|device" behind a "b64-" marker.
function encodeRawId(sku, device) {
  if (/^[A-Za-z0-9]{1,20}$/.test(sku) && /^[0-9A-Fa-f:]{1,32}$/.test(device)) {
    return sku + '_' + device.replace(/:/g, '');
  }
  return 'b64-' + Buffer.from(sku + '|' + device, 'utf8').toString('base64url');
}
function decodeRawId(rawId) {
  const s = String(rawId || '');
  if (s.startsWith('b64-')) {
    const decoded = Buffer.from(s.slice(4), 'base64url').toString('utf8');
    const i = decoded.indexOf('|');
    if (i > 0) return { sku: decoded.slice(0, i), device: decoded.slice(i + 1) };
  }
  const i = s.indexOf('_');
  if (i > 0) {
    const hex = s.slice(i + 1);
    const device = /^[0-9A-Fa-f]+$/.test(hex) && hex.length % 2 === 0
      ? hex.match(/../g).join(':') : hex;
    return { sku: s.slice(0, i), device };
  }
  throw new TuyaError('That Govee device id is not recognised.', 'bad_request', 400);
}

function classify(d) {
  const type = String(d.type || '').toLowerCase();
  const instances = new Set((Array.isArray(d.capabilities) ? d.capabilities : []).map((c) => c && c.instance));
  if (type.endsWith('.light') || instances.has('brightness') || instances.has('colorRgb') || instances.has('colorTemperatureK')) {
    return { kind: 'light', category: 'dj', supported: true };
  }
  if (type.endsWith('.socket') || type.endsWith('.plug') || type.endsWith('.switch') ||
      instances.has('socketToggle1') || instances.has('socketToggle2')) {
    return { kind: 'plug', category: 'cz', supported: true };
  }
  const suffix = type.split('.').pop() || 'device';
  return { kind: suffix.replace(/[^a-z0-9]+/g, '_'), category: 'qt', supported: false };
}

function rgbToHsv(rgb) {
  const r = ((rgb >> 16) & 255) / 255, g = ((rgb >> 8) & 255) / 255, b = (rgb & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), diff = max - min;
  let h = 0;
  if (diff) {
    if (max === r) h = ((g - b) / diff) % 6;
    else if (max === g) h = (b - r) / diff + 2;
    else h = (r - g) / diff + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h: Math.round(h), s: Math.round(max ? (diff / max) * 1000 : 0), v: Math.round(max * 1000) };
}
function hsvToRgb(h, s, v) {
  h = ((Number(h) || 0) % 360 + 360) % 360;
  s = clamp(Number(s) || 0, 0, 1000) / 1000;
  v = clamp(v === undefined ? 1000 : Number(v) || 0, 0, 1000) / 1000;
  const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return (Math.round((r + m) * 255) << 16) | (Math.round((g + m) * 255) << 8) | Math.round((b + m) * 255);
}

// State capabilities arrive as [{type, instance, state:{value}}].
function statusOf(kind, caps) {
  const byInstance = {};
  for (const c of caps || []) {
    if (c && c.instance && c.state && 'value' in c.state) byInstance[c.instance] = c.state.value;
  }
  const online = typeof byInstance.online === 'boolean' ? byInstance.online : true;
  const on = byInstance.powerSwitch === 1 || byInstance.powerSwitch === true ||
    byInstance.socketToggle1 === 1 || byInstance.socketToggle1 === true;
  if (kind === 'plug') {
    const st = { switch_1: on };
    // Some energy-monitoring plugs report a wattage capability; surface it
    // as cur_power (watts x10) when present, ignore everything else.
    for (const [instance, value] of Object.entries(byInstance)) {
      if (/^(power|watt|electric)/i.test(instance) && instance !== 'powerSwitch' && num(value) !== null) {
        st.cur_power = Math.round(value * 10);
        break;
      }
    }
    return { online, status: st };
  }
  const st = { switch_led: on, work_mode: 'white' };
  const brightness = num(byInstance.brightness);
  if (brightness !== null) st.bright_value_v2 = clamp(Math.round(brightness * 10), 10, 1000);
  const kelvin = num(byInstance.colorTemperatureK);
  if (kelvin !== null && kelvin > 0) {
    st.temp_value_v2 = clamp(Math.round(((kelvin - 2700) / 3800) * 1000), 0, 1000);
  }
  const rgb = num(byInstance.colorRgb);
  if (rgb !== null) {
    const hsv = rgbToHsv(rgb);
    st.colour_data_v2 = { h: hsv.h, s: hsv.s, v: st.bright_value_v2 || hsv.v || 1000 };
    if (hsv.s > 10) st.work_mode = 'colour';
  }
  return { online, status: st };
}

async function listDevices(creds) {
  const json = await request(creds, 'GET', '/user/devices');
  const list = Array.isArray(json.data) ? json.data : [];
  const devices = list.filter((d) => d && d.sku && d.device);
  return Promise.all(devices.map(async (d) => {
    const { kind, category, supported } = classify(d);
    const base = {
      id: PREFIX + encodeRawId(String(d.sku), String(d.device)),
      name: d.deviceName || ('Govee ' + d.sku),
      category,
      product: 'Govee ' + d.sku,
      online: true,
      supported,
      kind,
      status: {}
    };
    if (!supported) return base;
    try {
      const state = await request(creds, 'POST', '/device/state', {
        requestId: crypto.randomUUID(),
        payload: { sku: d.sku, device: d.device }
      });
      const caps = state.payload && Array.isArray(state.payload.capabilities)
        ? state.payload.capabilities : [];
      const mapped = statusOf(kind, caps);
      base.online = mapped.online;
      base.status = mapped.status;
    } catch (e) {
      if (e instanceof TuyaError && e.status === 401) throw e;
      // One device failing its state query (offline, rate limit) should not
      // hide the whole account; keep it listed with an empty status.
      base.online = false;
    }
    return base;
  }));
}

async function command(creds, rawId, commands) {
  const { sku, device } = decodeRawId(rawId);
  const caps = [];
  for (const c of commands || []) {
    if (!c) continue;
    if (/^switch(_led|_1)?$/.test(c.code) && typeof c.value === 'boolean') {
      caps.push({ type: 'devices.capabilities.on_off', instance: 'powerSwitch', value: c.value ? 1 : 0 });
    } else if (/^bright_value(_v2)?$/.test(c.code) && num(c.value) !== null) {
      caps.push({
        type: 'devices.capabilities.range', instance: 'brightness',
        value: clamp(Math.round(c.value / 10), 1, 100)
      });
    } else if (/^temp_value(_v2)?$/.test(c.code) && num(c.value) !== null) {
      caps.push({
        type: 'devices.capabilities.color_setting', instance: 'colorTemperatureK',
        value: Math.round(2700 + (clamp(c.value, 0, 1000) / 1000) * 3800)
      });
    } else if (/^colour_data(_v2)?$/.test(c.code) && c.value && typeof c.value === 'object') {
      caps.push({
        type: 'devices.capabilities.color_setting', instance: 'colorRgb',
        value: hsvToRgb(c.value.h, c.value.s, c.value.v)
      });
    }
  }
  if (!caps.length) {
    throw new TuyaError("That command isn't supported for Govee devices.", 'bad_request', 400);
  }
  // One capability per control request; send sequentially to stay gentle on
  // Govee's per-device rate limit.
  for (const capability of caps) {
    await request(creds, 'POST', '/device/control', {
      requestId: crypto.randomUUID(),
      payload: { sku, device, capability }
    });
  }
  return true;
}

module.exports = {
  id: 'govee',
  name: 'Govee',
  prefix: PREFIX,
  fields: [{
    key: 'apiKey',
    label: 'Govee API key',
    type: 'password',
    required: true,
    hint: 'In the Govee Home app: Settings → About Us → Apply for API Key. Govee emails the key to you.'
  }],
  env: { apiKey: 'GOVEE_API_KEY' },
  note: 'Link your Govee account with an API key to control its lights and plugs here. Applying for a new key in the Govee Home app invalidates the previous one.',
  labelOf: () => 'API key linked',
  listDevices,
  command
};
