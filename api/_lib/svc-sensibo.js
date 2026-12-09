// Sensibo service client (official Sensibo API v2).
// Docs: https://support.sensibo.com/api/
// Auth: API key generated in account settings (home.sensibo.com/me/api),
// sent as the `apiKey` query parameter (the X-Api-Key header is also
// accepted by Sensibo and takes precedence when both are present).
// Endpoints:
//   GET  https://home.sensibo.com/api/v2/users/me/pods?fields=...
//   GET  https://home.sensibo.com/api/v2/pods/<id>?fields=acState
//   POST https://home.sensibo.com/api/v2/pods/<id>/acStates  {acState:{...}}
// Rate limiting: HTTP 429 when exceeded; Sensibo asks clients to send
// Accept-Encoding: gzip for a higher limit and to avoid fast polling of the
// pods endpoints (an SSE event stream exists for live updates).
const { TuyaError } = require('./tuya');

const BASE = 'https://home.sensibo.com/api/v2';
const PREFIX = 'se-';

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Tuya mode names <-> Sensibo mode names.
const TO_SENSIBO_MODE = { cold: 'cool', cool: 'cool', heat: 'heat', dry: 'dry', fan: 'fan', auto: 'auto' };
const TO_TUYA_MODE = { cool: 'cold', heat: 'heat', dry: 'dry', fan: 'fan', auto: 'auto' };

function apiKeyOf(creds) {
  const key = creds && typeof creds.apiKey === 'string' ? creds.apiKey.trim() : '';
  if (!key) throw new TuyaError('Enter your Sensibo API key first.', 'unauthorized', 401);
  return key;
}

async function request(creds, method, path, body) {
  const sep = path.includes('?') ? '&' : '?';
  const url = BASE + path + sep + 'apiKey=' + encodeURIComponent(apiKeyOf(creds));
  let res;
  try {
    res = await globalThis.fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Accept-Encoding': 'gzip'
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    if (e instanceof TuyaError) throw e;
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new TuyaError('Sensibo took too long to answer. Try again in a moment.', 'timeout', 504);
    }
    throw new TuyaError('Could not reach Sensibo. Check your connection and try again.', 'network', 502);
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
    throw new TuyaError('That Sensibo API key looks wrong. Check it and try again.', 'unauthorized', 401);
  }
  if (status === 429) {
    throw new TuyaError('Sensibo is rate-limiting requests right now. Wait a moment and try again.', 'rate_limited', 429);
  }
  if (status < 200 || status >= 300 || (json && json.status && json.status !== 'success')) {
    const msg = json && (json.message || json.error);
    throw new TuyaError(
      'Sensibo could not complete that request' + (msg ? ': ' + String(msg).slice(0, 120) : ' (HTTP ' + status + ')') + '.',
      'bad_response', 502);
  }
  return json || {};
}

// Pod ids are short alphanumeric strings; encode anything else as base64url.
function encodeRawId(id) {
  return /^[A-Za-z0-9_-]{1,60}$/.test(id)
    ? id
    : 'b64-' + Buffer.from(id, 'utf8').toString('base64url');
}
function decodeRawId(rawId) {
  const s = String(rawId || '');
  if (s.startsWith('b64-')) return Buffer.from(s.slice(4), 'base64url').toString('utf8');
  if (!s) throw new TuyaError('That Sensibo device id is not recognised.', 'bad_request', 400);
  return s;
}

const toCelsius = (value, unit) => (unit === 'F' ? ((value - 32) * 5) / 9 : value);

function statusOf(pod) {
  const ac = pod.acState && typeof pod.acState === 'object' ? pod.acState : {};
  const unit = ac.temperatureUnit || pod.temperatureUnit || 'C';
  const st = { switch: !!ac.on };
  if (num(ac.targetTemperature) !== null) {
    st.temp_set = Math.round(toCelsius(ac.targetTemperature, unit));
  }
  if (ac.mode && TO_TUYA_MODE[ac.mode]) st.mode = TO_TUYA_MODE[ac.mode];
  const measurements = pod.measurements && typeof pod.measurements === 'object'
    ? pod.measurements : null;
  if (measurements && num(measurements.temperature) !== null) {
    // Measurements are reported in Celsius; only convert implausible values
    // on Fahrenheit pods, in case a firmware reports them in °F.
    const t = measurements.temperature;
    st.temp_current = Math.round((unit === 'F' && t > 45 ? toCelsius(t, 'F') : t) * 10) / 10;
  }
  return st;
}

async function listDevices(creds) {
  const json = await request(
    creds, 'GET',
    '/users/me/pods?fields=id,room,acState,measurements,connectionStatus,productModel,temperatureUnit');
  const list = Array.isArray(json.result) ? json.result : Array.isArray(json) ? json : [];
  return list.filter((p) => p && p.id).map((p) => ({
    id: PREFIX + encodeRawId(String(p.id)),
    name: (p.room && p.room.name) || 'Sensibo AC',
    category: 'kt',
    product: 'Sensibo' + (p.productModel ? ' ' + p.productModel : ''),
    online: !(p.connectionStatus && p.connectionStatus.isAlive === false),
    supported: true,
    kind: 'ac',
    status: statusOf(p)
  }));
}

async function command(creds, rawId, commands) {
  const id = decodeRawId(rawId);
  const patch = {};
  let explicitSwitch = false;
  for (const c of commands || []) {
    if (!c) continue;
    if (/^switch(_led|_1)?$/.test(c.code) && typeof c.value === 'boolean') {
      patch.on = c.value;
      explicitSwitch = true;
    } else if (c.code === 'temp_set' && num(c.value) !== null) {
      patch.targetTemperatureC = clamp(Math.round(c.value), 16, 30);
    } else if (c.code === 'mode' && typeof c.value === 'string' && TO_SENSIBO_MODE[c.value]) {
      patch.mode = TO_SENSIBO_MODE[c.value];
    }
  }
  if (!Object.keys(patch).length) {
    throw new TuyaError("That command isn't supported for Sensibo devices.", 'bad_request', 400);
  }
  // Changing temperature/mode implies turning the AC on, unless the same
  // command batch explicitly switches it off.
  if (!explicitSwitch && (patch.targetTemperatureC !== undefined || patch.mode)) patch.on = true;

  // Read the current acState first so the POST can carry the full state
  // (on/mode/fanLevel/targetTemperature/...), preserving fan level, swing
  // and the pod's temperature unit instead of resetting them.
  let current = {};
  try {
    const json = await request(creds, 'GET', '/pods/' + encodeURIComponent(id) + '?fields=acState,temperatureUnit');
    const pod = json.result && typeof json.result === 'object' ? json.result : json;
    if (pod && pod.acState && typeof pod.acState === 'object') current = pod.acState;
    if (!current.temperatureUnit && pod && pod.temperatureUnit) {
      current = { ...current, temperatureUnit: pod.temperatureUnit };
    }
  } catch (e) {
    if (e instanceof TuyaError && (e.status === 401 || e.status === 429)) throw e;
    // Fall through with a partial state; Sensibo accepts partial acState.
  }
  const unit = current.temperatureUnit || 'C';
  const acState = { ...current };
  delete acState.timestamp;
  if (patch.on !== undefined) acState.on = patch.on;
  if (patch.mode) acState.mode = patch.mode;
  if (patch.targetTemperatureC !== undefined) {
    acState.targetTemperature = unit === 'F'
      ? clamp(Math.round((patch.targetTemperatureC * 9) / 5 + 32), 61, 86)
      : patch.targetTemperatureC;
  }
  acState.temperatureUnit = unit;
  await request(creds, 'POST', '/pods/' + encodeURIComponent(id) + '/acStates', { acState });
  return true;
}

module.exports = {
  id: 'sensibo',
  name: 'Sensibo',
  prefix: PREFIX,
  fields: [{
    key: 'apiKey',
    label: 'Sensibo API key',
    type: 'password',
    required: true,
    hint: 'Create an API key in your Sensibo account settings at home.sensibo.com/me/api, then paste it here.'
  }],
  env: { apiKey: 'SENSIBO_API_KEY' },
  note: 'Link your Sensibo account with an API key to control your air conditioners here. The key gives full control of your account, so keep it private.',
  labelOf: () => 'API key linked',
  listDevices,
  command
};
