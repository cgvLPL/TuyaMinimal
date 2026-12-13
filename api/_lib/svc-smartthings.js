// SmartThings service client (REST API v1) for TuyaMinimal.
// Auth, two ways per household:
//  1. OAuth (2.96.02): the household uses its own SmartThings API
//     Access/OAuth app with scopes r:devices:* w:devices:* x:devices:* and
//     a redirect URI, approves it in the browser, and pastes the one-time
//     NOTE (verified 2026-12-10): since 2026-11-04 creating such an app
//     (console or CLI `smartthings smartapps:create`) requires a paid
//     SmartThings API plan — Developer Plan US$4.99/month, only US, Korea,
//     Belgium, France, Germany, Italy, Netherlands, Spain, Sweden, UK
//     ("Country Not Supported" elsewhere); Business Plan usage-based, no
//     country limit (partners@smartthings.com). From 2026-12-15 API calls
//     without a plan are refused (402). OAuth fields remain for households
//     with a plan or an existing app; the PAT below is a short-term test.
//     authorization code here. We exchange it at
//     POST https://api.smartthings.com/oauth/token (HTTP Basic
//     clientId:clientSecret, form grant_type=authorization_code) for an
//     access token (~24 h) + single-use rotating refresh token, persist
//     both encrypted via saveCreds, and auto-refresh (proactively before
//     expiry, reactively once on 401). Refresh tokens expire after ~29 days
//     unused, so a household that never opens the app for a month must
//     re-authorize. Docs: developer.smartthings.com/docs/service-
//     integrations/oauth and .../token-management.
//  2. Personal access token (legacy alternative): Bearer token from
//     account.smartthings.com/tokens. PATs created after 2024-12-30 expire
//     after 24 hours and legacy PATs expire 2026-12-15 — short-term test
//     only, not a lasting link.
// Devices expose components (main, outlet1, ...), each with capabilities
// (switch, switchLevel, ...); status is GET /v1/devices/{id}/status ->
// components[comp][capability][attr].value, commands are
// POST /v1/devices/{id}/commands {commands:[{component, capability,
// command, arguments}]}. WiZ lights linked into SmartThings (WiZ app
// Settings -> Integrations -> SmartThings) arrive here as ordinary
// switch/switchLevel/colorControl/colorTemperature devices.
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

const HOST = 'https://api.smartthings.com';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function credsOf(creds) {
  const c = creds || {};
  const out = {
    token: String(c.token || '').trim(),
    clientId: String(c.clientId || '').trim(),
    clientSecret: String(c.clientSecret || '').trim(),
    authCode: String(c.authCode || '').trim(),
    redirectUri: String(c.redirectUri || '').trim(),
    refreshToken: String(c.refreshToken || '').trim(),
    accessToken: String(c.accessToken || '').trim(),
    accessExpiresAt: Number(c.accessExpiresAt) || 0,
    installedAppId: String(c.installedAppId || '').trim()
  };
  if (out.clientId || out.clientSecret || out.authCode || out.refreshToken) {
    if (!out.clientId || !out.clientSecret) {
      throw new TuyaError('SmartThings OAuth needs both your app Client ID and Client Secret (or use a personal access token instead).', 'not_linked', 401);
    }
    if (!out.authCode && !out.refreshToken && !out.accessToken) {
      throw new TuyaError('SmartThings OAuth needs an authorization code: approve your app in the browser (see the setup note) and paste the code from the redirect URL — codes expire in about a minute, so have this form ready first.', 'not_linked', 401);
    }
    out.oauth = true;
    return out;
  }
  if (!out.token) {
    throw new TuyaError('SmartThings is not linked. Add your OAuth app details (needs a paid SmartThings API plan) or a personal access token in Me > Other Services.', 'not_linked', 401);
  }
  return out;
}
const keyOf = (c) => crypto.createHash('sha256')
  .update(c.oauth ? [c.clientId, c.clientSecret, c.refreshToken, c.authCode].join('|') : c.token)
  .digest('hex');

// OAuth token cache, keyed by a hash of the credentials that produced it so
// households never share tokens on a warm serverless instance. Pending map
// dedupes parallel exchanges (refresh tokens are single-use: two parallel
// refreshes would invalidate each other).
const tokenCache = new Map(); // hash -> {accessToken, refreshToken, expiresAt}
const tokenPending = new Map();

async function tokenRequest(c, form) {
  let res;
  try {
    res = await globalThis.fetch(HOST + '/oauth/token', {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(c.clientId + ':' + c.clientSecret).toString('base64'),
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new TuyaError('SmartThings took too long to answer. Try again in a moment.', 'timeout', 504);
    }
    throw new TuyaError('Could not reach SmartThings.', 'network', 502);
  }
  let json = null;
  try { json = await res.json(); } catch (e) { /* handled below */ }
  if (!res.ok || !json || !json.access_token) {
    const detail = (json && (json.error_description || json.error)) || ('HTTP ' + res.status);
    throw new TuyaError('SmartThings rejected the OAuth credentials (' + detail + '). Check the Client ID/Secret and redirect URL, and use a fresh authorization code — codes expire in about a minute and can only be used once.', 'unauthorized', 401);
  }
  return json;
}

// Resolve a usable Bearer token: PAT as-is, or OAuth access token
// (exchanging/refreshing + persisting the rotated pair via saveCreds).
function bearerFor(creds, saveCreds, forceRefresh) {
  const c = credsOf(creds);
  if (!c.oauth) return Promise.resolve(c.token);
  const key = keyOf(c);
  if (!tokenPending.has(key)) {
    tokenPending.set(key, bearerInner(c, saveCreds, forceRefresh)
      .finally(() => tokenPending.delete(key)));
  }
  return tokenPending.get(key);
}
async function bearerInner(c, saveCreds, forceRefresh) {
  const key = keyOf(c);
  const cached = tokenCache.get(key);
  if (!forceRefresh && cached && cached.accessToken && cached.expiresAt > Date.now() + 60000) {
    return cached.accessToken;
  }
  if (!forceRefresh && c.accessToken && c.accessExpiresAt > Date.now() + 60000) {
    tokenCache.set(key, { accessToken: c.accessToken, refreshToken: c.refreshToken, expiresAt: c.accessExpiresAt });
    return c.accessToken;
  }
  const refreshToken = (cached && cached.refreshToken) || c.refreshToken;
  let tok;
  if (refreshToken) {
    tok = await tokenRequest(c, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: c.clientId });
  } else {
    const form = { grant_type: 'authorization_code', code: c.authCode, client_id: c.clientId };
    if (c.redirectUri) form.redirect_uri = c.redirectUri;
    tok = await tokenRequest(c, form);
  }
  const expiresAt = Date.now() + (Number(tok.expires_in) || 86399) * 1000;
  const next = {
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token || refreshToken,
    expiresAt
  };
  tokenCache.set(key, next);
  if (typeof saveCreds === 'function') {
    // Persist the rotated pair; the one-time code is spent.
    await saveCreds(Object.assign({}, c, {
      accessToken: next.accessToken, refreshToken: next.refreshToken,
      accessExpiresAt: expiresAt, authCode: '',
      installedAppId: tok.installed_app_id || c.installedAppId || ''
    }));
  }
  return next.accessToken;
}

async function call(creds, saveCreds, method, path, bodyObj, retried) {
  const c = credsOf(creds);
  // Pagination links come back as absolute URLs; only ever follow our host.
  const url = path.startsWith('https://') ? path : HOST + path;
  if (!url.startsWith(HOST + '/')) throw new TuyaError('SmartThings returned an unexpected link.', 'bad_response', 502);
  const bearer = await bearerFor(c, saveCreds, false);
  let res;
  try {
    res = await globalThis.fetch(url, {
      method,
      headers: { Authorization: 'Bearer ' + bearer, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: bodyObj === undefined ? undefined : JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new TuyaError('SmartThings took too long to answer. Try again in a moment.', 'timeout', 504);
    }
    throw new TuyaError('Could not reach SmartThings.', 'network', 502);
  }
  let json = null;
  try { json = await res.json(); } catch (e) { /* handled below */ }
  if (res.status === 401 || res.status === 403) {
    // OAuth access tokens live ~24 h; one forced refresh + retry covers a
    // token revoked/expired earlier than its recorded expiry.
    if (c.oauth && !retried) {
      tokenCache.delete(keyOf(c));
      await bearerFor(c, saveCreds, true);
      return call(c, saveCreds, method, path, bodyObj, true);
    }
    throw new TuyaError(c.oauth
      ? 'SmartThings rejected the OAuth sign-in — the refresh token may have expired (about 29 days unused). Approve your app again and paste a fresh authorization code.'
      : 'SmartThings rejected the token — it may have expired (new personal access tokens last 24 hours), or the account has no paid SmartThings API plan (required from 15 Dec 2026). Create a fresh token at account.smartthings.com/tokens to test, or link OAuth above if you have a plan.', 'unauthorized', 401);
  }
  if (res.status === 429) throw new TuyaError('SmartThings is rate-limiting requests. Try again in a moment.', 'rate_limited', 429);
  if (!res.ok || !json || typeof json !== 'object') {
    const msg = json && json.error && (json.error.message || json.error.code);
    throw new TuyaError('SmartThings returned an error' + (msg ? ': ' + msg : ' (HTTP ' + res.status + ')') + '.', 'bad_response', 502);
  }
  return json;
}

// Capability value from a status component: comp[cap][attr].value
function attr(comp, cap, name) {
  const a = comp && comp[cap] && comp[cap][name];
  return a && typeof a === 'object' && 'value' in a ? a.value : undefined;
}
function attrUnit(comp, cap, name) {
  const a = comp && comp[cap] && comp[cap][name];
  return a && typeof a === 'object' ? a.unit : undefined;
}
const kelvinToTempValue = (k) => Math.round(clamp((k - 2700) / 3800, 0, 1) * 1000); // 2700–6500 K
const tempValueToKelvin = (v) => Math.round(2700 + clamp(v, 0, 1000) / 1000 * 3800);
const toCelsius = (v, unit) => (unit === 'F' ? (v - 32) * 5 / 9 : v);

const AC_MODE_FROM_ST = { cool: 'cold', heat: 'hot', auto: 'auto', dry: 'wet', fanOnly: 'wind', wind: 'wind' };
const AC_MODE_TO_ST = { cold: 'cool', hot: 'heat', auto: 'auto', wet: 'dry', wind: 'fanOnly' };

// Decide what a device is from its capability set (main component first).
// Returns {kind, category, supported, caps:Set, switchComps:[componentIds]}.
function classify(device) {
  const comps = Array.isArray(device.components) ? device.components : [];
  const main = comps.find((c) => c.id === 'main') || comps[0] || { id: 'main', capabilities: [] };
  const capsOf = (c) => new Set((c.capabilities || []).map((x) => x && x.id).filter(Boolean));
  const caps = capsOf(main);
  const allCaps = new Set();
  comps.forEach((c) => capsOf(c).forEach((x) => allCaps.add(x)));
  // Components carrying a switch, main first then outlet1, outlet2, …
  const switchComps = comps
    .filter((c) => capsOf(c).has('switch'))
    .sort((a, b) => (a.id === 'main' ? -1 : b.id === 'main' ? 1 : a.id.localeCompare(b.id, undefined, { numeric: true })))
    .map((c) => c.id);
  const has = (...ids) => ids.some((id) => caps.has(id));
  let cls;
  if (has('lock')) cls = { kind: 'lock', category: 'ms', supported: true };
  else if (has('windowShade', 'windowShadeLevel', 'doorControl', 'garageDoorControl')) cls = { kind: 'cover', category: 'cl', supported: true };
  else if (has('thermostatMode', 'airConditionerMode', 'thermostatCoolingSetpoint', 'thermostatHeatingSetpoint')) cls = { kind: 'climate', category: 'kt', supported: true };
  else if (has('switchLevel', 'colorControl', 'colorTemperature')) cls = { kind: 'light', category: 'dj', supported: true };
  else if (switchComps.length) cls = { kind: 'plug', category: 'cz', supported: true };
  else if (has('contactSensor')) cls = { kind: 'sensor', category: 'mcs', supported: true };
  else if (has('temperatureMeasurement', 'relativeHumidityMeasurement')) cls = { kind: 'sensor', category: 'wsdcg', supported: true };
  else if (has('motionSensor')) cls = { kind: 'sensor', category: 'pir', supported: true };
  else if (has('powerMeter')) cls = { kind: 'plug', category: 'tdq', supported: true };
  else cls = { kind: 'generic', category: 'cz', supported: false };
  return Object.assign(cls, { caps, allCaps, mainId: main.id, switchComps });
}

function statusOf(cls, components) {
  const main = (components && components[cls.mainId]) || {};
  const st = {};
  const battery = num(attr(main, 'battery', 'battery'));
  const tempRaw = num(attr(main, 'temperatureMeasurement', 'temperature'));
  const tempC = tempRaw === null ? null : toCelsius(tempRaw, attrUnit(main, 'temperatureMeasurement', 'temperature'));
  const humidity = num(attr(main, 'relativeHumidityMeasurement', 'humidity'));
  const power = num(attr(main, 'powerMeter', 'power'));

  if (cls.category === 'dj') {
    const level = num(attr(main, 'switchLevel', 'level'));
    const sw = attr(main, 'switch', 'switch');
    st.switch_led = sw !== undefined ? sw === 'on' : level !== null && level > 0;
    if (level !== null) st.bright_value_v2 = clamp(Math.round(level * 10), 10, 1000);
    const kelvin = num(attr(main, 'colorTemperature', 'colorTemperature'));
    if (kelvin !== null && kelvin > 0) st.temp_value_v2 = kelvinToTempValue(kelvin);
    const hue = num(attr(main, 'colorControl', 'hue'));          // 0–100 (% of wheel)
    const sat = num(attr(main, 'colorControl', 'saturation'));   // 0–100
    if (hue !== null && sat !== null) {
      st.colour_data_v2 = {
        h: clamp(Math.round(hue * 3.6), 0, 360),
        s: clamp(Math.round(sat * 10), 0, 1000),
        v: level !== null ? clamp(Math.round(level * 10), 10, 1000) : 1000
      };
    }
    st.work_mode = st.colour_data_v2 && kelvin === null ? 'colour' : 'white';
  } else if (cls.category === 'cl') {
    const shadeLevel = num(attr(main, 'windowShadeLevel', 'shadeLevel'));
    const shade = attr(main, 'windowShade', 'windowShade');
    const door = attr(main, 'doorControl', 'door') ?? attr(main, 'garageDoorControl', 'door');
    if (shadeLevel !== null) {
      st.percent_state = clamp(Math.round(shadeLevel), 0, 100); st.percent_control = st.percent_state;
      if (shade === 'opening' || shade === 'closing') st.cover_state = shade;
      else if (shade === 'partially open') st.cover_state = shade;
    } else {
      // Binary cover (garage/door, or a shade with no level): no position
      // exists, so expose the open/close control the UI keys its buttons
      // and quick control off, marked binary so the client hides Stop
      // (garageDoorControl/doorControl have no stop/pause command) and
      // snaps drags to open/closed instead of faking a position.
      // SmartThings enums: door open|closed|opening|closing|unknown;
      // windowShade adds 'partially open'.
      const v = door !== undefined ? door : shade;
      st.cover_binary = true;
      st.cover_state = ['open', 'closed', 'opening', 'closing', 'partially open'].includes(v) ? v : 'unknown';
      st.control = (v === 'open' || v === 'opening') ? 'open' : (v === 'closed' || v === 'closing') ? 'close' : 'stop';
      if (v === 'open') { st.percent_state = 100; st.percent_control = 100; }
      else if (v === 'closed') { st.percent_state = 0; st.percent_control = 0; }
      else if (v === 'opening') st.percent_control = 100;
      else if (v === 'closing') st.percent_control = 0;
      // partially open / unknown: no honest percent — buttons still show
      // via `control`, status text comes from cover_state.
    }
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  } else if (cls.category === 'ms') {
    st.switch_1 = attr(main, 'lock', 'lock') === 'locked'; // true = locked
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  } else if (cls.category === 'kt') {
    const sw = attr(main, 'switch', 'switch');
    const modeRaw = attr(main, 'airConditionerMode', 'airConditionerMode') ?? attr(main, 'thermostatMode', 'thermostatMode');
    st.mode = AC_MODE_FROM_ST[modeRaw] || 'cold';
    st.switch = sw !== undefined ? sw === 'on' : modeRaw !== undefined && modeRaw !== 'off';
    const cool = num(attr(main, 'thermostatCoolingSetpoint', 'coolingSetpoint'));
    const heat = num(attr(main, 'thermostatHeatingSetpoint', 'heatingSetpoint'));
    const setRaw = st.mode === 'hot' && heat !== null ? heat : (cool !== null ? cool : heat);
    if (setRaw !== null) {
      const unit = attrUnit(main, cool !== null && setRaw === cool ? 'thermostatCoolingSetpoint' : 'thermostatHeatingSetpoint',
        cool !== null && setRaw === cool ? 'coolingSetpoint' : 'heatingSetpoint');
      st.temp_set = Math.round(toCelsius(setRaw, unit));
    }
    if (tempC !== null) st.temp_current = Math.round(tempC);
  } else if (cls.category === 'mcs') {
    st.doorcontact_state = attr(main, 'contactSensor', 'contact') === 'open';
    if (tempC !== null) st.va_temperature = Math.round(tempC * 10);
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  } else if (cls.category === 'wsdcg') {
    if (tempC !== null) st.va_temperature = Math.round(tempC * 10);
    if (humidity !== null) st.va_humidity = clamp(Math.round(humidity), 0, 100);
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  } else if (cls.category === 'pir') {
    st.pir = attr(main, 'motionSensor', 'motion') === 'active' ? 'pir' : 'none';
    if (tempC !== null) st.va_temperature = Math.round(tempC * 10);
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  } else if (cls.category === 'cz') {
    cls.switchComps.forEach((compId, i) => {
      st['switch_' + (i + 1)] = attr((components || {})[compId], 'switch', 'switch') === 'on';
    });
    if (power !== null) st.cur_power = Math.round(power * 10);
  } else if (cls.category === 'tdq') {
    if (power !== null) st.cur_power = Math.round(power * 10);
  }
  return st;
}

// Inventory cache so command() knows capabilities/components without
// re-listing. 30 s, keyed by a hash of the token.
const inventories = new Map();

async function listDevices(creds, saveCreds) {
  const c = credsOf(creds);
  const devices = [];
  let path = '/v1/devices';
  for (let page = 0; page < 10 && path; page++) {
    const body = await call(c, saveCreds, 'GET', path);
    if (Array.isArray(body.items)) devices.push(...body.items);
    path = body._links && body._links.next && body._links.next.href;
  }
  const entries = devices.filter((d) => d && /^[A-Za-z0-9_-]{1,60}$/.test(String(d.deviceId || '')));
  const byId = new Map();
  const out = new Array(entries.length);
  let next = 0;
  async function worker() {
    while (next < entries.length) {
      const i = next++;
      const d = entries[i];
      const cls = classify(d);
      byId.set(String(d.deviceId), cls);
      let online = true;
      let status = {};
      if (cls.supported) {
        try {
          const body = await call(c, saveCreds, 'GET', '/v1/devices/' + encodeURIComponent(d.deviceId) + '/status');
          status = statusOf(cls, body.components || {});
        } catch (err) {
          if (err instanceof TuyaError && err.status === 401) throw err;
          online = false; // one unreachable device must not sink the list
        }
      }
      out[i] = {
        id: 'st-' + d.deviceId,
        name: d.label || d.name || 'SmartThings device',
        category: cls.category,
        product: [d.manufacturerName, d.deviceTypeName].filter(Boolean).join(' ') || 'SmartThings',
        online,
        supported: cls.supported,
        kind: cls.kind,
        status
      };
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, entries.length || 1) }, worker));
  inventories.set(keyOf(c), { at: Date.now(), byId });
  return out;
}

async function command(creds, rawId, commands, saveCreds) {
  const c = credsOf(creds);
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(String(rawId || ''))) {
    throw new TuyaError('Unknown SmartThings device.', 'bad_request', 400);
  }
  let inv = inventories.get(keyOf(c));
  if (!inv || inv.at < Date.now() - 30000 || !inv.byId.has(String(rawId))) {
    await listDevices(c, saveCreds);
    inv = inventories.get(keyOf(c));
  }
  const cls = inv && inv.byId.get(String(rawId));
  if (!cls || !cls.supported) throw new TuyaError('That SmartThings device is not supported here.', 'bad_request', 400);

  const batch = [];
  const push = (component, capability, cmd, args) =>
    batch.push({ component, capability, command: cmd, arguments: args || [] });
  const main = cls.mainId;
  const has = (id) => cls.caps.has(id);
  let stopUnsupported = false;

  for (const cmd of commands || []) {
    if (!cmd || typeof cmd.code !== 'string') continue;
    const v = cmd.value;
    const switchMatch = cmd.code.match(/^switch_(\d+)$/);
    if (cls.category === 'ms' && cmd.code === 'switch_1' && typeof v === 'boolean') {
      push(main, 'lock', v ? 'lock' : 'unlock');
    } else if (cls.category === 'cz' && switchMatch && typeof v === 'boolean') {
      const comp = cls.switchComps[Number(switchMatch[1]) - 1];
      if (comp) push(comp, 'switch', v ? 'on' : 'off');
    } else if (cls.category === 'dj' && cmd.code === 'switch_led' && typeof v === 'boolean') {
      if (has('switch')) push(main, 'switch', v ? 'on' : 'off');
      else if (has('switchLevel')) push(main, 'switchLevel', 'setLevel', [v ? 100 : 0]);
    } else if (cls.category === 'dj' && /^bright_value(_v2)?$/.test(cmd.code) && typeof v === 'number' && has('switchLevel')) {
      push(main, 'switchLevel', 'setLevel', [clamp(Math.round(v / 10), 0, 100)]);
    } else if (cls.category === 'dj' && /^temp_value(_v2)?$/.test(cmd.code) && typeof v === 'number' && has('colorTemperature')) {
      push(main, 'colorTemperature', 'setColorTemperature', [tempValueToKelvin(v)]);
    } else if (cls.category === 'dj' && /^colour_data(_v2)?$/.test(cmd.code) && v && typeof v === 'object' && has('colorControl')) {
      push(main, 'colorControl', 'setColor', [{
        hue: clamp(Math.round((num(v.h) || 0) / 3.6), 0, 100),
        saturation: clamp(Math.round((num(v.s) || 0) / 10), 0, 100)
      }]);
      if (typeof v.v === 'number' && has('switchLevel')) {
        push(main, 'switchLevel', 'setLevel', [clamp(Math.round(v.v / 10), 0, 100)]);
      }
    } else if (cls.category === 'cl' && cmd.code === 'percent_control' && typeof v === 'number') {
      if (has('windowShadeLevel')) {
        push(main, 'windowShadeLevel', 'setShadeLevel', [clamp(Math.round(v), 0, 100)]);
      } else if (has('windowShade') || has('doorControl') || has('garageDoorControl')) {
        // Binary cover: a dragged position can only mean open or closed.
        const cap = has('doorControl') ? 'doorControl' : has('garageDoorControl') ? 'garageDoorControl' : 'windowShade';
        push(main, cap, v >= 50 ? 'open' : 'close');
      }
    } else if (cls.category === 'cl' && cmd.code === 'control' && typeof v === 'string') {
      if (has('windowShade') && ['open', 'close', 'stop'].includes(v)) {
        push(main, 'windowShade', v === 'stop' ? 'pause' : v);
      } else if ((has('doorControl') || has('garageDoorControl')) && (v === 'open' || v === 'close')) {
        push(main, has('doorControl') ? 'doorControl' : 'garageDoorControl', v);
      } else if (v === 'stop' && (has('doorControl') || has('garageDoorControl'))) {
        // No stop/pause exists on doorControl/garageDoorControl — never
        // send an invalid command; fail honestly if nothing else applied.
        stopUnsupported = true;
      }
    } else if (cls.category === 'kt' && cmd.code === 'switch' && typeof v === 'boolean') {
      if (has('switch')) push(main, 'switch', v ? 'on' : 'off');
      else if (!v && has('thermostatMode')) push(main, 'thermostatMode', 'setThermostatMode', ['off']);
      else if (v && has('thermostatMode')) push(main, 'thermostatMode', 'setThermostatMode', ['cool']);
    } else if (cls.category === 'kt' && cmd.code === 'temp_set' && typeof v === 'number') {
      // Prefer the cooling setpoint; heating-only devices use theirs.
      if (has('thermostatCoolingSetpoint')) push(main, 'thermostatCoolingSetpoint', 'setCoolingSetpoint', [clamp(Math.round(v), 16, 30)]);
      else if (has('thermostatHeatingSetpoint')) push(main, 'thermostatHeatingSetpoint', 'setHeatingSetpoint', [clamp(Math.round(v), 16, 30)]);
    } else if (cls.category === 'kt' && cmd.code === 'mode' && AC_MODE_TO_ST[v]) {
      if (has('airConditionerMode')) push(main, 'airConditionerMode', 'setAirConditionerMode', [AC_MODE_TO_ST[v]]);
      else if (has('thermostatMode')) push(main, 'thermostatMode', 'setThermostatMode', [AC_MODE_TO_ST[v]]);
    }
    // work_mode alone and anything unknown: ignored.
  }
  if (!batch.length) throw new TuyaError(stopUnsupported
    ? 'This door has no Stop command in SmartThings — use Open or Close.'
    : 'Nothing to do for that SmartThings device.', 'bad_request', 400);
  const body = await call(c, saveCreds, 'POST', '/v1/devices/' + encodeURIComponent(rawId) + '/commands', { commands: batch });
  const results = Array.isArray(body.results) ? body.results : [];
  if (results.length && results.every((r) => r && r.status === 'FAILED')) {
    throw new TuyaError('SmartThings could not run that command on the device.', 'bad_response', 502);
  }
  return true;
}

module.exports = {
  id: 'smartthings',
  name: 'SmartThings',
  prefix: 'st-',
  fields: [
    { key: 'clientId', label: 'OAuth app Client ID', type: 'text', required: false, hint: 'From your own SmartThings OAuth app — creating one needs a paid SmartThings API plan (see note). Leave the OAuth fields blank to use a token instead.' },
    { key: 'clientSecret', label: 'OAuth app Client Secret', type: 'password', required: false },
    { key: 'authCode', label: 'Authorization code (one-time)', type: 'password', required: false, hint: 'Approve your app in the browser (see note), then paste the code= value from the redirect URL straight away — codes expire in about a minute. Exchanged once for tokens that refresh themselves.' },
    { key: 'redirectUri', label: 'Redirect URL', type: 'text', required: false, hint: 'Exactly the redirect URI registered on your OAuth app, e.g. https://oauth.pstmn.io/v1/callback' },
    { key: 'refreshToken', label: 'Refresh token (instead of a code)', type: 'password', required: false, hint: 'Only if you already obtained one elsewhere. It rotates on every refresh and is re-saved automatically.' },
    { key: 'token', label: 'Personal access token (alternative)', type: 'password', required: false, hint: 'From account.smartthings.com/tokens with device read + execute scopes (r:devices:*, x:devices:*). Short-term test only: new tokens expire after 24 hours.' }
  ],
  env: {
    clientId: 'SMARTTHINGS_CLIENT_ID',
    clientSecret: 'SMARTTHINGS_CLIENT_SECRET',
    authCode: 'SMARTTHINGS_AUTH_CODE',
    redirectUri: 'SMARTTHINGS_REDIRECT_URI',
    refreshToken: 'SMARTTHINGS_REFRESH_TOKEN',
    token: 'SMARTTHINGS_TOKEN'
  },
  note: 'Lights (including WiZ and CozyLife devices linked into SmartThings), plugs, locks, shades, thermostats/ACs and sensors from your SmartThings account, mapped by capability. Heads-up: Since 4 Nov 2026 SmartThings API access needs a paid plan: the Developer Plan is US$4.99/month and only available in the US, Korea, Belgium, France, Germany, Italy, the Netherlands, Spain, Sweden and the UK (elsewhere the console shows “Country Not Supported”); the Business Plan is usage-based with no country limit (partners@smartthings.com). Creating an API Access/OAuth app — in the console or via the CLI (smartthings smartapps:create) — requires a plan, and from 15 Dec 2026 API calls without one are refused. If you already have an OAuth app (or a plan to create one — scopes r:devices:* w:devices:* x:devices:*, redirect URI e.g. https://oauth.pstmn.io/v1/callback): 1) Fill in Client ID, Client Secret and Redirect URL here first, then in a browser open https://api.smartthings.com/oauth/authorize?client_id=YOUR_CLIENT_ID&scope=r:devices:*+w:devices:*+x:devices:*&response_type=code&redirect_uri=YOUR_REDIRECT_URL , sign in and approve. 2) Copy the code= value from the redirect address bar into "Authorization code" and save immediately — codes expire in about a minute. Tokens then refresh themselves (re-approve only if unused for about a month). Without a plan, paste a personal access token from account.smartthings.com/tokens to test for 24 hours — expect it to stop working once plan enforcement starts on 15 Dec 2026.',
  labelOf: (c) => (c && (c.clientId || c.refreshToken) ? 'OAuth linked' : 'Token linked'),
  listDevices,
  command
};
