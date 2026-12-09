// Meross service client (2.96.00), unofficial account cloud.
//
// Protocol (reverse-engineered; verified against meross_iot / meross_lan
// behaviour and write-ups cited below):
// - HTTPS login + device list: POST {region}/v1/Auth/signIn and
//   /v1/Device/devList. Body {params, sign, timestamp, nonce} where params
//   is base64 JSON and sign = md5('23x17ahWarFH6w29' + timestampMs + nonce
//   + params). signIn params {email, password: md5(password), encryption:1,
//   agree:0}; response data {token, key, userid, domain, mqttDomain}.
//   devList sends Authorization: Basic <token> and returns the account's
//   devices (uuid, devName, deviceType, onlineStatus, channels, domain).
// - There is NO HTTPS control endpoint: status and commands travel over
//   MQTT/TLS (port 8883) to the broker named by mqttDomain / each device's
//   domain, exactly as the app and meross_iot do. That is feasible from
//   serverless Node with built-ins only, so below is a minimal MQTT 3.1.1
//   client over node:tls (CONNECT/SUBSCRIBE/PUBLISH, one short-lived
//   connection per batch). App-client credentials: username = userid,
//   password = md5(userid + key), clientId 'app:<md5>'. Commands publish
//   to /appliance/<uuid>/subscribe; replies arrive on
//   /app/<userid>-<appId>/subscribe (header.from) matched by messageId.
//   Message sign = md5(messageId + key + timestampSeconds).
// - Namespaces used: Appliance.System.All (GET status digest),
//   Appliance.Control.ToggleX (SET togglex {channel, onoff}),
//   Appliance.Control.Light (SET light {channel, capacity, luminance,
//   temperature, rgb}; capacity bits 1=colour 2=temperature 4=luminance),
//   Appliance.Control.Electricity (GET, power in milliwatts).
//
// Limits: untested against a real Meross account (no credentials here);
// MFA-enabled accounts cannot sign in this way; newer devices that demand
// encrypted payloads, garage openers, roller shutters, thermostats and
// hub sensors are listed unsupported rather than guessed at. Multi-outlet
// devices expose switch_1..switch_n on one tile. Meross light temperature
// is a 0-100 warm-to-cool percentage, mapped linearly to temp_value_v2.
//
// Sources:
// - meross_iot (login signIn, regional iotx-* hosts, MQTT control):
//   https://pypi.org/project/meross-iot/0.4.9.1/
// - Meross protocol inspection (topics, signing, pairing):
//   https://albertogeniola.github.io/MerossIot/meross-protocol.html
// - App MQTT credentials (username userid, password md5(userid+key),
//   clientId app:<md5>): https://infosec.rm-it.de/2021/06/
// - signIn params shape {email, md5 password, encryption, agree}:
//   https://github.com/krahabb/meross_lan/issues/497
// - Light payload/capacity examples:
//   https://github.com/krahabb/meross_lan/issues/12
const crypto = require('crypto');
const tls = require('tls');
const { TuyaError } = require('./tuya');

const PREFIX = 'mr-';
const APP_KEY = '23x17ahWarFH6w29'; // constant from the Meross app, not a user secret
const REGION_HOSTS = ['https://iotx-ap.meross.com', 'https://iotx-eu.meross.com', 'https://iotx-us.meross.com'];
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const sessions = new Map(); // sha256(email+password) -> {token,key,userid,domain,mqttDomain,exp}

const md5 = (s) => crypto.createHash('md5').update(String(s)).digest('hex');
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function sessionKey(creds) {
  return crypto.createHash('sha256').update(creds.email + '\n' + creds.password).digest('hex');
}

// ---- HTTPS cloud (login + device list) ----
async function postJson(base, path, paramsObj, token) {
  const params = Buffer.from(JSON.stringify(paramsObj), 'utf8').toString('base64');
  const timestamp = Date.now();
  const nonce = crypto.randomBytes(8).toString('hex');
  const sign = md5(APP_KEY + timestamp + nonce + params);
  let res;
  try {
    res = await fetch(base + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Basic ' + (token || ''),
        vender: 'Meross',
        AppVersion: '3.22.0',
        AppLanguage: 'EN',
        'User-Agent': 'okhttp/4.9.0'
      },
      body: JSON.stringify({ params, sign, timestamp, nonce }),
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new TuyaError('Meross took too long to answer. Try again in a moment.', 'timeout', 504);
    }
    throw new TuyaError('Could not reach Meross.', 'network', 502);
  }
  let json = null;
  try { json = await res.json(); } catch (e) { /* handled below */ }
  if (!json || typeof json !== 'object') {
    throw new TuyaError('Meross sent an unreadable response (HTTP ' + res.status + ').', 'bad_response', 502);
  }
  json._http = res.status;
  return json;
}

function isMerossDomain(url) {
  return typeof url === 'string' && /^https:\/\/[a-z0-9-]+\.meross\.com$/i.test(url.replace(/\/$/, ''));
}

async function login(creds, base) {
  const params = { email: creds.email, password: md5(creds.password), encryption: 1, agree: 0 };
  let json = await postJson(base || REGION_HOSTS[0], '/v1/Auth/signIn', params, '');
  // Wrong-region accounts are told their real API domain; follow it once.
  if (json.apiStatus !== 0 && json.data && isMerossDomain(json.data.domain) &&
      json.data.domain.replace(/\/$/, '') !== (base || REGION_HOSTS[0])) {
    json = await postJson(json.data.domain.replace(/\/$/, ''), '/v1/Auth/signIn', params, '');
  }
  if (json.apiStatus !== 0 || !json.data || !json.data.token) {
    const info = String(json.info || '');
    if (/mfa|verification|two.factor/i.test(info) || json.data && json.data.mfaLockExpire) {
      throw new TuyaError('Meross asked for a verification code. Turn off two-factor authentication for this account, then link again.', json.apiStatus || 'mfa', 401);
    }
    if (json._http === 401 || json._http === 403 || json.apiStatus === 1004 ||
        /password|account|email|credential|not exist/i.test(info)) {
      throw new TuyaError('The Meross email or password is wrong.', json.apiStatus || 'wrong_credentials', 401);
    }
    throw new TuyaError(info || 'Meross sign-in failed.', json.apiStatus || 'bad_response', 502);
  }
  const d = json.data;
  return {
    token: d.token,
    key: d.key || '',
    userid: String(d.userid || ''),
    domain: isMerossDomain(d.domain) ? d.domain.replace(/\/$/, '') : (base || REGION_HOSTS[0]),
    mqttDomain: typeof d.mqttDomain === 'string' ? d.mqttDomain : '',
    exp: Date.now() + SESSION_TTL_MS
  };
}

async function getSession(creds, force) {
  if (!creds || !creds.email || !creds.password) {
    throw new TuyaError('Meross is not linked. Link your account in Me.', 'not_linked', 401);
  }
  const k = sessionKey(creds);
  const hit = sessions.get(k);
  if (!force && hit && hit.exp > Date.now()) return hit;
  let lastErr = null;
  for (const base of REGION_HOSTS) {
    try {
      const s = await login(creds, base);
      sessions.set(k, s);
      return s;
    } catch (e) {
      lastErr = e;
      // Only fall through to another region on network failure; retrying a
      // rejected password against every region risks an account lockout.
      if (!e || e.code !== 'network') throw e;
    }
  }
  throw lastErr;
}

async function devList(creds) {
  let session = await getSession(creds, false);
  let json = await postJson(session.domain, '/v1/Device/devList', {}, session.token);
  if (json.apiStatus !== 0) {
    // Token may have expired server-side: re-login once and retry.
    session = await getSession(creds, true);
    json = await postJson(session.domain, '/v1/Device/devList', {}, session.token);
  }
  if (json.apiStatus !== 0) {
    if (json._http === 401 || json._http === 403) {
      throw new TuyaError('The Meross email or password is wrong.', json.apiStatus || 'wrong_credentials', 401);
    }
    throw new TuyaError(String(json.info || 'Meross could not list your devices.'), json.apiStatus || 'bad_response', 502);
  }
  const data = json.data;
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.list) ? data.list : []);
  return { session, list };
}

// ---- Minimal MQTT 3.1.1 client over TLS (built-ins only) ----
function mqttPacket(type, payload) {
  const head = [type];
  let len = payload.length;
  do {
    let b = len % 128;
    len = Math.floor(len / 128);
    if (len > 0) b |= 0x80;
    head.push(b);
  } while (len > 0);
  return Buffer.concat([Buffer.from(head), payload]);
}
function mqttStr(s) {
  const b = Buffer.from(String(s), 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length, 0);
  return Buffer.concat([len, b]);
}

// Send a batch of Meross messages to one broker; resolves to a Map of
// messageId -> response JSON for replies received before the deadline.
// Never rejects for a silent device; rejects only on connect/auth failure.
function mqttBatch(host, session, requests, deadlineMs) {
  return new Promise((resolve, reject) => {
    const appId = md5(crypto.randomBytes(16).toString('hex'));
    const replyTopic = '/app/' + session.userid + '-' + appId + '/subscribe';
    const wanted = new Map(requests.map((r) => [r.messageId, r]));
    const got = new Map();
    let buf = Buffer.alloc(0);
    let settled = false;
    const socket = tls.connect({ host, port: 8883, servername: host, timeout: 8000 });
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.write(Buffer.from([0xe0, 0x00])); } catch (e) {}
      socket.destroy();
      if (err) reject(err); else resolve(got);
    };
    const timer = setTimeout(() => finish(null), deadlineMs);
    socket.on('timeout', () => finish(new TuyaError('Meross took too long to answer. Try again in a moment.', 'timeout', 504)));
    socket.on('error', () => finish(new TuyaError('Could not reach the Meross cloud.', 'network', 502)));
    socket.on('secureConnect', () => {
      const variable = Buffer.concat([
        mqttStr('MQTT'), Buffer.from([4, 0xc2, 0x00, 0x1e]) // v3.1.1, user+pass+clean, keepalive 30s
      ]);
      const payload = Buffer.concat([
        mqttStr('app:' + appId),
        mqttStr(session.userid),
        mqttStr(md5(session.userid + session.key))
      ]);
      socket.write(mqttPacket(0x10, Buffer.concat([variable, payload])));
    });
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        let len = 0, mult = 1, i = 1;
        for (;;) {
          if (i >= buf.length) return;
          const b = buf[i++];
          len += (b & 0x7f) * mult;
          mult *= 128;
          if (!(b & 0x80)) break;
          if (i > 5) return finish(new TuyaError('Meross sent an unreadable response.', 'bad_response', 502));
        }
        if (buf.length < i + len) return;
        const type = buf[0] >> 4;
        const body = buf.slice(i, i + len);
        buf = buf.slice(i + len);
        if (type === 2) { // CONNACK
          if (body.length < 2 || body[1] !== 0) {
            return finish(new TuyaError('Meross refused the connection. Link your account again in Me.', 'mqtt_auth', 401));
          }
          const sub = Buffer.concat([
            Buffer.from([0x00, 0x01]), mqttStr(replyTopic), Buffer.from([0x00])
          ]);
          socket.write(mqttPacket(0x82, sub));
          for (const r of requests) {
            const msg = {
              header: {
                from: replyTopic,
                messageId: r.messageId,
                method: r.method,
                namespace: r.namespace,
                payloadVersion: 1,
                sign: md5(r.messageId + session.key + r.timestamp),
                timestamp: r.timestamp
              },
              payload: r.payload || {}
            };
            const pub = Buffer.concat([
              mqttStr('/appliance/' + r.uuid + '/subscribe'),
              Buffer.from(JSON.stringify(msg), 'utf8')
            ]);
            socket.write(mqttPacket(0x30, pub));
          }
        } else if (type === 3) { // PUBLISH (reply)
          try {
            const topicLen = body.readUInt16BE(0);
            const json = JSON.parse(body.slice(2 + topicLen).toString('utf8'));
            const id = json && json.header && json.header.messageId;
            if (id && wanted.has(id)) {
              got.set(id, json);
              if (got.size >= wanted.size) return finish(null);
            }
          } catch (e) { /* ignore non-JSON pushes */ }
        } else if (type === 13) { // PINGRESP, ignore
        }
      }
    });
  });
}

function makeRequest(uuid, namespace, method, payload) {
  return {
    uuid, namespace, method, payload,
    messageId: md5(crypto.randomBytes(16).toString('hex') + Date.now()),
    timestamp: Math.floor(Date.now() / 1000)
  };
}

// Group requests by broker host (devices can live on different brokers)
// and run the batches in parallel. Returns Map messageId -> response.
async function mqttSend(session, items, deadlineMs) {
  const byHost = new Map();
  for (const it of items) {
    const host = it.host || session.mqttDomain;
    if (!host) continue;
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(it.request);
  }
  const out = new Map();
  const results = await Promise.allSettled(
    [...byHost.entries()].map(([host, reqs]) => mqttBatch(host, session, reqs, deadlineMs))
  );
  let firstErr = null;
  for (const r of results) {
    if (r.status === 'fulfilled') for (const [k, v] of r.value) out.set(k, v);
    else if (!firstErr) firstErr = r.reason;
  }
  if (!out.size && firstErr && items.length) throw firstErr;
  return out;
}

// ---- Device classification + Tuya-style status mapping ----
function classify(type) {
  const t = String(type || '').toLowerCase();
  if (/^msl/.test(t)) return 'light';
  if (/^mss/.test(t)) return 'plug';
  if (/^msg/.test(t)) return 'garage';
  if (/^mrs/.test(t)) return 'cover';
  if (/^mts/.test(t)) return 'thermostat';
  if (/^ms100/.test(t)) return 'sensor';
  return 'generic';
}
const METERING = /^(mss310|mss315|mss425|mss530|mss620)/i;

function rgbToHsv(rgb) {
  const r = ((rgb >> 16) & 255) / 255, g = ((rgb >> 8) & 255) / 255, b = (rgb & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  return { h: Math.round(h), s: Math.round(max ? (d / max) * 1000 : 0), v: Math.round(max * 1000) };
}
function hsvToRgb(h, s, v) {
  h = ((h % 360) + 360) % 360; s = clamp(s, 0, 1000) / 1000; v = clamp(v, 0, 1000) / 1000;
  const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
  const seg = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h / 60) % 6];
  const [r, g, b] = seg.map((n) => Math.round((n + m) * 255));
  return (r << 16) | (g << 8) | b;
}

function statusOf(kind, allPayload, electricity) {
  const st = {};
  const all = (allPayload && allPayload.all) || {};
  const digest = all.digest || all.control || {};
  const togglex = Array.isArray(digest.togglex) ? digest.togglex
    : (digest.toggle ? [{ channel: 0, onoff: digest.toggle.onoff }] : []);
  if (kind === 'light') {
    const light = digest.light || {};
    const on = typeof light.onoff === 'number' ? light.onoff
      : (togglex[0] ? togglex[0].onoff : 0);
    st.switch_led = !!on;
    st.work_mode = (light.capacity & 1) ? 'colour' : 'white';
    if (typeof light.luminance === 'number') {
      st.bright_value_v2 = clamp(Math.round(light.luminance * 10), 10, 1000);
    }
    if (typeof light.temperature === 'number' && light.temperature >= 0) {
      st.temp_value_v2 = clamp(Math.round(light.temperature * 10), 0, 1000);
    }
    if (typeof light.rgb === 'number' && light.rgb >= 0) st.colour_data_v2 = rgbToHsv(light.rgb);
  } else {
    for (const t of togglex) {
      if (typeof t.channel === 'number') st['switch_' + (t.channel + 1)] = !!t.onoff;
    }
    if (!Object.keys(st).length) st.switch_1 = false;
    const power = electricity && electricity.electricity && electricity.electricity.power;
    if (typeof power === 'number') st.cur_power = Math.round(power / 100); // mW -> W x10
  }
  return st;
}

module.exports = {
  id: 'meross',
  name: 'Meross',
  prefix: PREFIX,
  fields: [
    { key: 'email', label: 'Meross email', type: 'email', required: true },
    { key: 'password', label: 'Meross password', type: 'password', required: true }
  ],
  env: { email: 'MEROSS_EMAIL', password: 'MEROSS_PASSWORD' },
  note: 'Uses your Meross account login. Two-factor authentication must be off for the account. ' +
    'Plugs, switches and lights are supported; garage openers, shutters, thermostats and hub sensors are not yet.',
  labelOf: (c) => c.email,

  async listDevices(creds) {
    const { session, list } = await devList(creds);
    const devices = [];
    const items = [];
    const pending = new Map(); // messageId -> {device, what}
    for (const d of list) {
      if (!d) continue;
      const uuid = String(d.uuid || '');
      if (!/^[A-Za-z0-9_-]{1,60}$/.test(uuid)) continue;
      const type = String(d.deviceType || d.device_type || '');
      const kind = classify(type);
      const supported = kind === 'light' || kind === 'plug';
      const online = d.onlineStatus === 1 || d.onlineStatus === true || d.online_status === 'ONLINE';
      const dev = {
        id: PREFIX + uuid,
        name: String(d.devName || d.dev_name || 'Meross device'),
        category: kind === 'light' ? 'dj' : kind === 'cover' ? 'cl' : kind === 'sensor' ? 'wsdcg' : 'cz',
        product: ['Meross', type.toUpperCase()].filter(Boolean).join(' '),
        online,
        supported,
        kind,
        status: {}
      };
      devices.push(dev);
      if (supported && online) {
        const host = typeof d.domain === 'string' && d.domain ? d.domain : session.mqttDomain;
        const req = makeRequest(uuid, 'Appliance.System.All', 'GET', { all: {} });
        items.push({ host, request: req });
        pending.set(req.messageId, { dev, what: 'all' });
        if (kind === 'plug' && METERING.test(type)) {
          const ereq = makeRequest(uuid, 'Appliance.Control.Electricity', 'GET', { electricity: { channel: 0 } });
          items.push({ host, request: ereq });
          pending.set(ereq.messageId, { dev, what: 'electricity' });
        }
      }
    }
    if (items.length) {
      try {
        const replies = await mqttSend(session, items, 7000);
        const parts = new Map(); // dev -> {all, electricity}
        for (const [id, json] of replies) {
          const p = pending.get(id);
          if (!p) continue;
          if (!parts.has(p.dev)) parts.set(p.dev, {});
          parts.get(p.dev)[p.what] = json.payload || {};
        }
        for (const [dev, part] of parts) {
          if (part.all) dev.status = statusOf(dev.kind, part.all, part.electricity);
        }
      } catch (e) {
        // Listing still succeeds from HTTPS alone; tiles just lack live
        // state until the broker answers. Commands surface their own error.
      }
    }
    return devices;
  },

  async command(creds, rawId, commands) {
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(String(rawId || ''))) {
      throw new TuyaError('That Meross device id is not valid.', 'bad_id', 400);
    }
    const toggles = []; // {channel, onoff}
    const light = {};
    let capacity = 0;
    for (const c of commands || []) {
      if (!c) continue;
      const sw = /^switch(?:_led|_(\d+))?$/.exec(c.code);
      if (sw && typeof c.value === 'boolean') {
        toggles.push({ channel: sw[1] ? parseInt(sw[1], 10) - 1 : 0, onoff: c.value ? 1 : 0 });
      } else if (/^bright_value(_v2)?$/.test(c.code) && typeof c.value === 'number') {
        light.luminance = clamp(Math.round(c.value / 10), 1, 100);
        capacity |= 4;
      } else if (/^temp_value(_v2)?$/.test(c.code) && typeof c.value === 'number') {
        light.temperature = clamp(Math.round(c.value / 10), 0, 100);
        capacity |= 2;
      } else if (/^colour_data(_v2)?$/.test(c.code) && c.value && typeof c.value === 'object') {
        light.rgb = hsvToRgb(c.value.h || 0, c.value.s || 0, typeof c.value.v === 'number' ? c.value.v : 1000);
        capacity |= 1;
        if (typeof c.value.v === 'number') {
          light.luminance = clamp(Math.round(c.value.v / 10), 1, 100);
          capacity |= 4;
        }
      }
      // percent_control and anything else: unsupported here.
    }
    if (!toggles.length && !capacity) {
      throw new TuyaError('That command is not supported for Meross devices.', 'unsupported_command', 400);
    }
    const { session, list } = await devList(creds);
    const d = list.find((x) => x && String(x.uuid) === String(rawId));
    if (!d) throw new TuyaError('That Meross device is no longer on the account.', 'not_found', 404);
    const kind = classify(d.deviceType || d.device_type);
    if (kind !== 'light' && kind !== 'plug') {
      throw new TuyaError('That Meross device type is not supported yet.', 'not_supported', 400);
    }
    if (capacity && kind !== 'light') {
      throw new TuyaError('That command is not supported for this Meross device.', 'unsupported_command', 400);
    }
    const host = typeof d.domain === 'string' && d.domain ? d.domain : session.mqttDomain;
    const items = [];
    // Brightness/colour/temperature imply on, like the other services,
    // unless the caller explicitly switched it off in the same batch.
    if (capacity && !toggles.some((t) => t.channel === 0)) toggles.unshift({ channel: 0, onoff: 1 });
    for (const t of toggles) {
      items.push({ host, request: makeRequest(rawId, 'Appliance.Control.ToggleX', 'SET', { togglex: t }) });
    }
    if (capacity) {
      items.push({
        host,
        request: makeRequest(rawId, 'Appliance.Control.Light', 'SET', {
          light: Object.assign({ channel: 0, capacity }, light)
        })
      });
    }
    const replies = await mqttSend(session, items, 8000);
    if (replies.size < items.length) {
      throw new TuyaError('The Meross device did not confirm the command. It may be offline.', 'no_ack', 502);
    }
    return true;
  }
};
