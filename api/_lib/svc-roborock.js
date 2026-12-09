// Roborock cloud (unofficial, reverse-engineered as in python-roborock),
// per household. HTTPS REST covers login, region detection and home/device
// data (with Hawk signing), and that is what this module implements:
// vacuums are listed with online state, cleaning state and battery from
// the home-data deviceStatus map.
//
// Control is NOT implemented, honestly: start/pause/dock and live status
// for Roborock vacuums go over the cloud MQTT broker (V1 JSON-RPC or the
// A01/B01 DPS protocols, encrypted per device), not REST — python-roborock
// and every other client use MQTT for commands, and REST only exposes
// onboarding, home data, schedules/jobs and routines. A short-lived
// serverless function also cannot hold the single long-lived MQTT
// connection Roborock expects (repeated fresh sessions trip an
// account-level rate limit that locks out the phone app too). Devices are
// therefore shown read-only and command() refuses switch commands
// with 501 instead of pretending.
//
// Login: email + password (legacy /api/v1/login, still present in
// python-roborock; accounts with two-step verification will fail it), or
// the current email-code flow: set Email code to "send", save, then replace
// it with the 6-digit code from your inbox and save again. The resulting
// session (token + rriot) is persisted via saveCreds so later polls do not
// log in again — Roborock rate-limits logins and home-data hard
// (python-roborock self-limits to ~40 home-data calls/day), so the device
// list is also cached in-module for 3 minutes.
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

const BASE_URLS = {
  us: 'https://usiot.roborock.com',
  eu: 'https://euiot.roborock.com',
  cn: 'https://cniot.roborock.com',
  ru: 'https://ruiot.roborock.com'
};
const TIMEOUT_MS = 10000;
const LIST_CACHE_MS = 180000;

const sessionCache = new Map(); // creds hash -> {userData, baseUrl}
const sessionPending = new Map(); // creds hash -> Promise, so parallel calls share one login
const listCache = new Map();    // creds hash -> {at, devices}
const credsHash = (c) => crypto.createHash('sha256')
  .update([c.email || '', c.password || '', c.emailCode || '', c.session || ''].join('|'))
  .digest('hex');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

// Stable per-account client id (python-roborock uses a random device
// identifier; a stable one avoids looking like a new device every cold
// start): header_clientid = base64(md5(email + deviceIdentifier)).
function headerClientId(email) {
  const deviceId = crypto.createHash('sha256').update(String(email)).digest('hex').slice(0, 16);
  return crypto.createHash('md5').update(String(email) + deviceId).digest('base64');
}

async function http(method, url, { headers, params, form } = {}) {
  let full = url;
  if (params) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) qs.set(k, v);
    full += '?' + qs.toString();
  }
  let res;
  try {
    res = await globalThis.fetch(full, {
      method,
      headers: Object.assign(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}, headers || {}),
      body: form ? new URLSearchParams(form).toString() : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (e) {
    throw new TuyaError('Could not reach Roborock (' + (e && e.message ? e.message : 'network error') + ').', 'roborock_unreachable', 502);
  }
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* non-JSON body */ }
  return { status: res.status, json };
}

// Roborock REST envelopes: {code:200, data:...} on the login hosts,
// {success:true, result:...} on the Hawk-signed api hosts.
function loginData(r, what) {
  if (!r.json || r.json.code !== 200) {
    const code = r.json && r.json.code;
    const msg = (r.json && r.json.msg) || ('HTTP ' + r.status);
    if (code === 2018) throw new TuyaError('Roborock rejected the email code — it may have expired. Set Email code to "send", save, then enter the new code.', 'roborock_unauthorized', 401);
    if (code === 2008 || code === 3039) throw new TuyaError('No Roborock account for that email in this region. Check the email and region (Mi Home accounts do not work).', 'roborock_unauthorized', 401);
    if (code === 9002) throw new TuyaError('Roborock is rate-limiting login codes for this account. Wait a while before requesting another.', 'roborock_rate_limited', 429);
    if (code === 3006 || code === 3009) throw new TuyaError('Roborock needs the user agreement accepted in the Roborock app before API login works.', 'roborock_unauthorized', 401);
    throw new TuyaError('Roborock ' + what + ' failed (' + msg + (code ? ', code ' + code : '') + '). Check the email/password; accounts with two-step verification must use the email-code flow instead.', 'roborock_unauthorized', 401);
  }
  return r.json.data;
}

// Find which regional cluster hosts the account (and its country, needed
// by the v4 code login). A user-picked region is tried first.
async function detectRegion(c) {
  const order = [];
  const picked = String(c.region || '').toLowerCase();
  if (BASE_URLS[picked]) order.push(BASE_URLS[picked]);
  for (const u of Object.values(BASE_URLS)) if (!order.includes(u)) order.push(u);
  for (const base of order) {
    const r = await http('POST', base + '/api/v1/getUrlByEmail', {
      params: { email: c.email, needtwostepauth: 'false' }
    });
    if (r.json && r.json.code === 200 && r.json.data &&
        (r.json.data.countrycode != null || r.json.data.country != null)) {
      return {
        baseUrl: r.json.data.url || base,
        country: r.json.data.country || null,
        countryCode: r.json.data.countrycode || null
      };
    }
    if (r.json && r.json.code === 2003) {
      throw new TuyaError('That Roborock email address looks malformed.', 'roborock_unauthorized', 401);
    }
  }
  throw new TuyaError('No Roborock account found for that email in any region. Check the email (Mi Home accounts do not work).', 'roborock_unauthorized', 401);
}

async function requestEmailCode(c, region) {
  const headers = { header_clientid: headerClientId(c.email), header_clientlang: 'en' };
  if (region.country && region.countryCode) {
    const r = await http('POST', region.baseUrl + '/api/v4/email/code/send', {
      headers, params: { email: c.email, type: 'login', platform: '' }
    });
    loginData(r, 'code request');
  } else {
    const r = await http('POST', region.baseUrl + '/api/v1/sendEmailCode', {
      headers, params: { username: c.email, type: 'auth' }
    });
    loginData(r, 'code request');
  }
}

async function login(c, region) {
  const headers = { header_clientid: headerClientId(c.email) };
  if (c.password) {
    const r = await http('POST', region.baseUrl + '/api/v1/login', {
      headers,
      params: { username: c.email, password: c.password, needtwostepauth: 'false' }
    });
    return loginData(r, 'password login');
  }
  // Email-code login: v4 (with key signing) when the country is known,
  // legacy v1 otherwise — mirroring python-roborock.
  if (region.country && region.countryCode) {
    const ks = crypto.randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 16)
      .padEnd(16, '0');
    const sign = await http('POST', region.baseUrl + '/api/v3/key/sign', {
      headers, params: { s: ks }
    });
    const k = sign.json && sign.json.data && sign.json.data.k;
    if (!k) throw new TuyaError('Roborock key signing failed; try the email code again.', 'roborock_error', 502);
    const r = await http('POST', region.baseUrl + '/api/v4/auth/email/login/code', {
      headers: Object.assign({}, headers, {
        'x-mercy-ks': ks, 'x-mercy-k': k,
        header_clientlang: 'en', header_appversion: '4.54.02',
        header_phonesystem: 'iOS', header_phonemodel: 'iPhone16,1'
      }),
      form: {
        country: region.country, countryCode: region.countryCode,
        email: c.email, code: c.emailCode, majorVersion: '14', minorVersion: '0'
      }
    });
    return loginData(r, 'code login');
  }
  const r = await http('POST', region.baseUrl + '/api/v1/loginWithCode', {
    headers,
    params: { username: c.email, verifycode: c.emailCode, verifycodetype: 'AUTH_EMAIL_CODE' }
  });
  return loginData(r, 'code login');
}

// Resolve {userData, baseUrl}, reusing the persisted session when present
// and only logging in when there is none (logins are rate-limited).
function session(creds, saveCreds) {
  const key = credsHash(creds || {});
  if (!sessionPending.has(key)) {
    sessionPending.set(key, sessionInner(creds, saveCreds)
      .finally(() => sessionPending.delete(key)));
  }
  return sessionPending.get(key);
}
async function sessionInner(creds, saveCreds) {
  const c = creds || {};
  if (!c.email) {
    throw new TuyaError('Roborock needs your Roborock account email plus a password or an email code.', 'roborock_not_configured', 401);
  }
  const key = credsHash(c);
  const cached = sessionCache.get(key);
  if (cached) return cached;

  if (c.session) {
    try {
      const saved = JSON.parse(c.session);
      if (saved && saved.userData && saved.userData.token && saved.userData.rriot) {
        const s = { userData: saved.userData, baseUrl: saved.baseUrl };
        sessionCache.set(key, s);
        return s;
      }
    } catch (e) { /* fall through to login */ }
  }
  if (!c.password && !c.emailCode) {
    throw new TuyaError('Roborock needs a password, or set Email code to "send" and save to have a login code emailed to you.', 'roborock_not_configured', 401);
  }
  const region = await detectRegion(c);
  if (!c.password && String(c.emailCode).toLowerCase() === 'send') {
    await requestEmailCode(c, region);
    throw new TuyaError('Roborock emailed you a login code. Replace Email code "send" with that code and save again.', 'roborock_code_sent', 401);
  }
  const userData = await login(c, region);
  if (!userData || !userData.token || !userData.rriot || !userData.rriot.r || !userData.rriot.r.a) {
    throw new TuyaError('Roborock login did not return a usable session.', 'roborock_unauthorized', 401);
  }
  const s = { userData, baseUrl: region.baseUrl };
  sessionCache.set(key, s);
  if (typeof saveCreds === 'function') {
    // Persist the session so polls never re-login; clear the spent code.
    await saveCreds(Object.assign({}, c, {
      emailCode: '',
      session: JSON.stringify({ userData, baseUrl: region.baseUrl })
    }));
  }
  return s;
}

// Hawk signing for the api hosts, as in python-roborock:
// mac = base64(HMAC-SHA256(rriot.h, u:s:nonce:ts:md5(path):md5(params):md5(form)))
function hawk(rriot, path, params) {
  const ts = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(6).toString('base64url');
  const extra = params
    ? md5(Object.keys(params).sort().map((k) => k + '=' + params[k]).join('&'))
    : '';
  const pre = [rriot.u, rriot.s, nonce, String(ts), md5(path), extra, ''].join(':');
  const mac = crypto.createHmac('sha256', rriot.h).update(pre).digest('base64');
  return 'Hawk id="' + rriot.u + '",s="' + rriot.s + '",ts="' + ts +
    '",nonce="' + nonce + '",mac="' + mac + '"';
}

async function homeData(creds, saveCreds) {
  const s = await session(creds, saveCreds);
  const headers = {
    header_clientid: headerClientId(creds.email),
    Authorization: s.userData.token
  };
  const detail = await http('GET', s.baseUrl + '/api/v1/getHomeDetail', { headers });
  if (!detail.json || detail.json.code !== 200 || !detail.json.data) {
    // Session expired/revoked: drop it and, if we still have a password,
    // log in once more; code-only accounts must request a fresh code.
    sessionCache.delete(credsHash(creds));
    if (creds.password) {
      const fresh = Object.assign({}, creds, { session: '' });
      const s2 = await session(fresh, saveCreds);
      return homeDataWith(s2, creds);
    }
    throw new TuyaError('The saved Roborock session has expired. Set Email code to "send", save, then enter the emailed code to log in again.', 'roborock_unauthorized', 401);
  }
  return homeDataWith(s, creds, detail.json.data.rrHomeId);
}

async function homeDataWith(s, creds, homeId) {
  if (homeId === undefined) {
    const detail = await http('GET', s.baseUrl + '/api/v1/getHomeDetail', {
      headers: { header_clientid: headerClientId(creds.email), Authorization: s.userData.token }
    });
    if (!detail.json || detail.json.code !== 200 || !detail.json.data) {
      throw new TuyaError('Roborock session is no longer valid. Log in again with a password or a fresh email code.', 'roborock_unauthorized', 401);
    }
    homeId = detail.json.data.rrHomeId;
  }
  const rriot = s.userData.rriot;
  const apiBase = String(rriot.r.a || '').replace(/\/$/, '');
  let host = '';
  try { host = new URL(apiBase).hostname; } catch (e) { /* handled below */ }
  if (!/(^|\.)roborock\.com$/.test(host)) {
    throw new TuyaError('Roborock returned an unexpected API host; refusing to use it.', 'roborock_error', 502);
  }
  const path = '/v3/user/homes/' + homeId;
  const r = await http('GET', apiBase + path, {
    headers: { Authorization: hawk(rriot, path) }
  });
  if (!r.json || !r.json.success || !r.json.result) {
    throw new TuyaError('Roborock home data request failed' +
      (r.json && r.json.msg ? ' (' + r.json.msg + ')' : '') + '.', 'roborock_error', 502);
  }
  return r.json.result;
}

// deviceStatus keys are product-schema ids; resolve state/battery through
// the schema (falling back to the classic V1 ids 121/122).
function statusOf(device, product) {
  const ds = device.deviceStatus || {};
  const schema = (product && Array.isArray(product.schema)) ? product.schema : [];
  const idFor = (code, fallback) => {
    const hit = schema.find((x) => x && x.code === code);
    return hit ? String(hit.id) : fallback;
  };
  const state = num(ds[idFor('state', '121')]);
  const battery = num(ds[idFor('battery', '122')]);
  // V1 state enum: 5 cleaning, 11 spot, 17 zoned, 18 segment cleaning.
  const out = { switch: state !== null && [5, 11, 17, 18].includes(state) };
  if (battery !== null) out.battery_percentage = Math.max(0, Math.min(100, Math.round(battery)));
  return out;
}

async function listDevices(creds, saveCreds) {
  const key = credsHash(creds || {});
  const hit = listCache.get(key);
  if (hit && Date.now() - hit.at < LIST_CACHE_MS) return hit.devices;
  const home = await homeData(creds, saveCreds);
  const products = new Map((home.products || []).map((p) => [p.id, p]));
  const devices = [].concat(home.devices || [], home.receivedDevices || home.received_devices || []);
  const out = [];
  for (const d of devices) {
    if (!d || !d.duid || !/^[A-Za-z0-9_-]{1,60}$/.test(String(d.duid))) continue;
    const product = products.get(d.productId) || {};
    const vacuum = /vacuum/i.test(product.category || '') || /vacuum/i.test(product.model || '');
    out.push({
      id: 'rb-' + d.duid,
      name: d.name || product.name || 'Roborock device',
      category: vacuum ? 'sd' : 'cz',
      product: ['Roborock', product.name || product.model].filter(Boolean).join(' '),
      online: d.online === true,
      // Read-only over HTTPS: start/pause/dock require Roborock's MQTT
      // broker, which this module deliberately does not fake. Still
      // supported:true so the tile shows state/battery; command() refuses.
      supported: vacuum,
      kind: vacuum ? 'vacuum' : 'generic',
      status: vacuum ? statusOf(d, product) : {}
    });
  }
  listCache.set(key, { at: Date.now(), devices: out });
  return out;
}

async function command(creds, rawId, commands, saveCreds) {
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(String(rawId || ''))) {
    throw new TuyaError('Unknown Roborock device.', 'bad_request', 400);
  }
  const wantsSwitch = (commands || []).some((c) => c &&
    /^switch(_\d+)?$/.test(c.code) && typeof c.value === 'boolean');
  if (!wantsSwitch) {
    throw new TuyaError('That command does not apply to a Roborock vacuum.', 'bad_request', 400);
  }
  throw new TuyaError('Roborock start/dock control runs over Roborock\'s MQTT cloud, not HTTPS, so it is not available here yet. The vacuum is shown read-only (state and battery); use the Roborock app to start or dock it.', 'roborock_mqtt_required', 501);
}

module.exports = {
  id: 'roborock',
  name: 'Roborock',
  prefix: 'rb-',
  fields: [
    { key: 'email', label: 'Roborock account email', type: 'email', required: true, help: 'The email you sign in to the Roborock app with (not Mi Home).' },
    { key: 'password', label: 'Password', type: 'password', required: false, help: 'Works for accounts without two-step verification. Leave blank to use an email code instead.' },
    { key: 'emailCode', label: 'Email code', type: 'text', required: false, help: 'No password? Enter send, save, then replace it with the 6-digit code Roborock emails you and save again.' },
    { key: 'region', label: 'Region (optional)', type: 'text', required: false, help: 'us, eu, cn or ru. Leave blank to auto-detect from the email.' }
  ],
  env: {
    email: 'ROBOROCK_EMAIL',
    password: 'ROBOROCK_PASSWORD',
    emailCode: 'ROBOROCK_EMAIL_CODE',
    region: 'ROBOROCK_REGION'
  },
  note: 'Unofficial Roborock cloud login (same protocol as python-roborock). Enter your Roborock app email and password, or use an email code: set Email code to send, save, then replace it with the code from your inbox and save again (needed if two-step verification is on). Region is auto-detected. IMPORTANT: vacuums are READ-ONLY here — Roborock start/pause/dock commands travel over its MQTT cloud, not HTTPS, and a serverless function cannot hold the persistent MQTT session Roborock expects without tripping account rate limits, so this integration shows cleaning state and battery only. Status refreshes at most every 3 minutes to stay inside Roborock\'s login/home-data rate limits.',
  labelOf: (c) => (c && c.email ? String(c.email) : 'Roborock'),
  listDevices,
  command
};
