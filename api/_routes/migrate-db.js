// POST /api/router?r=migrate-db — TEMPORARY database migration endpoint
// (2.96.14; auth switched to AUTO_RUN_SECRET in 2.96.15). Copies/merges whole tables between Neon (source) and Turso
// (target) server-side, where both credential sets already live, so no
// database password or token ever passes through chat or a local script.
//
// Auth: x-migrate-secret header must equal env AUTO_RUN_SECRET (the
// automation runner's secret, reused temporarily — no separate migrate
// secret to provision). Constant-time compare. With AUTO_RUN_SECRET
// unset the route answers 404
// like an unknown endpoint — disabled. Responses carry counts, key names
// and SHA-256 hashes only, never row values; nothing here logs secrets or
// values.
//
// Ops (JSON body {op}):
//   status  configured/active state + row counts per backend.
//   copy    Neon -> Turso upsert of every KV row (expires_at verbatim) and
//           insert-or-ignore of every activity row. Idempotent. Returns
//           counts plus a manifest {kv: {key: sha256(value|expires_at)},
//           activityIds: [...]} — save it: it is the flip-time baseline for
//           the three-way merge.
//   merge   body {manifest}. Source Neon (by then pointing at the newer
//           database), target live Turso. Per KV key: changed in source
//           since the manifest and unchanged in target -> copy; changed in
//           both (differently) -> conflict, target kept, key listed; new in
//           source -> copy unless target already holds a different value
//           (conflict); deleted in source -> reported, never deleted from
//           target. Activity merges as a union by id.
//
// Remove this route (and TURSO_ACTIVE) in the cleanup release once the
// migration is done.
const crypto = require('crypto');
const { handler } = require('../_lib/http');
const { TuyaError } = require('../_lib/tuya');
const store = require('../_lib/store');

function secretOk(got, want) {
  const a = crypto.createHash('sha256').update(String(got || '')).digest();
  const b = crypto.createHash('sha256').update(String(want || '')).digest();
  return crypto.timingSafeEqual(a, b);
}

const hashRow = (r) => crypto.createHash('sha256')
  .update(String(r.value) + '|' + (r.expires_at || '')).digest('hex');

function requireBoth(raw) {
  if (!raw.neon.configured() || !raw.turso.configured()) {
    throw new TuyaError('Both databases must be configured for migration.', 'not_configured', 503);
  }
}

async function status(raw) {
  const state = store._backendState();
  const out = { ok: true, active: state.active, neon: { configured: state.neonConfigured }, turso: { configured: state.tursoConfigured, active: state.tursoActive } };
  if (raw.neon.configured()) out.neon.counts = await raw.neon.counts();
  if (raw.turso.configured()) out.turso.counts = await raw.turso.counts();
  return out;
}

async function copy(raw) {
  requireBoth(raw);
  const kv = await raw.neon.listAllKv();
  const activity = await raw.neon.listAllActivity();
  await raw.turso.upsertKvRows(kv);
  await raw.turso.insertActivityRows(activity);
  store.clearCache();
  const manifest = { kv: {}, activityIds: activity.map((r) => r.id) };
  for (const r of kv) manifest.kv[r.key] = hashRow(r);
  return { ok: true, copied: { kv: kv.length, activity: activity.length }, manifest };
}

async function merge(raw, manifest) {
  requireBoth(raw);
  if (!manifest || typeof manifest !== 'object' || !manifest.kv || typeof manifest.kv !== 'object') {
    throw new TuyaError('A manifest from the copy step is required.', 'bad_request', 400);
  }
  const base = manifest.kv;
  const [srcKv, tgtKv, srcAct, tgtAct] = await Promise.all([
    raw.neon.listAllKv(), raw.turso.listAllKv(),
    raw.neon.listAllActivity(), raw.turso.listAllActivity()
  ]);
  const tgtByKey = new Map(tgtKv.map((r) => [r.key, r]));
  const toCopy = [], conflicts = [];
  let unchanged = 0;
  for (const r of srcKv) {
    const srcHash = hashRow(r);
    const tgt = tgtByKey.get(r.key);
    const tgtHash = tgt ? hashRow(tgt) : null;
    if (srcHash === tgtHash) { unchanged++; continue; }
    if (Object.prototype.hasOwnProperty.call(base, r.key)) {
      const srcChanged = srcHash !== base[r.key];
      const tgtChanged = tgtHash !== base[r.key]; // includes deleted-in-target
      if (srcChanged && !tgtChanged) toCopy.push(r);
      else if (srcChanged && tgtChanged) conflicts.push(r.key);
      else unchanged++; // source unchanged; target's newer value (or deletion) stands
    } else if (!tgt) {
      toCopy.push(r); // new in source, absent in target
    } else {
      conflicts.push(r.key); // created independently on both sides, differently
    }
  }
  const srcKeys = new Set(srcKv.map((r) => r.key));
  const deletedInSource = Object.keys(base).filter((k) => !srcKeys.has(k));
  const tgtActIds = new Set(tgtAct.map((r) => r.id));
  const newActivity = srcAct.filter((r) => !tgtActIds.has(r.id));
  await raw.turso.upsertKvRows(toCopy);
  await raw.turso.insertActivityRows(newActivity);
  store.clearCache();
  return {
    ok: true,
    copied: { kv: toCopy.length, activity: newActivity.length },
    unchanged,
    conflicts,
    deletedInSource
  };
}

module.exports = handler(['POST'], async (req, body) => {
  if (!process.env.AUTO_RUN_SECRET) {
    throw new TuyaError('Unknown endpoint.', 'not_found', 404);
  }
  if (!secretOk(req.headers && req.headers['x-migrate-secret'], process.env.AUTO_RUN_SECRET)) {
    throw new TuyaError('Unauthorized.', 'unauthorized', 401);
  }
  const raw = store._raw();
  const op = body && body.op;
  if (op === 'status') return status(raw);
  if (op === 'copy') return copy(raw);
  if (op === 'merge') return merge(raw, body.manifest);
  throw new TuyaError('Unknown migration op.', 'bad_request', 400);
}, { public: true });
