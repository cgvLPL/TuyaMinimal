// tado° zones via the my.tado.com v2 API, per household.
//
// Auth: tado removed the OAuth password grant on 21 March 2025; the
// supported path for hobbyist/API access is the OAuth2 device-code flow
// against login.tado.com with tado's public client_id and scope
// offline_access, yielding a refresh token. A simple settings form cannot
// run that interactive flow itself, so the user runs the first step with
// curl (see the module note), approves in a browser, and pastes either the
// device_code (exchanged here, once) or a refresh token they obtained.
// Access tokens live ~10 minutes; refreshes rotate the refresh token, so
// the new pair is persisted through saveCreds whenever it changes.
//
// Devices are zones (heating / air conditioning / hot water) across every
// home on the account. Control is a manual overlay (PUT .../overlay with
// termination MANUAL), i.e. it holds until changed again in tado or here;
// it does not resume the schedule by itself.
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

const CLIENT_ID = '1bb50063-6b0c-4d11-bd99-387f4a91cc46'; // tado's public device-flow client
const TOKEN_URL = 'https://login.tado.com/oauth2/token';
const API = 'https://my.tado.com/api/v2';
const TIMEOUT_MS = 10000;

const tokenCache = new Map(); // creds hash -> {accessToken, refreshToken, expiresAt}
const tokenPending = new Map(); // creds hash -> Promise, so parallel calls share one refresh
const credsHash = (c) => crypto.createHash('sha256')
  .update([c.refreshToken || '', c.deviceCode || ''].join('|')).digest('hex');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

async function http(method, url, { headers, body, form } = {}) {
  let res;
  try {
    res = await globalThis.fetch(url, {
      method,
      headers: Object.assign(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {},
        body !== undefined ? { 'Content-Type': 'application/json' } : {}, headers || {}),
      body: form ? new URLSearchParams(form).toString()
        : (body !== undefined ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (e) {
    throw new TuyaError('Could not reach tado (' + (e && e.message ? e.message : 'network error') + ').', 'tado_unreachable', 502);
  }
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* empty/non-JSON body */ }
  return { status: res.status, json };
}

async function tokenRequest(form, what) {
  const r = await http('POST', TOKEN_URL, { form: Object.assign({ client_id: CLIENT_ID }, form) });
  if (r.status !== 200 || !r.json || !r.json.access_token) {
    const detail = (r.json && (r.json.error_description || r.json.error)) || ('HTTP ' + r.status);
    throw new TuyaError('tado rejected the ' + what + ' (' + detail + '). Device codes expire in about 5 minutes and refresh tokens rotate — run the device-code steps in the setup note again for a fresh one.', 'tado_unauthorized', 401);
  }
  return r.json;
}

// Resolve a usable access token, exchanging a pasted device_code once or
// refreshing (and persisting the rotated refresh token) as needed.
function accessToken(creds, saveCreds) {
  const key = credsHash(creds || {});
  if (!tokenPending.has(key)) {
    tokenPending.set(key, accessTokenInner(creds, saveCreds)
      .finally(() => tokenPending.delete(key)));
  }
  return tokenPending.get(key);
}
async function accessTokenInner(creds, saveCreds) {
  const c = creds || {};
  if (!c.refreshToken && !c.deviceCode && !c.accessToken) {
    throw new TuyaError('tado needs a refresh token (or a fresh device code): tado removed password login in March 2025, so follow the device-code steps in the setup note.', 'tado_not_configured', 401);
  }
  const key = credsHash(c);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 30000) return cached.accessToken;
  if (c.accessToken && Number(c.accessExpiresAt) > Date.now() + 30000) return c.accessToken;

  let tok;
  if (c.refreshToken) {
    tok = await tokenRequest({ grant_type: 'refresh_token', refresh_token: c.refreshToken }, 'refresh token');
  } else {
    tok = await tokenRequest({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: c.deviceCode
    }, 'device code');
  }
  const entry = {
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token || c.refreshToken || '',
    expiresAt: Date.now() + (Number(tok.expires_in) || 600) * 1000
  };
  tokenCache.set(key, entry);
  if (typeof saveCreds === 'function' &&
      (entry.refreshToken !== (c.refreshToken || '') || c.deviceCode)) {
    // Persist the rotated refresh token; the device code is spent.
    await saveCreds(Object.assign({}, c, {
      refreshToken: entry.refreshToken,
      accessToken: entry.accessToken,
      accessExpiresAt: entry.expiresAt,
      deviceCode: ''
    }));
  }
  return entry.accessToken;
}

async function api(creds, saveCreds, method, path, body) {
  const token = await accessToken(creds, saveCreds);
  const r = await http(method, API + path, {
    headers: { Authorization: 'Bearer ' + token }, body
  });
  if (r.status === 401 || r.status === 403) {
    tokenCache.delete(credsHash(creds || {}));
    throw new TuyaError('tado rejected the access token. Run the device-code steps in the setup note again for a fresh refresh token.', 'tado_unauthorized', 401);
  }
  if (r.status >= 400) {
    const detail = r.json && r.json.errors && r.json.errors[0] &&
      (r.json.errors[0].title || r.json.errors[0].code);
    throw new TuyaError('tado request failed (HTTP ' + r.status + (detail ? ': ' + detail : '') + ').', 'tado_error', 502);
  }
  return r.json;
}

const AC_MODES = { cool: 'COOL', heat: 'HEAT', dry: 'DRY', fan: 'FAN', auto: 'AUTO' };
const AC_MODE_IN = {
  cool: 'COOL', cold: 'COOL', heat: 'HEAT', hot: 'HEAT',
  dry: 'DRY', fan: 'FAN', wind: 'FAN', auto: 'AUTO'
};

function zoneStatus(zone, state) {
  const setting = (state && state.setting) || {};
  const sensors = (state && state.sensorDataPoints) || {};
  const out = { switch: setting.power === 'ON' };
  if (setting.temperature && num(setting.temperature.celsius) !== null) {
    out.temp_set = setting.temperature.celsius;
  }
  if (sensors.insideTemperature && num(sensors.insideTemperature.celsius) !== null) {
    out.temp_current = sensors.insideTemperature.celsius;
  }
  if (zone.type === 'AIR_CONDITIONING') out.mode = AC_MODES[setting.mode] || 'cool';
  else if (zone.type === 'HEATING') out.mode = 'heat';
  return out;
}

async function listDevices(creds, saveCreds) {
  const me = await api(creds, saveCreds, 'GET', '/me');
  let homes = (me && Array.isArray(me.homes)) ? me.homes : [];
  const wanted = creds && creds.homeId ? String(creds.homeId) : '';
  if (wanted) homes = homes.filter((h) => String(h.id) === wanted);
  if (!homes.length) {
    throw new TuyaError(wanted
      ? 'That tado Home ID is not on this account. Clear it to auto-detect.'
      : 'No tado home found on this account.', 'tado_no_home', 401);
  }
  const out = [];
  for (const home of homes) {
    const zones = await api(creds, saveCreds, 'GET', '/homes/' + home.id + '/zones');
    for (const zone of Array.isArray(zones) ? zones : []) {
      let state = null;
      try {
        state = await api(creds, saveCreds, 'GET',
          '/homes/' + home.id + '/zones/' + zone.id + '/state');
      } catch (e) { state = null; }
      const devices = Array.isArray(zone.devices) ? zone.devices : [];
      const online = !devices.length ||
        devices.some((d) => d && d.connectionState && d.connectionState.value === 'ONLINE');
      out.push({
        id: 'td-h' + home.id + 'z' + zone.id,
        name: zone.name || ('tado zone ' + zone.id),
        category: 'kt',
        product: 'tado ' + String(zone.type || 'zone').toLowerCase().replace(/_/g, ' '),
        online,
        // Hot-water zones are listed for visibility; overlay control here
        // covers heating and air conditioning only.
        supported: zone.type === 'HEATING' || zone.type === 'AIR_CONDITIONING',
        kind: zone.type === 'AIR_CONDITIONING' ? 'ac' : 'thermostat',
        status: zoneStatus(zone, state)
      });
    }
  }
  return out;
}

async function command(creds, rawId, commands, saveCreds) {
  const m = /^h(\d{1,15})z(\d{1,10})$/.exec(String(rawId || ''));
  if (!m) throw new TuyaError('Unknown tado zone.', 'bad_request', 400);
  let power = null, tempSet = null, mode = null;
  for (const c of commands || []) {
    if (!c) continue;
    if (/^switch(_\d+)?$/.test(c.code) && typeof c.value === 'boolean') power = c.value;
    else if (c.code === 'temp_set' && num(c.value) !== null) tempSet = c.value;
    else if (c.code === 'mode' && typeof c.value === 'string') mode = c.value.toLowerCase();
  }
  if (power === null && tempSet === null && mode === null) {
    throw new TuyaError('That command does not apply to a tado zone.', 'bad_request', 400);
  }
  // Read the current setting so type/mode/temperature we were not asked to
  // change are preserved in the overlay.
  const state = await api(creds, saveCreds, 'GET',
    '/homes/' + m[1] + '/zones/' + m[2] + '/state');
  const cur = (state && state.setting) || {};
  const type = cur.type || 'HEATING';
  if (type !== 'HEATING' && type !== 'AIR_CONDITIONING') {
    throw new TuyaError('tado ' + String(type).toLowerCase().replace(/_/g, ' ') +
      ' zones cannot be controlled here.', 'bad_request', 400);
  }
  if (mode !== null && type === 'HEATING' && mode !== 'heat') {
    throw new TuyaError('A tado heating zone only supports mode "heat".', 'bad_request', 400);
  }
  if (mode !== null && type === 'AIR_CONDITIONING' && !AC_MODE_IN[mode]) {
    throw new TuyaError('tado air conditioning does not support mode "' + mode + '".', 'bad_request', 400);
  }
  const on = power !== null ? power : true; // temp/mode change implies on
  const setting = { type, power: on ? 'ON' : 'OFF' };
  if (on) {
    const temp = tempSet !== null ? tempSet
      : (cur.temperature && num(cur.temperature.celsius) !== null
        ? cur.temperature.celsius
        : (type === 'AIR_CONDITIONING' ? 24 : 21));
    setting.temperature = { celsius: Math.round(temp * 2) / 2 };
    if (type === 'AIR_CONDITIONING') {
      setting.mode = mode !== null ? AC_MODE_IN[mode] : (cur.mode || 'COOL');
      // Preserve fan/swing choices already on the zone when tado reports them.
      for (const k of ['fanLevel', 'verticalSwing', 'horizontalSwing', 'light']) {
        if (cur[k] !== undefined) setting[k] = cur[k];
      }
    }
  }
  await api(creds, saveCreds, 'PUT',
    '/homes/' + m[1] + '/zones/' + m[2] + '/overlay',
    { setting, termination: { type: 'MANUAL' } });
  return true;
}

module.exports = {
  id: 'tado',
  name: 'tado°',
  prefix: 'td-',
  fields: [
    { key: 'deviceCode', label: 'Device code (one-time)', type: 'password', required: false, help: 'From the curl step in the note; approve in the browser first, then paste it here within ~5 minutes. Exchanged once for a refresh token.' },
    { key: 'refreshToken', label: 'Refresh token (instead of a device code)', type: 'password', required: false, help: 'Only if you already obtained one via the device-code flow. It rotates on refresh and is re-saved automatically.' },
    { key: 'homeId', label: 'Home ID (optional)', type: 'text', required: false, help: 'Leave blank to import zones from every home on the account.' }
  ],
  env: {
    deviceCode: 'TADO_DEVICE_CODE',
    refreshToken: 'TADO_REFRESH_TOKEN',
    homeId: 'TADO_HOME_ID'
  },
  note: 'tado removed email/password API login on 21 March 2025; the supported route is a one-time device-code approval. 1) Run: curl -s -X POST https://login.tado.com/oauth2/device_authorize -d client_id=1bb50063-6b0c-4d11-bd99-387f4a91cc46 -d scope=offline_access  2) Open the verification_uri_complete URL it returns, sign in to tado and approve. 3) Immediately paste the device_code value from step 1 into "Device code" here and save (it expires in about 5 minutes); TuyaMinimal exchanges it for a refresh token and keeps the rotating token saved. Alternatively complete the flow yourself against https://login.tado.com/oauth2/token (grant_type=urn:ietf:params:oauth:grant-type:device_code) and paste the refresh_token. Zones from all homes appear as thermostats/AC; changes are manual overlays that hold until changed again (they do not resume the tado schedule). If the refresh token ever expires (long inactivity), repeat these steps.',
  labelOf: (c) => (c && c.homeId ? 'tado home ' + c.homeId : 'tado account'),
  listDevices,
  command
};
