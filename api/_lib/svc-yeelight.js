// Yeelight / Xiaomi Mi Home cloud client (2.96.00), unofficial app protocol.
// Login: account.xiaomi.com/pass/serviceLogin?sid=xiaomiio -> _sign, then
// serviceLoginAuth2 with hash=MD5(password) uppercased -> ssecurity + STS
// location -> serviceToken cookie. API: https://{region}.api.io.mi.com/app/*
// with RC4-encrypted params (signed nonce = base64(sha256(ssecurity+nonce)),
// RC4 keystream dropped 1024 bytes, sha1 rc4_hash__/signature), as documented
// by PiotrMachowski/Xiaomi-cloud-tokens-extractor and python-miio/micloud.
// FRAGILE: Xiaomi increasingly answers password logins from non-app clients
// with captcha / email-or-phone 2FA (notificationUrl); those cannot be
// completed here and surface as 401. QR login (what newer tools use) needs an
// interactive scan, so it is out of scope for this form. No app attestation
// is known on this path, but datacenter IPs are more likely to be challenged.
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

const REGIONS = ['sg', 'de', 'us', 'cn', 'i2', 'ru', 'tw', 'in'];
const sessions = new Map(); // credsHash -> {session, expiresAt, devices:Map, inflight}

function credsOf(creds) {
  const c = creds || {};
  const email = String(c.email || '').trim();
  const password = String(c.password || '');
  let region = String(c.region || 'sg').trim().toLowerCase();
  if (!REGIONS.includes(region)) throw new TuyaError('Xiaomi region must be one of: sg, de, us, cn, i2.', 'bad_request', 400);
  if (!email || !password) throw new TuyaError('Enter your Xiaomi email and password.', 'bad_request', 400);
  return { email, password, region };
}
const keyOf = (c) => crypto.createHash('sha256').update(c.email + '\0' + c.password + '\0' + c.region).digest('hex');
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null));

// RC4 (Node/OpenSSL 3 usually has no rc4 cipher). Keystream drop of 1024
// bytes matches Xiaomi's ENCRYPT-RC4 framing.
function rc4(key, buf) {
  const S = Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) { j = (j + S[i] + key[i % key.length]) & 255; [S[i], S[j]] = [S[j], S[i]]; }
  let a = 0, b = 0;
  const out = Buffer.alloc(buf.length);
  for (let n = -1024; n < buf.length; n++) {
    a = (a + 1) & 255; b = (b + S[a]) & 255; [S[a], S[b]] = [S[b], S[a]];
    const k = S[(S[a] + S[b]) & 255];
    if (n >= 0) out[n] = buf[n] ^ k;
  }
  return out;
}

async function fetchT(url, opts) {
  let res;
  try {
    res = await globalThis.fetch(url, Object.assign({}, opts, { signal: AbortSignal.timeout(10000) }));
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new TuyaError('Xiaomi Cloud took too long to answer. Try again in a moment.', 'timeout', 504);
    throw new TuyaError('Could not reach Xiaomi Cloud.', 'network', 502);
  }
  return res;
}
function parseXiaomiJson(text) {
  try { return JSON.parse(String(text || '').replace('&&&START&&&', '')); } catch (e) { return null; }
}
function setCookies(res) {
  const out = {};
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  for (const line of list) {
    const m = /^\s*([^=;]+)=([^;]*)/.exec(line || '');
    if (m) out[m[1].trim()] = m[2];
  }
  return out;
}

async function login(c) {
  const agentId = Array.from({ length: 13 }, () => 'ABCDE'[crypto.randomInt(5)]).join('');
  const agent = 'Android-7.1.1-1.0.0-ONEPLUS A3010-136-' + agentId + ' APP/xiaomi.smarthome APPV/62830';
  const deviceId = Array.from({ length: 6 }, () => String.fromCharCode(97 + crypto.randomInt(26))).join('');
  const baseCookies = { sdkVersion: 'accountsdk-18.8.15', deviceId };
  const cookieHeader = (extra) => Object.entries(Object.assign({}, baseCookies, extra || {}))
    .map(([k, v]) => k + '=' + v).join('; ');
  const headers = { 'User-Agent': agent, 'Content-Type': 'application/x-www-form-urlencoded' };

  // Step 1: _sign
  let res = await fetchT('https://account.xiaomi.com/pass/serviceLogin?sid=xiaomiio&_json=true',
    { headers: Object.assign({}, headers, { Cookie: cookieHeader({ userId: c.email }) }) });
  let json = parseXiaomiJson(await res.text());
  if (!json || !json._sign) {
    throw new TuyaError('Xiaomi sign-in was blocked (captcha or verification). Sign in once in the Mi Home / Xiaomi Home app, then try again; if it keeps happening this account cannot use password sign-in here.', 'captcha', 401);
  }
  // Step 2: password (MD5 uppercase, as the app sends it)
  const fields = new URLSearchParams({
    sid: 'xiaomiio',
    hash: crypto.createHash('md5').update(c.password).digest('hex').toUpperCase(),
    callback: 'https://sts.api.io.mi.com/sts',
    qs: '%3Fsid%3Dxiaomiio%26_json%3Dtrue',
    user: c.email, _sign: json._sign, _json: 'true'
  });
  res = await fetchT('https://account.xiaomi.com/pass/serviceLoginAuth2?' + fields.toString(),
    { method: 'POST', headers: Object.assign({}, headers, { Cookie: cookieHeader() }) });
  json = parseXiaomiJson(await res.text());
  if (!json || !json.ssecurity || String(json.ssecurity).length <= 4) {
    if (json && (json.notificationUrl || json.captchaUrl)) {
      throw new TuyaError('Xiaomi requires two-factor / captcha verification for this sign-in, which this form cannot complete. Verify in the Xiaomi Home app and try again, or use an account without that challenge.', 'two_factor', 401);
    }
    throw new TuyaError('The Xiaomi email or password is wrong, or Xiaomi blocked this sign-in (captcha/2FA).', 'bad_credentials', 401);
  }
  // Step 3: STS location -> serviceToken cookie (follow manually, keep cookies)
  let location = json.location, serviceToken = '';
  const jar = {};
  for (let hop = 0; hop < 5 && location; hop++) {
    res = await fetchT(location, { headers: Object.assign({}, headers, { Cookie: cookieHeader(jar) }), redirect: 'manual' });
    Object.assign(jar, setCookies(res));
    if (jar.serviceToken) serviceToken = jar.serviceToken;
    const next = res.headers.get('location');
    await res.text().catch(() => '');
    if (!next || res.status < 300 || res.status >= 400) break;
    location = new URL(next, location).toString();
  }
  if (!serviceToken) throw new TuyaError('Xiaomi sign-in did not return a service token (verification may be required). Try again after signing in in the Xiaomi Home app.', 'two_factor', 401);
  return { userId: String(json.userId), ssecurity: json.ssecurity, serviceToken, agent, region: c.region };
}

async function sessionFor(c, force) {
  const key = keyOf(c);
  let slot = sessions.get(key);
  if (!slot) { slot = { session: null, expiresAt: 0, devices: new Map(), inflight: null }; sessions.set(key, slot); }
  if (!force && slot.session && slot.expiresAt > Date.now()) return slot;
  if (!slot.inflight) {
    slot.inflight = login(c).then((s) => {
      slot.session = s; slot.expiresAt = Date.now() + 50 * 60 * 1000; return slot;
    }).finally(() => { slot.inflight = null; });
  }
  return slot.inflight;
}

function signedNonce(session, nonce) {
  return crypto.createHash('sha256')
    .update(Buffer.concat([Buffer.from(session.ssecurity, 'base64'), Buffer.from(nonce, 'base64')]))
    .digest('base64');
}
function encSignature(url, signed) {
  // params are added by caller in insertion order; see apiCall
  return (params) => {
    const parts = ['POST', new URL(url).pathname.replace('/app/', '/')];
    for (const [k, v] of Object.entries(params)) parts.push(k + '=' + v);
    parts.push(signed);
    return crypto.createHash('sha1').update(parts.join('&'), 'utf8').digest('base64');
  };
}

// One RC4-encrypted API call. dataObj is sent as the JSON `data` param.
async function apiCall(c, path, dataObj, retry) {
  const slot = await sessionFor(c, !!retry);
  const s = slot.session;
  const host = 'https://' + (s.region === 'cn' ? '' : s.region + '.') + 'api.io.mi.com/app';
  const url = host + '/' + path.replace(/^\//, '');
  const nonceBuf = Buffer.concat([crypto.randomBytes(8), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(Math.floor(Date.now() / 60000)); return b; })()]);
  const nonce = nonceBuf.toString('base64');
  const signed = signedNonce(s, nonce);
  const sign = encSignature(url, signed);
  const params = { data: JSON.stringify(dataObj) };
  params.rc4_hash__ = sign(params);
  for (const k of Object.keys(params)) params[k] = rc4(Buffer.from(signed, 'base64'), Buffer.from(params[k], 'utf8')).toString('base64');
  params.signature = sign(params);
  params.ssecurity = s.ssecurity;
  params._nonce = nonce;
  const res = await fetchT(url + '?' + new URLSearchParams(params).toString(), {
    method: 'POST',
    headers: {
      'Accept-Encoding': 'identity', 'User-Agent': s.agent,
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-xiaomi-protocal-flag-cli': 'PROTOCAL-HTTP2', 'MIOT-ENCRYPT-ALGORITHM': 'ENCRYPT-RC4',
      Cookie: ['userId=' + s.userId, 'yetAnotherServiceToken=' + s.serviceToken, 'serviceToken=' + s.serviceToken,
        'locale=en_GB', 'timezone=GMT+07:00', 'is_daylight=0', 'dst_offset=0', 'channel=MI_APP_STORE'].join('; ')
    }
  });
  const text = await res.text();
  let json = null;
  if (res.status === 200 && text) {
    try { json = JSON.parse(rc4(Buffer.from(signed, 'base64'), Buffer.from(text, 'base64')).toString('utf8')); } catch (e) { json = parseXiaomiJson(text); }
  }
  if (!json) {
    if (!retry && (res.status === 401 || res.status === 403)) { slot.session = null; slot.expiresAt = 0; return apiCall(c, path, dataObj, true); }
    throw new TuyaError('Xiaomi Cloud sent an unreadable response (HTTP ' + res.status + ').', 'bad_response', 502);
  }
  if (json.code != null && json.code !== 0) {
    const msg = String(json.message || json.msg || '');
    if (!retry && /auth|token|login|permission|401/i.test(msg + ' ' + json.code)) {
      slot.session = null; slot.expiresAt = 0; return apiCall(c, path, dataObj, true);
    }
    throw new TuyaError('Xiaomi Cloud error: ' + (msg || json.code), json.code, 502);
  }
  return json.result != null ? json.result : json;
}

// ---- classification + MIoT props (generic siid/piid; model families vary) ----
function classify(model) {
  const m = String(model || '').toLowerCase();
  if (/sensor_ht|weather|temp.*hum|hum.*temp/.test(m)) return { kind: 'sensor', category: 'wsdcg' };
  if (/magnet|door|contact/.test(m)) return { kind: 'contact', category: 'mcs' };
  if (/curtain|cover|shade|blind/.test(m)) return { kind: 'cover', category: 'cl' };
  if (/yeelink\.light|yeelight|\.light\.|lamp|bulb|strip|ceil/.test(m)) return { kind: 'light', category: 'dj' };
  if (/plug|socket|ctrl|switch|outlet/.test(m)) return { kind: 'plug', category: 'cz' };
  return { kind: 'generic', category: 'qt' };
}
// name -> [siid, piid]. Yeelink bulbs: on/brightness/ct/color = 2/1..4;
// ceiling lights shift brightness/ct to 2/3 and 2/5 (miot-spec).
function propsFor(model, kind) {
  const m = String(model || '').toLowerCase();
  if (kind === 'light') {
    return /ceil/.test(m)
      ? { on: [2, 1], bright: [2, 3], ct: [2, 5] }
      : { on: [2, 1], bright: [2, 2], ct: [2, 3], color: [2, 4] };
  }
  if (kind === 'plug') return { on: [2, 1] };
  if (kind === 'sensor') return { temp: [2, 1], hum: [2, 2], battery: [3, 1] };
  if (kind === 'contact') return { contact: [2, 1], battery: [3, 1] };
  if (kind === 'cover') return { position: [2, 2] };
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
    if (vals.on != null) st.switch_led = !!vals.on;
    st.work_mode = vals.color != null && num(vals.color) > 0 ? 'colour' : 'white';
    if (num(vals.bright) != null) st.bright_value_v2 = clamp(Math.round(num(vals.bright) * 10), 10, 1000);
    if (num(vals.ct) != null && num(vals.ct) > 0) st.temp_value_v2 = clamp(Math.round((num(vals.ct) - 2500) / 4), 0, 1000);
    if (num(vals.color) != null && num(vals.color) > 0) st.colour_data_v2 = rgbToHsv(num(vals.color));
  } else if (kind === 'plug') {
    if (vals.on != null) st.switch_1 = !!vals.on;
  } else if (kind === 'sensor') {
    if (num(vals.temp) != null) st.va_temperature = Math.round(num(vals.temp) * 10);
    if (num(vals.hum) != null) st.va_humidity = Math.round(num(vals.hum));
    if (num(vals.battery) != null) st.battery_percentage = clamp(Math.round(num(vals.battery)), 0, 100);
  } else if (kind === 'contact') {
    if (vals.contact != null) st.doorcontact_state = vals.contact === true || vals.contact === 1 || vals.contact === 'open';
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
  const homes = await apiCall(c, 'v2/homeroom/gethome', { fg: true, fetch_share: true, fetch_share_dev: true, limit: 300, app_ver: 7 });
  const homeList = (homes && homes.homelist) || [];
  const targets = homeList.map((h) => ({ home_id: h.id, home_owner: slot.session.userId }));
  try {
    const cnt = await apiCall(c, 'v2/user/get_device_cnt', { fetch_own: true, fetch_share: true });
    for (const h of ((cnt && cnt.share && cnt.share.share_family) || [])) targets.push({ home_id: h.home_id, home_owner: h.home_owner });
  } catch (e) { /* shared homes are best-effort */ }

  const raw = [];
  const seen = new Set();
  for (const t of targets) {
    const r = await apiCall(c, 'v2/home/home_device_list', {
      home_owner: Number(t.home_owner) || t.home_owner, home_id: Number(t.home_id) || t.home_id,
      limit: 200, get_split_device: true, support_smart_home: true
    });
    for (const d of ((r && r.device_info) || [])) {
      if (!d || !d.did || seen.has(String(d.did))) continue;
      seen.add(String(d.did)); raw.push(d);
    }
  }
  // Batch MIoT prop reads for supported kinds (chunked; failures = no status).
  const want = [];
  for (const d of raw) {
    const { kind } = classify(d.model);
    for (const [name, [siid, piid]] of Object.entries(propsFor(d.model, kind))) {
      want.push({ did: String(d.did), siid, piid, name });
    }
  }
  const valsByDid = new Map();
  for (let i = 0; i < want.length; i += 100) {
    const chunk = want.slice(i, i + 100);
    try {
      const r = await apiCall(c, 'miotspec/prop/get', { params: chunk.map(({ did, siid, piid }) => ({ did, siid, piid })) });
      const items = Array.isArray(r) ? r : [];
      items.forEach((item, idx) => {
        if (!item || (item.code != null && item.code !== 0) || item.value == null) return;
        const req = chunk[idx] || {};
        const did = String(item.did || req.did || '');
        const name = req.name || (chunk.find((x) => x.did === did && x.siid === item.siid && x.piid === item.piid) || {}).name;
        if (!did || !name) return;
        if (!valsByDid.has(did)) valsByDid.set(did, {});
        valsByDid.get(did)[name] = item.value;
      });
    } catch (e) { if (e instanceof TuyaError && e.status === 401) throw e; }
  }

  slot.devices = new Map();
  return raw.map((d) => {
    const { kind, category } = classify(d.model);
    const rawId = rawIdOf(d.did);
    slot.devices.set(rawId, { did: String(d.did), model: d.model || '', kind });
    const supported = kind !== 'generic';
    return {
      id: 'yl-' + rawId,
      name: d.name || d.model || 'Xiaomi device',
      category,
      product: ['Xiaomi', d.model].filter(Boolean).join(' '),
      online: d.isOnline != null ? !!d.isOnline : (d.online != null ? !!d.online : true),
      supported, kind,
      status: supported ? statusOf(kind, valsByDid.get(String(d.did)) || {}) : {}
    };
  });
}

async function command(creds, rawId, commands) {
  const c = credsOf(creds);
  const slot = await sessionFor(c);
  let dev = slot.devices.get(String(rawId));
  if (!dev) { await listDevices(c); dev = slot.devices.get(String(rawId)); }
  if (!dev) throw new TuyaError('That Xiaomi device was not found in this account/region.', 'not_found', 404);
  const props = propsFor(dev.model, dev.kind);
  const set = [];
  const push = (name, value) => { if (props[name]) set.push({ did: dev.did, siid: props[name][0], piid: props[name][1], value }); };
  for (const cmd of commands || []) {
    if (!cmd) continue;
    const v = cmd.value;
    if (/^switch(_led|_1)?$/.test(cmd.code) && typeof v === 'boolean' && props.on) push('on', v);
    else if (/^bright_value(_v2)?$/.test(cmd.code) && num(v) != null && props.bright) { push('on', true); push('bright', clamp(Math.round(num(v) / 10), 1, 100)); }
    else if (/^temp_value(_v2)?$/.test(cmd.code) && num(v) != null && props.ct) { push('on', true); push('ct', Math.round(2500 + clamp(num(v), 0, 1000) * 4)); }
    else if (/^colour_data(_v2)?$/.test(cmd.code) && v && typeof v === 'object' && props.color) {
      push('on', true); push('color', hsvToRgb(num(v.h) || 0, num(v.s) || 0, num(v.v) == null ? 1000 : num(v.v)));
      if (num(v.v) != null && props.bright) push('bright', clamp(Math.round(num(v.v) / 10), 1, 100));
    } else if (cmd.code === 'percent_control' && num(v) != null && props.position) push('position', clamp(Math.round(num(v)), 0, 100));
    else if (cmd.code === 'control' && props.position && ['open', 'close', 'stop'].includes(v) && v !== 'stop') push('position', v === 'open' ? 100 : 0);
  }
  if (!set.length) throw new TuyaError('No applicable command for this Xiaomi device.', 'unsupported', 400);
  const r = await apiCall(c, 'miotspec/prop/set', { params: set });
  const items = Array.isArray(r) ? r : [];
  if (items.length && items.every((i) => i && i.code != null && i.code !== 0)) {
    throw new TuyaError('Xiaomi device refused the command (' + items[0].code + ').', items[0].code, 502);
  }
  return true;
}

module.exports = {
  id: 'yeelight', name: 'Yeelight / Xiaomi', prefix: 'yl-',
  fields: [
    { key: 'email', label: 'Xiaomi email', type: 'email', required: true },
    { key: 'password', label: 'Xiaomi password', type: 'password', required: true },
    { key: 'region', label: 'Region (sg, de, us, cn, i2)', type: 'text', required: false }
  ],
  env: { email: 'XIAOMI_EMAIL', password: 'XIAOMI_PASSWORD', region: 'XIAOMI_REGION' },
  note: 'Unofficial Mi Home cloud sign-in. Xiaomi often demands captcha/2FA for password sign-in from servers — if linking fails that way, verify in the Xiaomi Home app and retry. Region must match the region chosen in the app when devices were paired.',
  labelOf: (c) => c.email,
  listDevices, command
};
