// SmartThings service client (REST API v1) for TuyaMinimal 2.96.00.
// Auth: personal access token as a Bearer token, created at
// account.smartthings.com/tokens with device read + execute scopes
// (r:devices:*, x:devices:*). Devices expose components (main, outlet1, …),
// each with capabilities (switch, switchLevel, …); status is
// GET /v1/devices/{id}/status -> components[comp][capability][attr].value,
// commands are POST /v1/devices/{id}/commands {commands:[{component,
// capability, command, arguments}]}. Docs: developer.smartthings.com
// (service-integrations/query-and-list-devices, control-devices).
// Note: PATs created after 2024-12-30 expire after 24 hours, and Samsung
// has announced legacy PATs expire 2026-12-15 — the note field says so.
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

const HOST = 'https://api.smartthings.com';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function credsOf(creds) {
  const token = creds && String(creds.token || '').trim();
  if (!token) throw new TuyaError('SmartThings is not linked. Add your personal access token in Me.', 'not_linked', 401);
  return { token };
}
const keyOf = (c) => crypto.createHash('sha256').update(c.token).digest('hex');

async function call(creds, method, path, bodyObj) {
  const c = credsOf(creds);
  // Pagination links come back as absolute URLs; only ever follow our host.
  const url = path.startsWith('https://') ? path : HOST + path;
  if (!url.startsWith(HOST + '/')) throw new TuyaError('SmartThings returned an unexpected link.', 'bad_response', 502);
  let res;
  try {
    res = await globalThis.fetch(url, {
      method,
      headers: { Authorization: 'Bearer ' + c.token, Accept: 'application/json', 'Content-Type': 'application/json' },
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
    throw new TuyaError('SmartThings rejected the token — it may have expired (new personal access tokens last 24 hours). Create a fresh one at account.smartthings.com/tokens.', 'unauthorized', 401);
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
    if (shadeLevel !== null) { st.percent_state = clamp(Math.round(shadeLevel), 0, 100); st.percent_control = st.percent_state; }
    else if (shade === 'open' || door === 'open') st.percent_state = 100;
    else if (shade === 'closed' || door === 'closed') st.percent_state = 0;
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

async function listDevices(creds) {
  const c = credsOf(creds);
  const devices = [];
  let path = '/v1/devices';
  for (let page = 0; page < 10 && path; page++) {
    const body = await call(c, 'GET', path);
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
          const body = await call(c, 'GET', '/v1/devices/' + encodeURIComponent(d.deviceId) + '/status');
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

async function command(creds, rawId, commands) {
  const c = credsOf(creds);
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(String(rawId || ''))) {
    throw new TuyaError('Unknown SmartThings device.', 'bad_request', 400);
  }
  let inv = inventories.get(keyOf(c));
  if (!inv || inv.at < Date.now() - 30000 || !inv.byId.has(String(rawId))) {
    await listDevices(c);
    inv = inventories.get(keyOf(c));
  }
  const cls = inv && inv.byId.get(String(rawId));
  if (!cls || !cls.supported) throw new TuyaError('That SmartThings device is not supported here.', 'bad_request', 400);

  const batch = [];
  const push = (component, capability, cmd, args) =>
    batch.push({ component, capability, command: cmd, arguments: args || [] });
  const main = cls.mainId;
  const has = (id) => cls.caps.has(id);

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
    } else if (cls.category === 'cl' && cmd.code === 'percent_control' && typeof v === 'number' && has('windowShadeLevel')) {
      push(main, 'windowShadeLevel', 'setShadeLevel', [clamp(Math.round(v), 0, 100)]);
    } else if (cls.category === 'cl' && cmd.code === 'control' && typeof v === 'string') {
      if (has('windowShade') && ['open', 'close', 'stop'].includes(v)) {
        push(main, 'windowShade', v === 'stop' ? 'pause' : v);
      } else if ((has('doorControl') || has('garageDoorControl')) && (v === 'open' || v === 'close')) {
        push(main, has('doorControl') ? 'doorControl' : 'garageDoorControl', v);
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
  if (!batch.length) throw new TuyaError('Nothing to do for that SmartThings device.', 'bad_request', 400);
  const body = await call(c, 'POST', '/v1/devices/' + encodeURIComponent(rawId) + '/commands', { commands: batch });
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
    { key: 'token', label: 'SmartThings token', type: 'password', required: true, hint: 'Create a personal access token at account.smartthings.com/tokens with device read and execute scopes (r:devices:*, x:devices:*)' }
  ],
  env: { token: 'SMARTTHINGS_TOKEN' },
  note: 'Lights, plugs, locks, shades, thermostats/ACs and sensors from your SmartThings account, mapped by capability. Heads-up: new personal access tokens expire after 24 hours (legacy ones on 15 Dec 2026), so this link needs a fresh token when it stops working.',
  labelOf: () => 'Token linked',
  listDevices,
  command
};
