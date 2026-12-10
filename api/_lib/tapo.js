// TP-Link Tapo cloud client (2.95.00), per-household like eWeLink.
// Unofficial V2 account cloud (reverse-engineered; protocol verified against
// piekstra/tplink-cloud-api 5.2.2 source, Nov 2026): regional discovery,
// HMAC-SHA1 signed requests, plaintext device passthrough. The V2 hosts use
// TP-Link's private CA, so requests go through node:https with the TP-Link CA
// chain added to the system roots (fetch cannot add a CA). App access/secret
// keys identify the Tapo Android app, not the user.
const crypto = require('crypto');
const https = require('https');
const tls = require('tls');
const store = require('./store');
const { cached } = require('./cache');
const { TuyaError } = require('./tuya');
const ctx = require('./context');
const secrets = require('./secrets');

const HOST = 'https://n-wap.i.tplinkcloud.com';
const APP_TYPE = 'TP-Link_Tapo_Android';
const APP_VER = '3.4.451';
const ACCESS_KEY = '4d11b6b9d5ea4d19a829adbb9714b057';
const SECRET_KEY = '6ed7d97f3e73467f8a5bab90b577ba4c';
const SESSION_KEY = 'tapo:session';
const CREDS_KEY = 'tapo:creds'; // owner household link-form login, password encrypted
const TIMEOUT_MS = 10000;
const ERR = { MFA: -20677, TOKEN_EXPIRED: -20651, REFRESH_EXPIRED: -20655, WRONG: -20601, LOCKED: -20675 };
// TP-Link private CA chain (from the tplink-cloud-api package; the leaf in it
// rotates, the roots are what matter). Added to, never replacing, system roots.
const TPLINK_CA = `-----BEGIN CERTIFICATE-----
MIIEfTCCA2WgAwIBAgITZAAAAVRNT7bhOPHCcwABAAABVDANBgkqhkiG9w0BAQsF
ADBaMRIwEAYKCZImiZPyLGQBGRYCY24xEzARBgoJkiaJk/IsZAEZFgNjb20xFzAV
BgoJkiaJk/IsZAEZFgd0cC1saW5rMRYwFAYDVQQDEw1UUC1MSU5LIENBIFAxMB4X
DTI1MTAyODAwMjY1MVoXDTI2MTAyODAwMjY1MVowWDELMAkGA1UEBhMCVVMxDzAN
BgNVBAcTBklydmluZTEcMBoGA1UEChMTVFAtTElOSyBHTE9CQUwgSU5DLjEaMBgG
A1UEAwwRKi50cGxpbmtjbG91ZC5jb20wggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAw
ggEKAoIBAQCtdXbGKixzsYaEjaqs7TM/zUxRx9RcK/sKXJxUjZuIfhzo4KJ51d6D
OTkXdgcYdDdYh+1jpcetitHw/Jd8rUT4xdvpBVSEVFnK1x97ADaPrxd+o7LGpAi8
dlvPWO3d3zw4YdOTNVhcajCbuJ5sKV0HGSBzSPzYsqpghmwFB3Kfjtq/e4q1NVZw
WWFgzq3iZ2rmPYACrn/MoVRQlNzFdOZ/X0SrvjJbLTWbQ5TuUBpJEL21BEKHn0F+
Yo3Z+QPGRGiCV574xMgiGhMlkxGScS4y809HTvIz4AFbOOy6M2yJmS2x+fIkt//J
wMEkydfMcAhaz0JrevqVPEsrz3zaco+5AgMBAAGjggE8MIIBODAOBgNVHQ8BAf8E
BAMCBaAwEwYDVR0lBAwwCgYIKwYBBQUHAwEwLQYDVR0RBCYwJIIRKi50cGxpbmtj
bG91ZC5jb22CD3RwbGlua2Nsb3VkLmNvbTAdBgNVHQ4EFgQUp67HKroMq2OsBpcm
Ne64r49PjQ8wHwYDVR0jBBgwFoAUVQi1z4hvsNPAlOf6v6KN9JRW0l4wRwYDVR0f
BEAwPjA8oDqgOIY2aHR0cDovL3RwY3JsLnRwLWxpbmsuY29tLmNuL2NlcnRkYXRh
L1RQLUxJTktfQ0FfUDEuY3JsMDwGCSsGAQQBgjcVBwQvMC0GJSsGAQQBgjcVCIap
mz6E6u1+hsWVAbeERIfEoHBHhcD9C4XOlVMCAWQCAQswGwYJKwYBBAGCNxUKBA4w
DDAKBggrBgEFBQcDATANBgkqhkiG9w0BAQsFAAOCAQEAr4tMuesR2EoVFkZryo5U
49aOZ6mbLr0YTtRx3ZFJehXEPtzUAK2yDyXHLtiUQ1e2uBzJnqNB6Qi6lEISL9fu
nvd+xcZvE4H40Woj0TwT9GJwbHIrCu+1QmtJYCTWOjkjTb+kN8ueEHlTGaCn5W9B
2oQ0M0+MC1iKjAjYLJrnXnO63KVhfKFaCsys2tY7A9COA9y/JSX2JAdMoFQrygM6
X9lydmEhrzQT/n8uk6hiRDdeFm6jXEejQZ1GvFNwZDVIgUzlp8W9qQm3x6IDRTx7
ZE/Fwq/Ixk8WKwfPlJOhNsqKguwFPXe6S0pEMbOGX067yObBarULC4CCW+GRrdHJ
EA==
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIID+DCCAuCgAwIBAgITdAAAAAdZrje7ktFgcAAAAAAABzANBgkqhkiG9w0BAQsF
ADAVMRMwEQYDVQQDEwp0cC1saW5rLUNBMCAXDTIwMDUxOTA5MjEwMloYDzIwNjgw
MTE5MDgzNzUyWjBaMRIwEAYKCZImiZPyLGQBGRYCY24xEzARBgoJkiaJk/IsZAEZ
FgNjb20xFzAVBgoJkiaJk/IsZAEZFgd0cC1saW5rMRYwFAYDVQQDEw1UUC1MSU5L
IENBIFAxMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAv4DMrSRNtjjt
P+1swNtCCthsOCiyy4+v5fFilnP5GPFbTgiOjUA1SMmWqrhDCHG8ZC2HrCIm7/Oj
O41M7IHbr0HHwMOrm4rkeucvuCu1Hmrh47L0YK872aWTlMcqL2Lt2sJJpl7kZhH0
LVWlYPQSXRgOZE6I+UsgUfksf4H7lH1mReYjTa8uzQJzN14IrCUzMc6lAZxMR/fr
zQ2hXbn4P+hGDBtw2k8Zj5rZJm6ALTpe/JGiR04ocOqRhldJYYoijhfqcpp7racT
tbo4wrz4dpfmZQv1K7ZOkAi79lEjTFE6OiSMJAkxL3ObOB3h7qkcjlb9xXgpGWJQ
ylLhFNHnzQIDAQABo4H5MIH2MBAGCSsGAQQBgjcVAQQDAgEBMCMGCSsGAQQBgjcV
AgQWBBRskYoxJ4QIQK+6xIr4syb5p3hJ+zAdBgNVHQ4EFgQUVQi1z4hvsNPAlOf6
v6KN9JRW0l4wGQYJKwYBBAGCNxQCBAweCgBTAHUAYgBDAEEwCwYDVR0PBAQDAgGG
MA8GA1UdEwEB/wQFMAMBAf8wHwYDVR0jBBgwFoAUxu2iBRTsef5iNnsADVhMJDQW
i6kwRAYDVR0fBD0wOzA5oDegNYYzaHR0cDovL3RwY3JsLnRwLWxpbmsuY29tLmNu
L2NlcnRkYXRhL3RwLWxpbmstQ0EuY3JsMA0GCSqGSIb3DQEBCwUAA4IBAQArzgXJ
ZORRDC3hSu0zoAWWn4bUaXy+1K2fbkkfceJc1yQUnx7WhVOtPiuCFYp5qraSUVHk
vFVFEUY2Jhdk1uP7lXQuU81XuCisMA2VoNcOL9blVyturewyN8YWmWhptjeYKEPy
SEUUTTkKjqdsWFwxqyDrwom70Ev+TOZfyF8O8IQCoj1Lv0wcEE1B+HGdVboitJUA
f4+tJg8bqahrZrFMSTVttuRxkIYupPlhFhY880/ptuUy2taRkhDP2717dUdB9KsQ
/xeRvYXgPbK1o4esNjmftMcziWanTLTT/DwQv/8j8J32gGojNtuX8NzYfqx8gxMQ
RUH9G1c+dc3etM0K
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIICKTCCAdCgAwIBAgIUXZHoRKIvheKCxJL4s2rZ/alfEGMwCgYIKoZIzj0EAwMw
cjEeMBwGA1UEAwwVVFAtTGluayBDbG91ZCBSb290IENBMR0wGwYDVQQKDBRUUC1M
aW5rIFN5c3RlbXMgSW5jLjEPMA0GA1UEBwwGSXJ2aW5lMRMwEQYDVQQIDApDYWxp
Zm9ybmlhMQswCQYDVQQGEwJVUzAgFw0yNTAyMjUwMzQ3MTFaGA8yMDU1MDIxODAz
NDcxMVowcjEeMBwGA1UEAwwVVFAtTGluayBDbG91ZCBSb290IENBMR0wGwYDVQQK
DBRUUC1MaW5rIFN5c3RlbXMgSW5jLjEPMA0GA1UEBwwGSXJ2aW5lMRMwEQYDVQQI
DApDYWxpZm9ybmlhMQswCQYDVQQGEwJVUzBZMBMGByqGSM49AgEGCCqGSM49AwEH
A0IABAHpyZzXk1E4VWyIB+9VMci2Sw5OdeQ+kyFc2/R/f/OiHt6hk4PfMcCKKgS6
hkVVYyVlobJNn052z+s9DJKJgfajQjBAMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0P
AQH/BAQDAgGGMB0GA1UdDgQWBBQLV0PTee1jvnJMcUCEtQgJSg/oyTAKBggqhkjO
PQQDAwNHADBEAiAURU4PvHXUrVViDF+rCky3RD9BeUpe91kYoNWe0oKVUwIgY0C5
MsDHbQrwLHs1I7+f2MvZDGBHhNjnl0n4MF9q0L0=
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIDBzCCAe+gAwIBAgIQT5x0ma7QnINHCQvhnmzR9zANBgkqhkiG9w0BAQsFADAV
MRMwEQYDVQQDEwp0cC1saW5rLUNBMCAXDTE4MDExOTA4Mjc1MloYDzIwNjgwMTE5
MDgzNzUyWjAVMRMwEQYDVQQDEwp0cC1saW5rLUNBMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAuGG8n5zEUN1j5wuvUz4pAIMurhKHbpfUUu+b2acFHKS6
iU9hNJWvDyhXcihY5Wz6aq9m4D5SZcgW3k31YoNNtrztDjdg2qw7AaX85S99/G0B
VbIXktrhs34OW19WA/haDwut3dFhLem+gCRRKUXcmuqchZc84dY7JFVfhPcJci4m
sRjLCFNO0ho9OX+MZwfO4BLaeAqKVoAor6rf4BXVtO0xjYHDKO0fb3AWLLJ4EjGe
q6YieqPiYlPFEqRm5PrvBXTm0IuQogygyVpK4LHr/K207ZLyV33DxLLbsUgSEJVn
pZUv/WUujXjlIDgxIvyZZCYiXO3dle2/MEvpmZk6JQIDAQABo1EwTzALBgNVHQ8E
BAMCAYYwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUxu2iBRTsef5iNnsADVhM
JDQWi6kwEAYJKwYBBAGCNxUBBAMCAQAwDQYJKoZIhvcNAQELBQADggEBAB52Majd
+wo3cb5BsTo63z2Psbbyl4ACMUaw68NxUMy61Oihx3mcLzLJqiIZcKePiHskLqLJ
F7QfT9TqjvizMjFJVgsLuVubUBXKBzqyN+3KKlQci0PO3mH+ObhyaE7BzV+qrS3P
dVTgsCWFv8DkgLTRudSWxL7VwVoedc7lRz5EroGgJ33nRGCR0ngcW919tLTARDQO
pULmzulcdWeZgG+0PLX0xjJQIjFEvbOxR1Z+gxMupBz0rWFokmWYrcga8eWiWzjQ
Ia3/ASBVJ69srV77trWlfLumkChbXk9i64NXBKnce0Jmll0Y9OC1nMPqrbQKnzcn
dSAA4fejD/qMQn0=
-----END CERTIFICATE-----`;
let transport = null; // tests inject a stub: async (url, {headers, body}) -> {status, json}
function _setTransportForTests(fn) { transport = fn; }

function tenantLogin() {
  const t = ctx.current().tenant;
  if (!t || !t.tapo || !t.tapo.email) return null;
  return { email: t.tapo.email, password: secrets.decrypt(t.tapo.passwordBox) };
}
// Owner household: a login saved from the link form (encrypted, like a
// tenant's) wins over TAPO_EMAIL/TAPO_PASSWORD env, which is the fallback
// seed. Before 2.96.04 the owner form saved only the TP-Link session, so
// the link died with the refresh token and had to be re-linked by hand.
let ownerCredsCache = null; // { creds|null, at }
async function ensureOwnerCreds() {
  if (!ctx.isOwnerTenant()) return null;
  if (ownerCredsCache && Date.now() - ownerCredsCache.at < 60000) return ownerCredsCache.creds;
  let creds = null;
  try {
    const rec = store.enabled() ? await store.getJSON(CREDS_KEY, null) : null;
    if (rec && rec.email && rec.box) creds = { email: rec.email, password: secrets.decrypt(rec.box) };
  } catch (e) { creds = null; }
  ownerCredsCache = { creds, at: Date.now() };
  return creds;
}
async function saveOwnerCreds(email, password) {
  if (!store.enabled() || !secrets.configured()) {
    throw new TuyaError('Saving the Tapo login needs the database and TENANT_SECRET_KEY (see README), ' +
      'or set TAPO_EMAIL + TAPO_PASSWORD in the server environment.', 'not_configured', 503);
  }
  await store.setJSON(CREDS_KEY, { email, box: secrets.encrypt(password) });
  ownerCredsCache = { creds: { email, password }, at: Date.now() };
}
async function clearOwnerCreds() {
  ownerCredsCache = { creds: null, at: Date.now() };
  try { await store.del(CREDS_KEY); } catch (e) {}
}
function config() {
  if (!ctx.isOwnerTenant()) return tenantLogin();
  if (ownerCredsCache && ownerCredsCache.creds) return ownerCredsCache.creds;
  if (process.env.TAPO_EMAIL && process.env.TAPO_PASSWORD) {
    return { email: process.env.TAPO_EMAIL, password: process.env.TAPO_PASSWORD };
  }
  return null;
}
function isConfigured() { return true; } // link form always available
async function isLinked() {
  await ensureOwnerCreds();
  if (config()) return true;
  const s = await loadSession();
  return !!(s && s.token);
}
async function loadSession() { try { return await store.getJSON(SESSION_KEY, null); } catch (e) { return null; } }
async function saveSession(s) { await store.setJSON(SESSION_KEY, s); }
async function clearSession() { try { await store.del(SESSION_KEY); } catch (e) {} }

function signHeaders(bodyJson, urlPath) {
  const md5 = crypto.createHash('md5').update(bodyJson, 'utf8').digest('base64');
  const nonce = crypto.randomUUID();
  const sig = crypto.createHmac('sha1', SECRET_KEY)
    .update(md5 + '\n9999999999\n' + nonce + '\n' + urlPath, 'utf8').digest('hex');
  return {
    'Content-MD5': md5,
    'X-Authorization': 'Timestamp=9999999999, Nonce=' + nonce + ', AccessKey=' + ACCESS_KEY + ', Signature=' + sig,
    'Content-Type': 'application/json;charset=UTF-8',
    'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 14; Pixel Build/UP1A)'
  };
}
function httpsPost(url, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST', headers,
      ca: tls.rootCertificates.join('\n') + '\n' + TPLINK_CA, timeout: TIMEOUT_MS
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 2e6) req.destroy(); });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (e) {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}
// One signed V2 request. Returns the parsed envelope {error_code, result, msg}.
async function post(base, path, bodyObj, token, termId) {
  const body = JSON.stringify(bodyObj);
  const q = new URLSearchParams({
    appName: APP_TYPE, appVer: APP_VER, netType: 'wifi', termID: termId,
    ospf: 'Android 14', brand: 'TPLINK', locale: 'en_US', model: 'Pixel',
    termName: 'Pixel', termMeta: 'Pixel'
  });
  if (token) q.set('token', token);
  const url = base + path + '?' + q.toString();
  let out;
  try {
    out = transport ? await transport(url, { headers: signHeaders(body, path), body })
      : await httpsPost(url, signHeaders(body, path), body);
  } catch (e) {
    if (e && e.message === 'timeout') throw new TuyaError('Tapo took too long to answer. Try again in a moment.', 'timeout', 504);
    throw new TuyaError('Could not reach Tapo.', 'network');
  }
  if (!out || !out.json || typeof out.json.error_code !== 'number') {
    throw new TuyaError('Tapo sent an unreadable response (HTTP ' + (out && out.status) + ').', 'bad_response', 502);
  }
  return out.json;
}
function authError(env) {
  const code = env.error_code;
  if (code === ERR.MFA) return new TuyaError(
    'This TP-Link account asks for a verification code (MFA), which this link form can\'t complete yet. ' +
    'Turn off two-factor authentication for the account in the Tapo app, link here, then turn it back on — ' +
    'the saved sign-in keeps working.', 'mfa_required', 401);
  if (code === ERR.WRONG) return new TuyaError('The Tapo email or password is wrong.', code, 401);
  if (code === ERR.LOCKED) return new TuyaError('This TP-Link account is locked after too many attempts. Wait a while, then try again.', code, 429);
  return new TuyaError(env.msg || 'Tapo sign-in failed.', code || 'bad_response', 502);
}
// Full login: regional discovery, then login on the regional host. Saves the
// session (token + refresh token + host) under this household's keys.
async function loginWithPassword(creds) {
  creds = creds || config();
  if (!creds || !creds.email || !creds.password) throw new TuyaError('Tapo is not linked. Link your account in Me.', 'not_linked', 401);
  const termId = crypto.randomUUID();
  let host = HOST;
  const status = await post(HOST, '/api/v2/account/getAccountStatusAndUrl',
    { appType: APP_TYPE, cloudUserName: creds.email }, null, termId).catch(() => null);
  if (status && status.error_code === 0 && status.result && /^https:\/\/[a-z0-9.-]*tplinkcloud\.com$/.test(status.result.appServerUrl || '')) {
    host = status.result.appServerUrl;
  }
  const env = await post(host, '/api/v2/account/login', {
    appType: APP_TYPE, appVersion: APP_VER, cloudPassword: creds.password,
    cloudUserName: creds.email, platform: 'Android', refreshTokenNeeded: true,
    supportBindAccount: false, terminalUUID: termId, terminalName: 'Pixel', terminalMeta: 'Pixel'
  }, null, termId);
  if (env.error_code !== 0 || !env.result || !env.result.token) throw authError(env);
  const session = {
    token: env.result.token, refreshToken: env.result.refreshToken || '',
    host, termId, email: creds.email
  };
  await saveSession(session);
  return session;
}
async function refreshSession(session) {
  const env = await post(session.host, '/api/v2/account/refreshToken', {
    appType: APP_TYPE, refreshToken: session.refreshToken, terminalUUID: session.termId
  }, null, session.termId);
  if (env.error_code !== 0 || !env.result || !env.result.token) throw authError(env);
  const next = Object.assign({}, session, {
    token: env.result.token, refreshToken: env.result.refreshToken || session.refreshToken
  });
  await saveSession(next);
  return next;
}
// A working session: stored one, refreshed on expiry, full re-login as last resort.
async function session() {
  await ensureOwnerCreds();
  const cfg = config();
  let s = await loadSession();
  if (s && s.token && (!cfg || s.email === cfg.email)) return s;
  if (!cfg) throw new TuyaError('Tapo is not linked. Link your account in Me.', 'not_linked', 401);
  return loginWithPassword(cfg);
}
// Authenticated call with one refresh/re-login retry on token expiry.
async function callAuthed(path, bodyObj) {
  let s = await session();
  for (let attempt = 0; attempt < 2; attempt++) {
    const env = await post(s.host, path, bodyObj, s.token, s.termId);
    if (env.error_code === 0) return env.result || {};
    if (env.error_code === ERR.TOKEN_EXPIRED && attempt === 0) {
      if (s.refreshToken) { try { s = await refreshSession(s); continue; } catch (e) { /* fall through to login */ } }
      const cfg = config();
      if (cfg) { s = await loginWithPassword(cfg); continue; }
      throw new TuyaError('Your Tapo link expired. Link your account again in Me.', 'not_linked', 401);
    }
    throw new TuyaError(env.msg || 'Tapo returned an error.', env.error_code || 'bad_response', 502);
  }
}
// Device command through the cloud passthrough (plaintext inner SMART command;
// the cloud owns the device's secure session). Returns the inner result.
async function passthrough(deviceId, requestData) {
  const result = await callAuthed('/api/v2/common/passthrough',
    { deviceId, requestData: JSON.stringify(requestData) });
  let data = result.responseData;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { data = null; } }
  if (!data || typeof data !== 'object') throw new TuyaError('That Tapo device did not answer.', 'bad_response', 502);
  if (typeof data.error_code === 'number' && data.error_code !== 0) {
    throw new TuyaError('Tapo device refused the command (' + data.error_code + ').', data.error_code, 502);
  }
  return data.result || {};
}

// ---- Device classification + mapping to the app's device shape ----
// Tapo nicknames in the device list are often base64; decode when it round-trips.
function decodeAlias(alias) {
  const s = String(alias || '');
  if (/^[A-Za-z0-9+/]{4,}={0,2}$/.test(s) && s.length % 4 === 0) {
    try {
      const dec = Buffer.from(s, 'base64').toString('utf8');
      if (dec && !dec.includes('�') && Buffer.from(dec, 'utf8').toString('base64') === s) return dec;
    } catch (e) {}
  }
  return s;
}
const LIGHT_MODELS = /^(L5|L6|L9|KL)/i;
const PLUG_MODELS = /^(P1|S2|KP|HS|EP)/i;
function classify(d) {
  const model = String(d.deviceModel || d.deviceName || '');
  const type = String(d.deviceType || '');
  if (/CAMERA/i.test(type) || /^(C\d|TC\d)/i.test(model)) return 'camera';
  if (/^H1/i.test(model) || /HUB/i.test(type)) return 'hub';
  if (/^(P3|P304|P306|P316)/i.test(model)) return 'strip'; // child outlets: not in v1
  if (/BULB|LIGHT|STRIP/i.test(type) || LIGHT_MODELS.test(model)) return 'light';
  if (/PLUG|SWITCH/i.test(type) || PLUG_MODELS.test(model)) return 'plug';
  return 'generic';
}
// Tuya-style status map so existing tiles/controls render Tapo like Tuya.
function statusOf(kind, info, energy) {
  const st = {};
  if (kind === 'light') {
    st.switch_led = !!info.device_on;
    const hasColour = typeof info.hue === 'number' && typeof info.saturation === 'number';
    const ct = typeof info.color_temp === 'number' && info.color_temp > 0;
    st.work_mode = ct ? 'white' : (hasColour ? 'colour' : 'white');
    if (typeof info.brightness === 'number') st.bright_value_v2 = Math.max(10, Math.min(1000, info.brightness * 10));
    if (ct) st.temp_value_v2 = Math.round(Math.max(0, Math.min(1000, (info.color_temp - 2500) / 4)));
    if (hasColour) st.colour_data_v2 = {
      h: Math.round(info.hue), s: Math.round(info.saturation * 10),
      v: typeof info.brightness === 'number' ? info.brightness * 10 : 1000
    };
  } else {
    st.switch_1 = !!info.device_on;
    if (energy && typeof energy.current_power === 'number') {
      // Tapo reports milliwatts; cur_power is watts x10 in this app.
      st.cur_power = Math.round(energy.current_power / 100);
    }
  }
  return st;
}
function mapDevice(d, info, energy) {
  const kind = classify(d);
  const supported = kind === 'plug' || kind === 'light' || kind === 'generic';
  return {
    id: 'tp-' + d.deviceId,
    name: decodeAlias(d.alias) || d.deviceName || 'Tapo device',
    category: kind === 'light' ? 'dj' : 'cz',
    product: ['Tapo', d.deviceModel || d.deviceName].filter(Boolean).join(' '),
    online: d.status === 1 || d.status === '1' || d.status === true,
    status: supported ? statusOf(kind, info || {}, energy) : {},
    room: '',
    tp: true, kind, supported
  };
}
// Every Tapo device with live info, shared ~30 s between state/status/routes
// (one list call + one passthrough per supported device per cycle).
async function getAllDevices() {
  if (!isConfigured() && !(await loadSession())) return [];
  return cached('tapo:devices', 30000, async () => {
    const result = await callAuthed('/', { method: 'getDeviceList' });
    const list = Array.isArray(result.deviceList) ? result.deviceList : [];
    const out = [];
    for (const d of list) {
      if (!d || !d.deviceId) continue;
      const kind = classify(d);
      let info = {}, energy = null;
      if (kind === 'plug' || kind === 'light' || kind === 'generic') {
        try { info = await passthrough(d.deviceId, { method: 'get_device_info' }); }
        catch (e) { info = {}; }
        if (/^(P110|P115|P110M)/i.test(String(d.deviceModel || ''))) {
          try { energy = await passthrough(d.deviceId, { method: 'get_energy_usage' }); }
          catch (e) { energy = null; }
        }
      }
      out.push(mapDevice(d, info, energy));
    }
    return out;
  });
}
// Tuya-style commands -> Tapo set_device_info params. Null = unsupported.
function commandParams(commands) {
  const params = {};
  for (const c of commands || []) {
    if (!c) continue;
    if (/^switch(_led|_1)?$/.test(c.code) && typeof c.value === 'boolean') params.device_on = c.value;
    else if (/^bright_value(_v2)?$/.test(c.code) && typeof c.value === 'number') {
      params.device_on = true;
      params.brightness = Math.max(1, Math.min(100, Math.round(c.value / 10)));
    } else if (/^temp_value(_v2)?$/.test(c.code) && typeof c.value === 'number') {
      params.device_on = true;
      params.color_temp = Math.round(2500 + Math.max(0, Math.min(1000, c.value)) * 4);
    } else if (/^colour_data(_v2)?$/.test(c.code) && c.value && typeof c.value === 'object') {
      params.device_on = true;
      params.hue = Math.max(0, Math.min(360, Math.round(c.value.h || 0)));
      params.saturation = Math.max(0, Math.min(100, Math.round((c.value.s || 0) / 10)));
      if (typeof c.value.v === 'number') params.brightness = Math.max(1, Math.min(100, Math.round(c.value.v / 10)));
      params.color_temp = 0;
    }
  }
  return Object.keys(params).length ? params : null;
}
async function setStatus(deviceId, params) {
  await passthrough(deviceId, { method: 'set_device_info', params });
  return true;
}
// Scene/automation actions [{ deviceId: 'tp-...', props }]. Never throws.
async function runActions(actions) {
  const ok = [], failed = [];
  for (const a of actions || []) {
    const id = a && a.deviceId;
    try {
      const commands = Object.entries((a && a.props) || {}).map(([code, value]) => ({ code, value }));
      const params = commandParams(commands);
      if (!id || !params) throw new Error('unsupported Tapo action');
      await setStatus(String(id).slice(3), params);
      ok.push(id);
    } catch (e) { failed.push(id); }
  }
  return { ok, failed };
}
module.exports = {
  isConfigured, isLinked, config, tenantLogin, loginWithPassword, clearSession,
  getAllDevices, mapDevice, classify, statusOf, commandParams, setStatus, runActions,
  signHeaders, _setTransportForTests, SESSION_KEY, ensureOwnerCreds, saveOwnerCreds, clearOwnerCreds
};
