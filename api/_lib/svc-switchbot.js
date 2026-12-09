// SwitchBot service client (OpenAPI v1.1) for TuyaMinimal 2.96.00.
// Auth: Authorization=<token>, sign=base64(HMAC-SHA256(secret, token+t+nonce)),
// t=13-digit ms timestamp, nonce=UUID. Docs: OpenWonderLabs/SwitchBotAPI.
// Daily limit is 10,000 calls per token, so the device inventory is cached
// 30 s (also gives command() the deviceType without re-listing every time).
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

const HOST = 'https://api.switch-bot.com';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function credsOf(creds) {
  const token = creds && String(creds.token || '').trim();
  const secret = creds && String(creds.secret || '').trim();
  if (!token || !secret) throw new TuyaError('SwitchBot is not linked. Add your token and secret in Me.', 'not_linked', 401);
  return { token, secret };
}
const keyOf = (c) => crypto.createHash('sha256').update(c.token + '|' + c.secret).digest('hex');

async function call(creds, method, path, bodyObj) {
  const c = credsOf(creds);
  const t = Date.now().toString();
  const nonce = crypto.randomUUID();
  const sign = crypto.createHmac('sha256', c.secret).update(c.token + t + nonce, 'utf8').digest('base64');
  let res;
  try {
    res = await globalThis.fetch(HOST + path, {
      method,
      headers: {
        Authorization: c.token, sign, t, nonce,
        'Content-Type': 'application/json; charset=utf8'
      },
      body: bodyObj === undefined ? undefined : JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new TuyaError('SwitchBot took too long to answer. Try again in a moment.', 'timeout', 504);
    }
    throw new TuyaError('Could not reach SwitchBot.', 'network', 502);
  }
  let json = null;
  try { json = await res.json(); } catch (e) { /* handled below */ }
  if (res.status === 401 || (json && /unauthorized/i.test(String(json.message || '')))) {
    throw new TuyaError('SwitchBot rejected the token or secret. Check them in the SwitchBot app (Profile → Preferences → Developer Options).', 'unauthorized', 401);
  }
  if (!json || typeof json !== 'object') {
    throw new TuyaError('SwitchBot sent an unreadable response (HTTP ' + res.status + ').', 'bad_response', 502);
  }
  if (json.statusCode !== 100) {
    const code = json.statusCode;
    if (code === 161 || code === 171) throw new TuyaError('That SwitchBot device (or its hub) is offline.', 'offline', 502);
    if (code === 152) throw new TuyaError('SwitchBot could not find that device.', 'not_found', 404);
    if (code === 160 || code === 151) throw new TuyaError('That SwitchBot device does not support this command.', 'bad_request', 400);
    throw new TuyaError('SwitchBot returned an error' + (json.message ? ': ' + json.message : '') + '.', code || 'bad_response', 502);
  }
  return json.body || {};
}

// ---- classification -------------------------------------------------------
// kind values match the app's KINDS keys; category is the Tuya category the
// existing tiles/controls key off.
function classify(type, isRemote) {
  const t = String(type || '').toLowerCase();
  if (isRemote) {
    if (t.includes('air conditioner')) return { kind: 'climate', category: 'kt', supported: true };
    if (t === 'light') return { kind: 'light', category: 'dj', supported: true };
    return { kind: 'plug', category: 'cz', supported: true }; // generic IR switch
  }
  if (/curtain|blind tilt|roller shade/.test(t)) return { kind: 'cover', category: 'cl', supported: true };
  if (/^lock|lock (pro|lite|ultra|vision)/.test(t)) return { kind: 'lock', category: 'ms', supported: true };
  if (/color bulb|strip light|ceiling light|floor lamp|rgbic|light bars|permanent outdoor lights|candle warmer/.test(t)) {
    return { kind: 'light', category: 'dj', supported: true };
  }
  if (/contact sensor/.test(t)) return { kind: 'sensor', category: 'mcs', supported: true };
  if (/motion sensor|presence sensor/.test(t)) return { kind: 'sensor', category: 'pir', supported: true };
  if (/meter|weather station|home climate panel|hub 2|hub 3/.test(t)) return { kind: 'sensor', category: 'wsdcg', supported: true };
  if (/^bot$|plug|relay switch|garage door/.test(t)) return { kind: 'plug', category: 'cz', supported: true };
  if (/humidifier|fan|air purifier/.test(t)) return { kind: 'plug', category: 'cz', supported: true };
  return { kind: 'generic', category: 'cz', supported: false }; // hubs, keypads, cameras, vacuums…
}

// ---- colour helpers -------------------------------------------------------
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

// Last IR-AC state we sent, per device: setAll needs temp+mode+fan+power in
// one shot and IR is one-way, so partial commands merge into this.
const irAcState = new Map();
const AC_MODE_TO_SB = { auto: 0, cold: 1, wet: 2, wind: 3, hot: 4 };

// Physical-device status body -> Tuya-style status map.
function statusOf(cls, type, s) {
  const st = {};
  const battery = num(s.battery);
  if (cls.category === 'dj') {
    st.switch_led = String(s.power || '').toUpperCase() === 'ON';
    const bright = num(s.brightness);
    if (bright !== null) st.bright_value_v2 = clamp(Math.round(bright * 10), 10, 1000);
    const ct = num(s.colorTemperature);
    if (ct !== null && ct > 0) st.temp_value_v2 = kelvinToTempValue(ct);
    const m = typeof s.color === 'string' && s.color.match(/^(\d+):(\d+):(\d+)$/);
    if (m) {
      const hsv = rgbToHsv(+m[1], +m[2], +m[3]);
      if (bright !== null) hsv.v = clamp(Math.round(bright * 10), 10, 1000);
      st.colour_data_v2 = hsv;
    }
    st.work_mode = /ceiling/.test(String(type).toLowerCase()) || !m ? 'white' : 'colour';
  } else if (cls.category === 'cl') {
    // slidePosition: 0 = fully open, 100 = fully closed. Tuya percent is
    // the other way round (100 = open), so invert.
    const pos = num(s.slidePosition);
    if (pos !== null) { st.percent_state = clamp(100 - Math.round(pos), 0, 100); st.percent_control = st.percent_state; }
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  } else if (cls.category === 'ms') {
    st.switch_1 = String(s.lockState || '').toUpperCase() === 'LOCKED'; // true = locked
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  } else if (cls.category === 'mcs') {
    st.doorcontact_state = /open/i.test(String(s.openState || '')); // open / timeOutNotClose
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  } else if (cls.category === 'pir') {
    st.pir = s.moveDetected ? 'pir' : 'none';
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  } else if (cls.category === 'wsdcg') {
    const temp = num(s.temperature), hum = num(s.humidity);
    if (temp !== null) st.va_temperature = Math.round(temp * 10);
    if (hum !== null) st.va_humidity = clamp(Math.round(hum), 0, 100);
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  } else if (cls.category === 'cz') {
    st.switch_1 = String(s.power || '').toUpperCase() === 'ON';
    if (typeof s.power === 'number') st.cur_power = Math.round(s.power * 10); // relay PM wattage
    else {
      // Plug Mini: voltage (V) + electricCurrent (mA on current firmware,
      // A on some) — derive watts, guarding the unit by magnitude.
      const v = num(s.voltage), a = num(s.electricCurrent);
      if (v !== null && a !== null) st.cur_power = Math.round((a < 10 ? v * a : v * a / 1000) * 10);
    }
    if (battery !== null) st.battery_percentage = clamp(Math.round(battery), 0, 100);
  }
  return st;
}

// Inventory cache: rawId -> {type, isRemote, cls, deviceMode}. 30 s, keyed
// by a hash of the credentials so households never share an inventory.
const inventories = new Map();
async function inventory(creds, force) {
  const c = credsOf(creds);
  const key = keyOf(c);
  const hit = inventories.get(key);
  if (!force && hit && hit.at > Date.now() - 30000) return hit;
  const body = await call(c, 'GET', '/v1.1/devices');
  const entries = [];
  for (const d of Array.isArray(body.deviceList) ? body.deviceList : []) {
    if (!d || !/^[A-Za-z0-9_-]{1,60}$/.test(String(d.deviceId || ''))) continue;
    entries.push({
      rawId: String(d.deviceId), name: d.deviceName || 'SwitchBot device',
      type: d.deviceType || '', isRemote: false,
      cloud: d.enableCloudService !== false, cls: classify(d.deviceType, false)
    });
  }
  for (const d of Array.isArray(body.infraredRemoteList) ? body.infraredRemoteList : []) {
    if (!d || !/^[A-Za-z0-9_-]{1,60}$/.test(String(d.deviceId || ''))) continue;
    entries.push({
      rawId: String(d.deviceId), name: d.deviceName || 'SwitchBot remote',
      type: d.remoteType || 'Others', isRemote: true, cloud: true,
      cls: classify(d.remoteType, true)
    });
  }
  const inv = { at: Date.now(), entries, byId: new Map(entries.map((e) => [e.rawId, e])) };
  inventories.set(key, inv);
  return inv;
}

async function listDevices(creds) {
  const inv = await inventory(creds, true);
  const out = new Array(inv.entries.length);
  let next = 0;
  // Status is one call per physical device; cap concurrency at 5.
  async function worker() {
    while (next < inv.entries.length) {
      const i = next++;
      const e = inv.entries[i];
      let online = e.cloud;
      let status = {};
      if (e.isRemote) {
        // IR is one-way: no status endpoint. Report last-sent/default state.
        if (e.cls.category === 'kt') {
          const s = irAcState.get(e.rawId) || { switch: false, temp: 24, mode: 'cold' };
          status = { switch: !!s.switch, temp_set: s.temp, mode: s.mode };
        } else if (e.cls.category === 'dj') status = { switch_led: false, work_mode: 'white', bright_value_v2: 1000 };
        else status = { switch_1: false };
      } else if (e.cls.supported && e.cloud) {
        try {
          const s = await call(creds, 'GET', '/v1.1/devices/' + encodeURIComponent(e.rawId) + '/status');
          e.deviceMode = s.deviceMode || e.deviceMode;
          status = statusOf(e.cls, e.type, s);
          online = true;
        } catch (err) {
          if (err instanceof TuyaError && err.status === 401) throw err;
          online = false; // one offline device must not sink the whole list
        }
      }
      out[i] = {
        id: 'sb-' + e.rawId,
        name: e.name,
        category: e.cls.category,
        product: 'SwitchBot ' + e.type,
        online: !!online,
        supported: e.cls.supported,
        kind: e.cls.kind,
        status
      };
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, inv.entries.length || 1) }, worker));
  return out;
}

async function send(creds, rawId, command, parameter) {
  await call(creds, 'POST', '/v1.1/devices/' + encodeURIComponent(rawId) + '/commands', {
    command, parameter: parameter === undefined ? 'default' : parameter, commandType: 'command'
  });
}

async function command(creds, rawId, commands) {
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(String(rawId || ''))) {
    throw new TuyaError('Unknown SwitchBot device.', 'bad_request', 400);
  }
  let inv = await inventory(creds, false);
  let e = inv.byId.get(String(rawId));
  if (!e) { inv = await inventory(creds, true); e = inv.byId.get(String(rawId)); }
  if (!e || !e.cls.supported) throw new TuyaError('That SwitchBot device is not supported here.', 'bad_request', 400);

  const cat = e.cls.category;
  const type = String(e.type).toLowerCase();
  let applied = 0;
  const ac = Object.assign({ switch: false, temp: 24, mode: 'cold' }, irAcState.get(e.rawId));
  let acDirty = false;

  for (const c of commands || []) {
    if (!c || typeof c.code !== 'string') continue;
    const v = c.value;
    if (cat === 'kt') { // IR air conditioner: merge, send one setAll at the end
      if (c.code === 'switch' && typeof v === 'boolean') { ac.switch = v; acDirty = true; }
      else if (c.code === 'temp_set' && typeof v === 'number') { ac.temp = clamp(Math.round(v), 16, 30); ac.switch = true; acDirty = true; }
      else if (c.code === 'mode' && AC_MODE_TO_SB[v] !== undefined) { ac.mode = v; ac.switch = true; acDirty = true; }
      continue;
    }
    if ((c.code === 'switch_1' || c.code === 'switch_led' || c.code === 'switch') && typeof v === 'boolean') {
      if (cat === 'ms') { await send(creds, rawId, v ? 'lock' : 'unlock'); applied++; }
      else if (cat === 'cz' || cat === 'dj') {
        // A Bot in press mode has no on/off state: any toggle is a press.
        if (type === 'bot' && e.deviceMode === 'pressMode') await send(creds, rawId, 'press');
        else await send(creds, rawId, v ? 'turnOn' : 'turnOff');
        applied++;
      }
    } else if (cat === 'dj' && /^bright_value(_v2)?$/.test(c.code) && typeof v === 'number' && !e.isRemote) {
      await send(creds, rawId, 'setBrightness', String(clamp(Math.round(v / 10), 1, 100)));
      applied++;
    } else if (cat === 'dj' && /^temp_value(_v2)?$/.test(c.code) && typeof v === 'number' && !e.isRemote && !/strip/.test(type)) {
      await send(creds, rawId, 'setColorTemperature', String(tempValueToKelvin(v)));
      applied++;
    } else if (cat === 'dj' && /^colour_data(_v2)?$/.test(c.code) && v && typeof v === 'object' && !e.isRemote && !/ceiling/.test(type)) {
      const [r, g, b] = hsvToRgb(num(v.h) || 0, num(v.s) || 0, 1000);
      await send(creds, rawId, 'setColor', r + ':' + g + ':' + b);
      if (typeof v.v === 'number') await send(creds, rawId, 'setBrightness', String(clamp(Math.round(v.v / 10), 1, 100)));
      applied++;
    } else if (cat === 'cl' && c.code === 'percent_control' && typeof v === 'number') {
      // setPosition parameter: "<index>,<mode>,<position 0=open..100=closed>"
      await send(creds, rawId, 'setPosition', '0,ff,' + clamp(100 - Math.round(v), 0, 100));
      applied++;
    } else if (cat === 'cl' && c.code === 'control' && typeof v === 'string') {
      if (v === 'open') { await send(creds, rawId, 'setPosition', '0,ff,0'); applied++; }
      else if (v === 'close') { await send(creds, rawId, 'setPosition', '0,ff,100'); applied++; }
      else if (v === 'stop') { await send(creds, rawId, 'pause'); applied++; }
    }
    // work_mode alone and anything unknown: ignored (no SwitchBot equivalent).
  }
  if (acDirty) {
    irAcState.set(e.rawId, ac);
    // setAll parameter: "<temp>,<mode>,<fanSpeed>,<on|off>"
    await send(creds, rawId, 'setAll', [ac.temp, AC_MODE_TO_SB[ac.mode], 4, ac.switch ? 'on' : 'off'].join(','));
    applied++;
  }
  if (!applied) throw new TuyaError('Nothing to do for that SwitchBot device.', 'bad_request', 400);
  return true;
}

module.exports = {
  id: 'switchbot',
  name: 'SwitchBot',
  prefix: 'sb-',
  fields: [
    { key: 'token', label: 'SwitchBot token', type: 'password', required: true, hint: 'SwitchBot app → Profile → Preferences → tap App Version 10 times → Developer Options → Get Token' },
    { key: 'secret', label: 'SwitchBot secret', type: 'password', required: true, hint: 'Shown next to the token in Developer Options' }
  ],
  env: { token: 'SWITCHBOT_TOKEN', secret: 'SWITCHBOT_SECRET' },
  note: 'Bots, plugs, lights, curtains, locks and sensors via the SwitchBot cloud. BLE devices need a hub with Cloud Services enabled. Infrared remotes are one-way, so their shown state is the last command sent.',
  labelOf: () => 'Token linked',
  listDevices,
  command
};
