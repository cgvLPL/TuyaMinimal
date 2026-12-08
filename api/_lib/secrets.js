// Encryption for tenant Tuya secrets at rest (AES-256-GCM).
// Master key: TENANT_SECRET_KEY env, 32 bytes as base64 or hex. Generate with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
// Losing/rotating it makes stored tenant secrets unreadable (tenants re-enter
// them in the setup wizard); the owner household never uses this.
const crypto = require('crypto');
const { TuyaError } = require('./tuya');

function masterKey() {
  const raw = String(process.env.TENANT_SECRET_KEY || '').trim();
  if (!raw) return null;
  let key = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) key = Buffer.from(raw, 'hex');
  else { try { key = Buffer.from(raw, 'base64'); } catch (e) { key = null; } }
  return key && key.length === 32 ? key : null;
}
function configured() { return !!masterKey(); }
function requireKey() {
  const key = masterKey();
  if (!key) throw new TuyaError('Public sign-up is not set up on this server yet (TENANT_SECRET_KEY).', 'not_configured', 503);
  return key;
}
// Returns { iv, tag, ct } base64 — safe to store in KV, useless without the key.
function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', requireKey(), iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}
function decrypt(box) {
  if (!box || !box.iv || !box.tag || !box.ct) throw new TuyaError('Stored Tuya secret is missing. Re-enter it in Account setup.', 'needs_setup', 409);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', requireKey(), Buffer.from(box.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(box.ct, 'base64')), decipher.final()]).toString('utf8');
  } catch (e) {
    if (e instanceof TuyaError) throw e;
    throw new TuyaError('Stored Tuya secret could not be read. Re-enter it in Account setup.', 'needs_setup', 409);
  }
}

module.exports = { configured, encrypt, decrypt };
