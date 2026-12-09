// Aqara cloud client (2.96.00), unofficial Aqara Home app protocol.
// Regional RPC hosts (rpc-ger / aiot-rpc-usa / rpc-au / rpc-kr / rpc-ru /
// aiot-rpc.aqara.cn) under /app/v1.0/lumi/*. Every request is MD5-signed:
//   Sign = md5("Appid=<id>&Nonce=<n>&Time=<ms>[&Token=<t>]&<body>&<appKey>")
// where <body> is the exact JSON sent (POST) or the sorted query string
// (GET). Login POSTs {account, encryptType:2,
// password: base64(RSA-PKCS1v1.5(md5hex(password)))} with the app's embedded
// RSA-1024 public key and the per-region appid/appkey pair the app ships.
// Devices: GET app/position/device/query; state: POST res/query/by/resourceId
// {data:[{options:[rid...],subjectId}]}; write: POST res/write
// {subjectId, data:{rid:value}}. As reverse-engineered in
// sdavides/AqaraPOST-Homeassistant (token generator), nxm/aqara-doorbell
// PROTOCOL.md and absent42/Aqara-LANLink / Aqara-CloudLink cloud clients.
// This is NOT Aqara's official Open API (that needs a developer project,
// AppId/KeyId/AppKey and an emailed auth code, so it cannot fit an
// email+password form). No captcha/app-attestation is known on the app
// login path, but Aqara can rotate appid/appkey or add verification at any
// time; code 106 (invalid sign) triggers a probe of the other known pairs.
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

// Region -> host + app credentials shipped in the Aqara Home app.
// SEA/AU share rpc-au; region names accepted from the form are normalised.
const AREAS = {
  CN: { server: 'https://aiot-rpc.aqara.cn', appid: '94549908487478b220992a70', appkey: 'Jddz01kIORDYrBzqGYgpUXKBnIHfW8E3' },
  EU: { server: 'https://rpc-ger.aqara.com', appid: '7be1984f0556276133336839', appkey: 'Jddz01kIORDYrBzqGYgpUXKBnIHfW8E3' },
  US: { server: 'https://aiot-rpc-usa.aqara.com', appid: '7be1984f0556276133336839', appkey: 'Jddz01kIORDYrBzqGYgpUXKBnIHfW8E3' },
  SEA: { server: 'https://rpc-au.aqara.com', appid: '7be1984f0556276133336839', appkey: 'Jddz01kIORDYrBzqGYgpUXKBnIHfW8E3' },
  AU: { server: 'https://rpc-au.aqara.com', appid: '7be1984f0556276133336839', appkey: 'Jddz01kIORDYrBzqGYgpUXKBnIHfW8E3' },
  KR: { server: 'https://rpc-kr.aqara.com', appid: '94549908487478b220992a70', appkey: 'euGhPe2rcmxwculATNj45eEtnd50zp0I' },
  RU: { server: 'https://rpc-ru.aqara.com', appid: '94549908487478b220992a70', appkey: 'euGhPe2rcmxwculATNj45eEtnd50zp0I' }
};
const REGION_ALIASES = { SG: 'SEA', OTHER: 'US', USA: 'US', GER: 'EU', DE: 'EU', JP: 'KR', ME: 'SEA', HMT: 'US', AF: 'EU' };
// The distinct (appid, appkey) pairs, probed on code 106 (invalid sign):
// per-region assignment in the wild is inconsistent between app versions.
const SIGNING_COMBOS = [
  ['7be1984f0556276133336839', 'Jddz01kIORDYrBzqGYgpUXKBnIHfW8E3'],
  ['94549908487478b220992a70', 'euGhPe2rcmxwculATNj45eEtnd50zp0I'],
  ['94549908487478b220992a70', 'Jddz01kIORDYrBzqGYgpUXKBnIHfW8E3']
];
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCG46slB57013JJs4Vvj5cVyMpR
9b+B2F+YJU6qhBEYbiEmIdWpFPpOuBikDs2FcPS19MiWq1IrmxJtkICGurqImRUt
4lP688IWlEmqHfSxSRf2+aH0cH8VWZ2OaZn5DWSIHIPBF2kxM71q8stmoYiV0oZs
rZzBHsMuBwA4LQdxBwIDAQAB
-----END PUBLIC KEY-----`;
const AUTH_CODES = new Set([108, 109, 802, 804]); // token expired/absent/not-login/failed
const sessions = new Map(); // credsHash -> {session, expiresAt, devices:Map, inflight}

function credsOf(creds) {
  const c = creds || {};
  const email = String(c.email || '').trim();
  const password = String(c.password || '');
  let region = String(c.region || 'SEA').trim().toUpperCase();
  region = REGION_ALIASES[region] || region;
  if (!AREAS[region]) throw new TuyaError('Aqara region must be one of: SEA, EU, US, CN, KR, RU, AU.', 'bad_request', 400);
  if (!email || !password) throw new TuyaError('Enter your Aqara email and password.', 'bad_request', 400);
  return { email, password, region };
}
const keyOf = (c) => crypto.createHash('sha256').update(c.email + '\0' + c.password + '\0' + c.region).digest('hex');
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');

// Python json.dumps default spacing (", " / ": ") — the sign is over the
// exact bytes, and captured app traffic uses that spacing.
function dumps(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return '[' + obj.map(dumps).join(', ') + ']';
  return '{' + Object.entries(obj).map(([k, v]) => JSON.stringify(k) + ': ' + dumps(v)).join(', ') + '}';
}

async function rawRequest(session, method, path, signBody, body) {
  const nonce = md5(crypto.randomUUID());
  const time = String(Date.now());
  const source = 'Appid=' + session.appid + '&Nonce=' + nonce + '&Time=' + time +
    (session.token ? '&Token=' + session.token : '') + '&' + signBody + '&' + session.appkey;
  const headers = {
    'User-Agent': 'okhttp/4.12.0', 'App-Version': '6.1.6', 'Sys-Type': '1', Lang: 'en',
    'Phone-Model': 'Pixel', PhoneId: session.phoneId, Area: session.region,
    Appid: session.appid, Nonce: nonce, Time: time, Sign: md5(source),
    'Content-Type': 'application/json'
  };
  if (session.token) headers.Token = session.token;
  if (session.userId) headers.Userid = session.userId;
  let res;
  try {
    res = await globalThis.fetch(session.server + path, {
      method, headers, body: body || undefined, signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new TuyaError('Aqara Cloud took too long to answer. Try again in a moment.', 'timeout', 504);
    throw new TuyaError('Could not reach Aqara Cloud.', 'network', 502);
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* handled below */ }
  if (!json || typeof json.code !== 'number') {
    throw new TuyaError('Aqara Cloud sent an unreadable response (HTTP ' + res.status + ').', 'bad_response', 502);
  }
  return json;
}
// Signed call with one app-credential probe pass on code 106.
async function call(session, method, path, signBody, body) {
  let json = await rawRequest(session, method, path, signBody, body);
  if (json.code === 106 && !session.probed) {
    session.probed = true;
    const seed = [session.appid, session.appkey];
    for (const [appid, appkey] of SIGNING_COMBOS) {
      if (appid === seed[0] && appkey === seed[1]) continue;
      session.appid = appid; session.appkey = appkey;
      json = await rawRequest(session, method, path, signBody, body);
      if (json.code !== 106) return json;
    }
    [session.appid, session.appkey] = seed;
  }
  return json;
}
function check(json, what) {
  if (json.code === 0) return json.result;
  const msg = String(json.message || json.msg || '');
  if (AUTH_CODES.has(json.code)) throw new TuyaError('Aqara sign-in expired. Link the account again.', 'auth_expired', 401);
  if (json.code === 810 || /password|account.*not|incorrect/i.test(msg)) {
    throw new TuyaError('The Aqara email or password is wrong (check the region matches the Aqara Home app).', 'bad_credentials', 401);
  }
  if (/verif|captcha|guard|code/i.test(msg)) {
    throw new TuyaError('Aqara requires a verification code for this sign-in, which this form cannot complete. Verify in the Aqara Home app, then try again.', 'two_factor', 401);
  }
  throw new TuyaError('Aqara ' + what + ' failed: ' + (msg || json.code), json.code, 502);
}

async function login(c) {
  const area = AREAS[c.region];
  const session = {
    server: area.server, appid: area.appid, appkey: area.appkey, region: c.region,
    phoneId: crypto.randomUUID().toUpperCase(), token: null, userId: null, probed: false
  };
  const enc = crypto.publicEncrypt(
    { key: PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(md5(c.password), 'utf8')).toString('base64');
  const body = dumps({ account: c.email, encryptType: 2, password: enc });
  const json = await call(session, 'POST', '/app/v1.0/lumi/user/login', body, body);
  const result = check(json, 'sign-in') || {};
  if (!result.token || !result.userId) {
    throw new TuyaError('Aqara sign-in returned no token (verification may be required, or the region is wrong).', 'two_factor', 401);
  }
  session.token = result.token;
  session.userId = String(result.userId);
  return session;
}
async function sessionFor(c, force) {
  const key = keyOf(c);
  let slot = sessions.get(key);
  if (!slot) { slot = { session: null, expiresAt: 0, devices: new Map(), inflight: null }; sessions.set(key, slot); }
  if (!force && slot.session && slot.expiresAt > Date.now()) return slot;
  if (!slot.inflight) {
    slot.inflight = login(c).then((s) => {
      slot.session = s; slot.expiresAt = Date.now() + 6 * 60 * 60 * 1000; return slot;
    }).finally(() => { slot.inflight = null; });
  }
  return slot.inflight;
}
// Authenticated call; one re-login retry on token-expiry codes.
async function authed(c, method, path, signBody, body, what, retry) {
  const slot = await sessionFor(c, !!retry);
  const json = await call(slot.session, method, path, signBody, body);
  if (AUTH_CODES.has(json.code) && !retry) {
    slot.session = null; slot.expiresAt = 0;
    return authed(c, method, path, signBody, body, what, true);
  }
  return check(json, what);
}

// ---- classification + resource ids (legacy "x.y.85" rids) ----
function classify(model) {
  const m = String(model || '').toLowerCase();
  if (/sensor_ht|weather|sen_ill|temperature/.test(m)) return { kind: 'sensor', category: 'wsdcg' };
  if (/magnet|sensor_magnet|door/.test(m)) return { kind: 'contact', category: 'mcs' };
  if (/curtain|shade|blind|cover/.test(m)) return { kind: 'cover', category: 'cl' };
  if (/\.light\.|bulb|lamp|dimmer|strip/.test(m)) return { kind: 'light', category: 'dj' };
  if (/plug|socket|switch|ctrl|relay|outlet/.test(m)) return { kind: 'plug', category: 'cz' };
  return { kind: 'generic', category: 'qt' };
}
// name -> rid. 4.1.85 on/off ch1, 14.1.85 brightness, 14.2.85 colour temp,
// 14.5.85 RGB, 0.12.85 load power (W), 0.1/0.2.85 temperature/humidity,
// 3.1.85 door/window state, 8.0.2001 battery %, 1.1.85 curtain position.
function ridsFor(kind) {
  if (kind === 'light') return { on: '4.1.85', bright: '14.1.85', ct: '14.2.85', color: '14.5.85' };
  if (kind === 'plug') return { on: '4.1.85', power: '0.12.85' };
  if (kind === 'sensor') return { temp: '0.1.85', hum: '0.2.85', battery: '8.0.2001' };
  if (kind === 'contact') return { contact: '3.1.85', battery: '8.0.2001' };
  if (kind === 'cover') return { position: '1.1.85' };
  return {};
}
function rgbToHsv(rgb) {
  const r = ((rgb >> 16) & 255) / 255, g = ((rgb >> 8) & 255) / 255, b = (rgb & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: Math.round(((h * 60) + 360) % 360), s: Math.round(mx ? (d / mx) * 1000 : 0), v: Math.round(mx * 1000) };
}
function hsvToRgb(h, s, v) {
  h = ((h % 360) + 360) % 360; s = clamp(s, 0, 1000) / 1000; v = clamp(v, 0, 1000) / 1000;
  const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return (Math.round((r + m) * 255) << 16) | (Math.round((g + m) * 255) << 8) | Math.round((b + m) * 255);
}
function statusOf(kind, vals) {
  const st = {};
  if (kind === 'light') {
    if (vals.on != null) st.switch_led = num(vals.on) === 1 || vals.on === true;
    st.work_mode = num(vals.color) > 0 ? 'colour' : 'white';
    if (num(vals.bright) != null) st.bright_value_v2 = clamp(Math.round(num(vals.bright) * 10), 10, 1000);
    if (num(vals.ct) != null && num(vals.ct) > 0) {
      // Aqara reports kelvin on most bulbs; small values are mireds.
      const kelvin = num(vals.ct) < 1000 ? Math.round(1000000 / num(vals.ct)) : num(vals.ct);
      st.temp_value_v2 = clamp(Math.round((kelvin - 2500) / 4), 0, 1000);
    }
    if (num(vals.color) > 0) st.colour_data_v2 = rgbToHsv(num(vals.color));
  } else if (kind === 'plug') {
    if (vals.on != null) st.switch_1 = num(vals.on) === 1 || vals.on === true;
    if (num(vals.power) != null) st.cur_power = Math.round(num(vals.power) * 10);
  } else if (kind === 'sensor') {
    if (num(vals.temp) != null) st.va_temperature = Math.round(num(vals.temp) * 10);
    if (num(vals.hum) != null) st.va_humidity = Math.round(num(vals.hum));
    if (num(vals.battery) != null) st.battery_percentage = clamp(Math.round(num(vals.battery)), 0, 100);
  } else if (kind === 'contact') {
    // 3.1.85: 1 = closed, 0 = open (app convention); doorcontact true = open.
    if (vals.contact != null) st.doorcontact_state = !(num(vals.contact) === 1 || vals.contact === true);
    if (num(vals.battery) != null) st.battery_percentage = clamp(Math.round(num(vals.battery)), 0, 100);
  } else if (kind === 'cover') {
    if (num(vals.position) != null) { st.percent_control = clamp(Math.round(num(vals.position)), 0, 100); st.percent_state = st.percent_control; }
  }
  return st;
}
const rawIdOf = (did) => String(did).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);

async function listDevices(creds) {
  const c = credsOf(creds);
  const slot = await sessionFor(c);
  const devices = [];
  for (let start = 0; start < 900; start += 300) {
    const query = 'size=300&startIndex=' + start; // sorted keys, signed verbatim
    const result = await authed(c, 'GET', '/app/v1.0/lumi/app/position/device/query?' + query, query, null, 'device list');
    const list = (result && result.devices) || [];
    devices.push(...list);
    if (list.length < 300) break;
  }
  const raw = devices.filter((d) => d && (d.did || d.subjectId));
  // One res/query per supported device (rids differ by kind).
  const valsByDid = new Map();
  for (const d of raw) {
    const did = String(d.did || d.subjectId);
    const { kind } = classify(d.model);
    const rids = ridsFor(kind);
    if (!Object.keys(rids).length) continue;
    try {
      const body = dumps({ data: [{ options: Object.values(rids), subjectId: did }] });
      const result = await authed(c, 'POST', '/app/v1.0/lumi/res/query/by/resourceId', body, body, 'device state');
      const byRid = {};
      for (const item of (Array.isArray(result) ? result : [])) {
        if (item && item.resourceId != null && item.value != null) byRid[item.resourceId] = item.value;
        else if (item && item.attr != null && item.value != null) byRid[item.attr] = item.value;
      }
      const vals = {};
      for (const [name, rid] of Object.entries(rids)) if (byRid[rid] != null) vals[name] = byRid[rid];
      valsByDid.set(did, vals);
    } catch (e) { if (e instanceof TuyaError && e.status === 401) throw e; }
  }
  slot.devices = new Map();
  const seen = new Set();
  const out = [];
  for (const d of raw) {
    const did = String(d.did || d.subjectId);
    if (seen.has(did)) continue;
    seen.add(did);
    const { kind, category } = classify(d.model);
    const rawId = rawIdOf(did);
    slot.devices.set(rawId, { did, model: d.model || '', kind });
    const supported = kind !== 'generic';
    out.push({
      id: 'aq-' + rawId,
      name: d.deviceName || d.name || d.model || 'Aqara device',
      category,
      product: ['Aqara', d.model].filter(Boolean).join(' '),
      online: d.state != null ? num(d.state) === 1 || d.state === true : true,
      supported, kind,
      status: supported ? statusOf(kind, valsByDid.get(did) || {}) : {}
    });
  }
  return out;
}

async function command(creds, rawId, commands) {
  const c = credsOf(creds);
  const slot = await sessionFor(c);
  let dev = slot.devices.get(String(rawId));
  if (!dev) { await listDevices(c); dev = slot.devices.get(String(rawId)); }
  if (!dev) throw new TuyaError('That Aqara device was not found in this account/region.', 'not_found', 404);
  const rids = ridsFor(dev.kind);
  const data = {};
  // res/write values are strings in captured app traffic ("1"/"0"); numeric
  // writes are accepted for some rids and silently ignored for others.
  for (const cmd of commands || []) {
    if (!cmd) continue;
    const v = cmd.value;
    if (/^switch(_led|_1)?$/.test(cmd.code) && typeof v === 'boolean' && rids.on) data[rids.on] = v ? '1' : '0';
    else if (/^bright_value(_v2)?$/.test(cmd.code) && num(v) != null && rids.bright) {
      if (rids.on) data[rids.on] = '1';
      data[rids.bright] = String(clamp(Math.round(num(v) / 10), 1, 100));
    } else if (/^temp_value(_v2)?$/.test(cmd.code) && num(v) != null && rids.ct) {
      if (rids.on) data[rids.on] = '1';
      data[rids.ct] = String(Math.round(2500 + clamp(num(v), 0, 1000) * 4));
    } else if (/^colour_data(_v2)?$/.test(cmd.code) && v && typeof v === 'object' && rids.color) {
      if (rids.on) data[rids.on] = '1';
      data[rids.color] = String(hsvToRgb(num(v.h) || 0, num(v.s) || 0, num(v.v) == null ? 1000 : num(v.v)));
      if (num(v.v) != null && rids.bright) data[rids.bright] = String(clamp(Math.round(num(v.v) / 10), 1, 100));
    } else if (cmd.code === 'percent_control' && num(v) != null && rids.position) data[rids.position] = String(clamp(Math.round(num(v)), 0, 100));
    else if (cmd.code === 'control' && rids.position && (v === 'open' || v === 'close')) data[rids.position] = v === 'open' ? '100' : '0';
  }
  if (!Object.keys(data).length) throw new TuyaError('No applicable command for this Aqara device.', 'unsupported', 400);
  const body = dumps({ subjectId: dev.did, data });
  await authed(c, 'POST', '/app/v1.0/lumi/res/write', body, body, 'command');
  return true;
}

module.exports = {
  id: 'aqara', name: 'Aqara', prefix: 'aq-',
  fields: [
    { key: 'email', label: 'Aqara email', type: 'email', required: true },
    { key: 'password', label: 'Aqara password', type: 'password', required: true },
    { key: 'region', label: 'Region (SEA, EU, US, CN, KR, RU, AU)', type: 'text', required: false }
  ],
  env: { email: 'AQARA_EMAIL', password: 'AQARA_PASSWORD', region: 'AQARA_REGION' },
  note: 'Unofficial Aqara Home app sign-in (not the developer Open API). Region must match the server chosen in the Aqara Home app; SEA covers Singapore/Indonesia. Aqara can change the app sign-in at any time.',
  labelOf: (c) => c.email,
  listDevices, command
};
