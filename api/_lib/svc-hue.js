// Philips Hue via the Hue Remote (cloud-to-cloud) API, per household.
//
// There is no shared TuyaMinimal Hue app: Hue requires every integration to
// register its own "Remote Hue API app" in the Hue developer portal, so each
// household brings its own clientId/clientSecret plus either a one-time
// authorization code (exchanged here for a refresh token) or a refresh token
// obtained elsewhere. The bridge "username" (whitelist entry / application
// key) does NOT need the physical link button when coming through the remote
// API: with a valid access token we PUT {"linkbutton":true} to the relayed
// config endpoint and immediately POST {"devicetype":...} to create one, then
// persist it via saveCreds. Lights/groups are then read and controlled over
// CLIP v1 through https://api.meethue.com/bridge/<username>/...
//
// Token lifetimes (Hue docs): access ~7 days, refresh ~112 days, and every
// refresh rotates BOTH tokens and invalidates the old pair, so the new
// refresh token (and the access token + expiry, to avoid needless rotation
// on cold starts) is persisted through saveCreds whenever it changes.
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

const API = 'https://api.meethue.com';
const TIMEOUT_MS = 10000;

// In-module token cache, keyed by a hash of the credentials that produced it
// so households never share tokens on a warm serverless instance.
const tokenCache = new Map(); // hash -> {accessToken, refreshToken, username, expiresAt, base}
const sessionPending = new Map(); // hash -> Promise, so parallel calls share one code exchange
const credsHash = (c) => crypto.createHash('sha256')
  .update([c.clientId || '', c.clientSecret || '', c.refreshToken || '', c.authCode || ''].join('|'))
  .digest('hex');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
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
    throw new TuyaError('Could not reach Philips Hue (' + (e && e.message ? e.message : 'network error') + ').', 'hue_unreachable', 502);
  }
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* non-JSON error body */ }
  return { status: res.status, json, text };
}

// CLIP v1 errors come back as [{error:{type,address,description}}] with a
// 200 status; type 1 = unauthorized user, 101 = link button not pressed.
function clipError(json) {
  if (Array.isArray(json)) {
    const e = json.find((x) => x && x.error);
    if (e) return e.error;
  }
  return null;
}

function requireCreds(creds) {
  const c = creds || {};
  if (!c.clientId || !c.clientSecret) {
    throw new TuyaError('Philips Hue needs your own Hue developer app Client ID and Client Secret (developers.meethue.com → My apps → Add new Remote Hue API app).', 'hue_not_configured', 401);
  }
  if (!c.refreshToken && !c.authCode && !c.accessToken) {
    throw new TuyaError('Philips Hue needs an authorization code or a refresh token: approve your Hue app in the browser (see the setup note) and paste the code from the redirect URL.', 'hue_not_configured', 401);
  }
  return c;
}

// Exchange an authorization code, or refresh. Both hit the v2 OAuth token
// endpoint with HTTP Basic client credentials; the old /oauth2/* endpoints
// were deprecated in 2020 and are gone.
async function tokenRequest(c, form) {
  const basic = Buffer.from(c.clientId + ':' + c.clientSecret).toString('base64');
  const r = await http('POST', API + '/v2/oauth2/token', {
    headers: { Authorization: 'Basic ' + basic }, form
  });
  if (r.status !== 200 || !r.json || !r.json.access_token) {
    const detail = (r.json && (r.json.error_description || r.json.error)) || ('HTTP ' + r.status);
    throw new TuyaError('Philips Hue rejected the credentials (' + detail + '). Check the Client ID/Secret and use a fresh authorization code or refresh token — codes and rotated refresh tokens can only be used once.', 'hue_unauthorized', 401);
  }
  return r.json;
}

// Create the bridge username through the remote relay (no physical link
// button): enable the virtual link button, then create the whitelist entry
// within ~30 s. Current docs use /route/api..., older guides /bridge...;
// try the documented route first and fall back.
async function createUsername(accessToken) {
  const headers = { Authorization: 'Bearer ' + accessToken };
  for (const base of [API + '/route/api', API + '/bridge']) {
    const put = await http('PUT', base + '/0/config', { headers, body: { linkbutton: true } });
    if (put.status === 401 || put.status === 403) break;
    if (put.status >= 400) continue;
    const post = await http('POST', base, { headers, body: { devicetype: 'tuyaminimal' } });
    const ok = Array.isArray(post.json) && post.json.find((x) => x && x.success && x.success.username);
    if (ok) return ok.success.username;
    const err = clipError(post.json);
    if (err && err.type !== 101) break;
  }
  throw new TuyaError('Philips Hue accepted the token but would not create a bridge username. Make sure the Hue Bridge is online and linked to the same Hue account you approved, then try again.', 'hue_no_username', 502);
}

// Resolve a usable {accessToken, username, base} for these credentials,
// exchanging/refreshing/creating as needed and persisting anything new.
function session(creds, saveCreds) {
  const key = credsHash(requireCreds(creds));
  if (!sessionPending.has(key)) {
    sessionPending.set(key, sessionInner(creds, saveCreds)
      .finally(() => sessionPending.delete(key)));
  }
  return sessionPending.get(key);
}
async function sessionInner(creds, saveCreds) {
  const c = requireCreds(creds);
  const key = credsHash(c);
  const cached = tokenCache.get(key);
  if (cached && cached.accessToken && cached.username && cached.expiresAt > Date.now() + 60000) return cached;

  let accessToken = c.accessToken || '';
  let refreshToken = c.refreshToken || '';
  let expiresAt = Number(c.accessExpiresAt) || 0;
  let username = c.username || (cached && cached.username) || '';
  let changed = false;

  if (!accessToken || expiresAt <= Date.now() + 60000) {
    let tok;
    if (refreshToken) {
      tok = await tokenRequest(c, { grant_type: 'refresh_token', refresh_token: refreshToken });
    } else {
      const form = { grant_type: 'authorization_code', code: c.authCode };
      if (c.redirectUri) form.redirect_uri = c.redirectUri;
      tok = await tokenRequest(c, form);
    }
    accessToken = tok.access_token;
    if (tok.refresh_token) refreshToken = tok.refresh_token;
    expiresAt = Date.now() + (Number(tok.expires_in) || 7 * 24 * 3600) * 1000;
    changed = true;
  }
  if (!username) {
    username = await createUsername(accessToken);
    changed = true;
  }
  const s = {
    accessToken, refreshToken, username, expiresAt,
    base: (cached && cached.base) || API + '/bridge/' + encodeURIComponent(username)
  };
  tokenCache.set(key, s);
  if (changed && typeof saveCreds === 'function') {
    // Persist the rotated pair + username; the one-time code is spent.
    await saveCreds(Object.assign({}, c, {
      refreshToken, accessToken, accessExpiresAt: expiresAt, username, authCode: ''
    }));
  }
  return s;
}

// Authenticated CLIP v1 call. /bridge/<username>/... is the classic remote
// base; some bridges/accounts only answer under /route/api/<username>/...,
// so a 404 flips the cached base once.
async function clip(creds, saveCreds, method, path, body) {
  const s = await session(creds, saveCreds);
  const headers = { Authorization: 'Bearer ' + s.accessToken };
  let r = await http(method, s.base + path, { headers, body });
  if (r.status === 404 && s.base.includes('/bridge/')) {
    s.base = API + '/route/api/' + encodeURIComponent(s.username);
    r = await http(method, s.base + path, { headers, body });
  }
  if (r.status === 401 || r.status === 403) {
    tokenCache.delete(credsHash(requireCreds(creds)));
    throw new TuyaError('Philips Hue rejected the access token or bridge username. Re-approve your Hue app and paste a fresh authorization code.', 'hue_unauthorized', 401);
  }
  const err = clipError(r.json);
  if (err) {
    if (err.type === 1) throw new TuyaError('Philips Hue bridge username is not authorized on this bridge. Clear the Username field so a new one is created.', 'hue_unauthorized', 401);
    throw new TuyaError('Philips Hue error: ' + (err.description || ('type ' + err.type)) + '.', 'hue_error', 502);
  }
  if (r.status >= 400 || r.json === null) {
    throw new TuyaError('Philips Hue request failed (HTTP ' + r.status + ').', 'hue_error', 502);
  }
  return r.json;
}

// Tuya temp_value_v2: 0 = warmest, 1000 = coolest. Hue ct is mirek
// (500 = 2000K warm, 153 = ~6500K cool), so the scale runs backwards.
const tempToCt = (v) => Math.round(500 - (clamp(v, 0, 1000) / 1000) * (500 - 153));
const ctToTemp = (ct) => Math.round(clamp((500 - ct) / (500 - 153), 0, 1) * 1000);
const briToBright = (bri) => clamp(Math.round((bri / 254) * 1000), 10, 1000);
const brightToBri = (v) => clamp(Math.round((clamp(v, 10, 1000) / 1000) * 254), 1, 254);

function lightStatus(state, type) {
  const st = state || {};
  if (/plug|socket/i.test(type || '')) return { switch_1: !!st.on };
  const out = { switch_led: !!st.on };
  const colour = st.colormode === 'hs' || st.colormode === 'xy' || /color light/i.test(type || '');
  out.work_mode = st.colormode === 'ct' ? 'white' : (colour ? 'colour' : 'white');
  if (num(st.bri) !== null) out.bright_value_v2 = briToBright(st.bri);
  if (num(st.ct) !== null) out.temp_value_v2 = ctToTemp(st.ct);
  if (num(st.hue) !== null && num(st.sat) !== null) {
    out.colour_data_v2 = {
      h: Math.round((st.hue / 65535) * 360) % 360,
      s: Math.round((st.sat / 254) * 1000),
      v: num(st.bri) !== null ? briToBright(st.bri) : 1000
    };
  }
  return out;
}

async function listDevices(creds, saveCreds) {
  const [lights, groups] = await Promise.all([
    clip(creds, saveCreds, 'GET', '/lights'),
    clip(creds, saveCreds, 'GET', '/groups').catch(() => ({}))
  ]);
  const out = [];
  for (const [id, l] of Object.entries(lights || {})) {
    if (!l || typeof l !== 'object') continue;
    const plug = /plug|socket/i.test(l.type || '');
    out.push({
      id: 'hu-l' + id,
      name: l.name || ('Hue light ' + id),
      category: plug ? 'cz' : 'dj',
      product: ['Philips Hue', l.type, l.modelid].filter(Boolean).join(' '),
      online: !l.state || l.state.reachable !== false,
      supported: true,
      kind: plug ? 'plug' : 'light',
      status: lightStatus(l.state, l.type)
    });
  }
  for (const [id, g] of Object.entries(groups || {})) {
    if (!g || typeof g !== 'object' || !Array.isArray(g.lights) || !g.lights.length) continue;
    // Luminaire/LightSource are multi-source fixtures already listed as
    // individual lights; rooms, zones and light groups are the useful ones.
    if (/luminaire|lightsource/i.test(g.type || '')) continue;
    const action = Object.assign({}, g.action || {}, {
      on: g.state ? !!g.state.any_on : !!(g.action && g.action.on)
    });
    out.push({
      id: 'hu-g' + id,
      name: g.name || ('Hue group ' + id),
      category: 'dj',
      product: 'Philips Hue ' + (g.type || 'group'),
      online: true,
      supported: true,
      kind: 'group',
      status: lightStatus(action, 'Extended color light')
    });
  }
  return out;
}

// Tuya-style commands -> CLIP v1 state/action body. Null = nothing applies.
function stateBody(commands) {
  const body = {};
  let workMode = null;
  for (const c of commands || []) {
    if (!c) continue;
    if (/^switch(_led|_1)?$/.test(c.code) && typeof c.value === 'boolean') body.on = c.value;
    else if (/^bright_value(_v2)?$/.test(c.code) && num(c.value) !== null) {
      body.on = true; body.bri = brightToBri(c.value);
    } else if (/^temp_value(_v2)?$/.test(c.code) && num(c.value) !== null) {
      body.on = true; body.ct = tempToCt(c.value);
    } else if (/^colour_data(_v2)?$/.test(c.code) && c.value && typeof c.value === 'object') {
      body.on = true;
      body.hue = Math.round((clamp(num(c.value.h) || 0, 0, 360) / 360) * 65535) % 65536;
      body.sat = clamp(Math.round(((num(c.value.s) || 0) / 1000) * 254), 0, 254);
      if (num(c.value.v) !== null) body.bri = brightToBri(c.value.v);
    } else if (c.code === 'work_mode' && typeof c.value === 'string') workMode = c.value;
  }
  return { body, workMode };
}

async function command(creds, rawId, commands, saveCreds) {
  const m = /^([lg])(\d{1,10})$/.exec(String(rawId || ''));
  if (!m) throw new TuyaError('Unknown Philips Hue device.', 'bad_request', 400);
  const { body, workMode } = stateBody(commands);
  const isGroup = m[1] === 'g';
  const path = isGroup ? '/groups/' + m[2] + '/action' : '/lights/' + m[2] + '/state';
  if (workMode && body.ct === undefined && body.hue === undefined) {
    // Switching white/colour alone: re-apply the light's own last ct or
    // hue/sat so the mode actually changes without inventing a colour.
    const cur = await clip(creds, saveCreds, 'GET', isGroup ? '/groups/' + m[2] : '/lights/' + m[2]);
    const st = (cur && (cur.action || cur.state)) || {};
    body.on = true;
    if (workMode === 'white') body.ct = num(st.ct) !== null ? st.ct : 366;
    else if (workMode === 'colour' || workMode === 'color') {
      if (num(st.hue) !== null) body.hue = st.hue;
      if (num(st.sat) !== null) body.sat = st.sat;
      if (body.hue === undefined) { body.hue = 0; body.sat = 254; }
    } else {
      throw new TuyaError('Philips Hue does not support work_mode "' + workMode + '".', 'bad_request', 400);
    }
  }
  if (!Object.keys(body).length) {
    throw new TuyaError('That command does not apply to a Philips Hue light.', 'bad_request', 400);
  }
  // Dimmable/white-only lights reject hue/sat/ct they cannot do; CLIP
  // applies the rest and reports per-attribute errors, which clip() would
  // turn into a failure even though on/bri worked. Retry once with only
  // on/bri when colour attributes were refused.
  try {
    await clip(creds, saveCreds, 'PUT', path, body);
  } catch (e) {
    const simple = {};
    if (body.on !== undefined) simple.on = body.on;
    if (body.bri !== undefined) simple.bri = body.bri;
    if (!Object.keys(simple).length || Object.keys(simple).length === Object.keys(body).length) throw e;
    await clip(creds, saveCreds, 'PUT', path, simple);
  }
  return true;
}

module.exports = {
  id: 'hue',
  name: 'Philips Hue',
  prefix: 'hu-',
  fields: [
    { key: 'clientId', label: 'Hue app Client ID', type: 'text', required: true, help: 'From your own Remote Hue API app at developers.meethue.com → My apps.' },
    { key: 'clientSecret', label: 'Hue app Client Secret', type: 'password', required: true },
    { key: 'authCode', label: 'Authorization code (one-time)', type: 'password', required: false, help: 'Approve your app in the browser (see note), then paste the code= value from the redirect URL. Exchanged once for a refresh token.' },
    { key: 'redirectUri', label: 'Callback / redirect URL', type: 'text', required: false, help: 'Exactly the Callback URL registered on your Hue app; required when using an authorization code if Hue asks for it.' },
    { key: 'refreshToken', label: 'Refresh token (instead of a code)', type: 'password', required: false, help: 'Only if you already obtained one elsewhere. It rotates on every refresh and is re-saved automatically.' },
    { key: 'username', label: 'Bridge username (optional)', type: 'text', required: false, help: 'Leave blank: created automatically through the remote API (no link-button press) and saved here.' }
  ],
  env: {
    clientId: 'HUE_CLIENT_ID',
    clientSecret: 'HUE_CLIENT_SECRET',
    authCode: 'HUE_AUTH_CODE',
    redirectUri: 'HUE_REDIRECT_URI',
    refreshToken: 'HUE_REFRESH_TOKEN',
    username: 'HUE_USERNAME'
  },
  note: 'Hue has no shared app login: each household registers its own free Remote Hue API app. 1) Create a Hue developer account at developers.meethue.com, open My apps → Add new Remote Hue API app, set the Callback URL to any https URL whose address bar you can read (e.g. this app\'s URL or https://example.com/), and copy the Client ID + Client Secret. 2) In a browser open https://api.meethue.com/v2/oauth2/authorize?client_id=YOUR_CLIENT_ID&response_type=code&state=tuyaminimal&redirect_uri=YOUR_CALLBACK_URL , sign in with the Hue account your Bridge is linked to, and approve. 3) Copy the code= value from the redirect address bar into "Authorization code" (codes are short-lived and single-use), fill in the same Callback URL, and save. TuyaMinimal exchanges it for tokens, creates the bridge username remotely (no link-button press), and keeps the rotating refresh token saved. Lights and rooms/zones then appear; scenes, sensors and switches are not imported.',
  labelOf: (c) => (c && c.clientId ? 'Hue app ' + String(c.clientId).slice(0, 8) + '…' : 'Philips Hue'),
  listDevices,
  command
};
