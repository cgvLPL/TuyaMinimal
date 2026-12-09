// LIFX service client (official LIFX HTTP API).
// Docs: https://api.developer.lifx.com/reference/authentication
//       https://api.developer.lifx.com/reference/set-state
//       https://api.developer.lifx.com/reference/colors
//       https://api.developer.lifx.com/reference/rate-limits
// Auth: personal access token generated in LIFX account/cloud settings,
// sent as `Authorization: Bearer <token>` (bad tokens get HTTP 401).
// Endpoints:
//   GET https://api.lifx.com/v1/lights/all
//   PUT https://api.lifx.com/v1/lights/id:<id>/state
// Rate limit: 120 requests per 60-second window per token (HTTP 429 beyond).
const { TuyaError } = require('./tuya');

const BASE = 'https://api.lifx.com/v1';
const PREFIX = 'lx-';

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function tokenOf(creds) {
  const token = creds && typeof creds.token === 'string' ? creds.token.trim()
    : creds && typeof creds.apiKey === 'string' ? creds.apiKey.trim() : '';
  if (!token) throw new TuyaError('Enter your LIFX token first.', 'unauthorized', 401);
  return token;
}

async function request(creds, method, path, body) {
  let res;
  try {
    res = await globalThis.fetch(BASE + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + tokenOf(creds),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    if (e instanceof TuyaError) throw e;
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new TuyaError('LIFX took too long to answer. Try again in a moment.', 'timeout', 504);
    }
    throw new TuyaError('Could not reach LIFX. Check your connection and try again.', 'network', 502);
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
  if (status === 401 || status === 403) {
    throw new TuyaError('That LIFX token looks wrong. Check it and try again.', 'unauthorized', 401);
  }
  if (status === 429) {
    throw new TuyaError('LIFX is rate-limiting requests right now. Wait a moment and try again.', 'rate_limited', 429);
  }
  // Set-state answers 207 Multi-Status with per-light results.
  if (status === 207) return json || {};
  if (status < 200 || status >= 300) {
    const msg = json && (json.error || json.message);
    throw new TuyaError(
      'LIFX could not complete that request' + (msg ? ': ' + String(msg).slice(0, 120) : ' (HTTP ' + status + ')') + '.',
      'bad_response', 502);
  }
  return json;
}

// LIFX ids are short hex strings; encode anything unexpected as base64url.
function encodeRawId(id) {
  return /^[A-Za-z0-9_-]{1,60}$/.test(id)
    ? id
    : 'b64-' + Buffer.from(id, 'utf8').toString('base64url');
}
function decodeRawId(rawId) {
  const s = String(rawId || '');
  if (s.startsWith('b64-')) return Buffer.from(s.slice(4), 'base64url').toString('utf8');
  if (!s) throw new TuyaError('That LIFX device id is not recognised.', 'bad_request', 400);
  return s;
}

function statusOf(light) {
  const color = light.color && typeof light.color === 'object' ? light.color : {};
  const brightness = num(light.brightness);
  const bright = brightness === null ? 1000 : clamp(Math.round(brightness * 1000), 10, 1000);
  const saturation = num(color.saturation);
  const kelvin = num(color.kelvin);
  const st = {
    switch_led: light.power === 'on',
    work_mode: saturation !== null && saturation > 0.01 ? 'colour' : 'white',
    bright_value_v2: bright,
    colour_data_v2: {
      h: clamp(Math.round(num(color.hue) || 0), 0, 360),
      s: clamp(Math.round((saturation || 0) * 1000), 0, 1000),
      v: bright
    }
  };
  if (kelvin !== null && kelvin > 0) {
    st.temp_value_v2 = clamp(Math.round(((kelvin - 2700) / 3800) * 1000), 0, 1000);
  }
  return st;
}

async function listDevices(creds) {
  const json = await request(creds, 'GET', '/lights/all');
  const list = Array.isArray(json) ? json : [];
  return list.filter((l) => l && l.id).map((l) => ({
    id: PREFIX + encodeRawId(String(l.id)),
    name: l.label || 'LIFX light',
    category: 'dj',
    product: (l.product && l.product.name) || 'LIFX light',
    online: l.connected !== false,
    supported: true,
    kind: 'light',
    status: statusOf(l)
  }));
}

async function command(creds, rawId, commands) {
  const id = decodeRawId(rawId);
  const body = {};
  for (const c of commands || []) {
    if (!c) continue;
    if (/^switch(_led|_1)?$/.test(c.code) && typeof c.value === 'boolean') {
      body.power = c.value ? 'on' : 'off';
    } else if (/^bright_value(_v2)?$/.test(c.code) && num(c.value) !== null) {
      body.brightness = clamp(c.value, 10, 1000) / 1000;
    } else if (/^temp_value(_v2)?$/.test(c.code) && num(c.value) !== null) {
      // A kelvin colour also zeroes saturation, i.e. switches to white mode.
      body.color = 'kelvin:' + Math.round(2700 + (clamp(c.value, 0, 1000) / 1000) * 3800);
    } else if (/^colour_data(_v2)?$/.test(c.code) && c.value && typeof c.value === 'object') {
      const h = clamp(Math.round(num(c.value.h) || 0), 0, 360);
      const s = clamp(num(c.value.s) || 0, 0, 1000) / 1000;
      body.color = 'hue:' + h + ' saturation:' + s;
      if (body.brightness === undefined && num(c.value.v) !== null) {
        body.brightness = clamp(c.value.v, 10, 1000) / 1000;
      }
    }
  }
  if (!Object.keys(body).length) {
    throw new TuyaError("That command isn't supported for LIFX devices.", 'bad_request', 400);
  }
  const json = await request(creds, 'PUT', '/lights/id:' + encodeURIComponent(id) + '/state', body);
  // 207 results: [{id, label, status: 'ok'|'timed_out'|'offline'}]
  const results = json && Array.isArray(json.results) ? json.results : null;
  if (results && results.length && results.every((r) => r && r.status && r.status !== 'ok')) {
    throw new TuyaError('That LIFX light did not respond. It may be offline.', 'bad_response', 502);
  }
  return true;
}

module.exports = {
  id: 'lifx',
  name: 'LIFX',
  prefix: PREFIX,
  fields: [{
    key: 'token',
    label: 'LIFX token',
    type: 'password',
    required: true,
    hint: 'Generate a personal access token in your LIFX account settings at cloud.lifx.com, then paste it here.'
  }],
  env: { token: 'LIFX_TOKEN' },
  note: 'Link your LIFX account with a personal access token to control its lights here. The token gives full control of your lights, so keep it private.',
  labelOf: () => 'Token linked',
  listDevices,
  command
};
