// POST /api/scene  { homeId, sceneId }  → runs a tap-to-run scene
// Tuya scenes trigger on Tuya's cloud; their stored eWeLink actions (2.93.36)
// then run here. App scenes (ids 'app-...') run only their eWeLink actions.
// eWeLink failures never fail the request — the count comes back as ewFailed.
const { call, TuyaError } = require('../_lib/tuya');
const { handler, requireId } = require('../_lib/http');
const access = require('../_lib/access');
const activity = require('../_lib/activity');
const ew = require('../_lib/ewelink');
const store = require('../_lib/store');

// Runs eWeLink actions for one home: only devices assigned to the home run;
// the rest count as failed. Returns the failed count.
async function runEw(actions, homeId, settings) {
  const assigned = new Set((settings && settings.ewelinkHomes && settings.ewelinkHomes[homeId]) || []);
  const mine = [], unassigned = [];
  for (const a of actions || []) (assigned.has(a.deviceId) ? mine : unassigned).push(a);
  const r = await ew.runActions(mine);
  return unassigned.length + r.failed.length;
}

module.exports = handler(['POST'], async (req, body) => {
  const homeId = requireId(body.homeId, 'home');
  access.requireHome(req.user, homeId);
  const sceneId = requireId(body.sceneId, 'scene');
  // A storage hiccup must not stop Tuya scenes from running.
  const settings = store.enabled() ? await store.getJSON('settings', { icons: {} }).catch(() => null) : null;
  if (sceneId.startsWith('app-')) {
    const scene = settings && settings.appScenes && (settings.appScenes[homeId] || []).find((s) => s.id === sceneId);
    if (!scene) throw new TuyaError('Scene not found.', 'not_found', 404);
    const failed = await runEw(scene.actions, homeId, settings);
    await activity.log(req, { kind: 'scene', homeId, text: 'ran the scene ' + (body.name ? '"' + activity.clean(body.name, 40) + '"' : '') });
    return failed ? { ok: true, ewFailed: failed } : { ok: true };
  }
  await call('POST', `/v1.0/homes/${homeId}/scenes/${sceneId}/trigger`);
  let failed = 0;
  const overlay = settings && settings.sceneEw && settings.sceneEw[sceneId];
  if (overlay && overlay.length) {
    try { failed = await runEw(overlay, homeId, settings); } catch (e) { failed = overlay.length; }
  }
  await activity.log(req, { kind: 'scene', homeId, text: 'ran the scene ' + (body.name ? '"' + activity.clean(body.name, 40) + '"' : '') });
  return failed ? { ok: true, ewFailed: failed } : { ok: true };
});
