// POST /api/scene  { homeId, sceneId }  → runs a tap-to-run scene
// Tuya scenes trigger on Tuya's cloud; their stored eWeLink actions (2.93.36)
// then run here. App scenes (ids 'app-...') run only their eWeLink actions.
// eWeLink failures never fail the request — the count comes back as ewFailed.
const { call, TuyaError } = require('../_lib/tuya');
const { handler, requireId } = require('../_lib/http');
const access = require('../_lib/access');
const activity = require('../_lib/activity');
const ew = require('../_lib/ewelink');
const tp = require('../_lib/tapo');
const store = require('../_lib/store');
const { ewDelayPlan, ewToAutoAction } = require('../_lib/rules');

// Runs eWeLink actions for one home: only devices assigned to the home run;
// the rest count as failed. Returns the failed count.
async function runEw(actions, homeId, settings) {
  const assigned = new Set([
    ...((settings && settings.ewelinkHomes && settings.ewelinkHomes[homeId]) || []),
    ...((settings && settings.tapoHomes && settings.tapoHomes[homeId]) || [])
  ]);
  const mine = [], unassigned = [];
  for (const a of actions || []) (assigned.has(a.deviceId) ? mine : unassigned).push(a);
  const r1 = await ew.runActions(mine.filter((a) => String(a.deviceId).startsWith('ew-')));
  const r2 = await tp.runActions(mine.filter((a) => String(a.deviceId).startsWith('tp-')));
  return unassigned.length + r1.failed.length + r2.failed.length;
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
    // eWeLink actions behind a wait in the scene run after that wait, via the
    // automation runner's pending queue; the rest run now (2.93.40).
    const plan = ewDelayPlan(overlay);
    try { failed = await runEw(plan.now, homeId, settings); } catch (e) { failed = plan.now.length; }
    if (plan.later.length) {
      try {
        const assigned = new Set([...((settings.ewelinkHomes && settings.ewelinkHomes[homeId]) || []), ...((settings.tapoHomes && settings.tapoHomes[homeId]) || [])]);
        const pending = await store.getJSON('auto:pending', []);
        for (const g of plan.later) {
          const mine = g.entries.filter((a) => assigned.has(a.deviceId));
          failed += g.entries.length - mine.length;
          if (mine.length) pending.push({ fireAt: Date.now() + g.delaySecs * 1000, homeId, autoName: body.name || 'a scene', actions: mine.map(ewToAutoAction) });
        }
        await store.setJSON('auto:pending', pending);
      } catch (e) {
        // Queueing failed: run them now rather than lose them.
        try { failed += await runEw(plan.later.flatMap((g) => g.entries), homeId, settings); } catch (e2) { failed += plan.later.reduce((n, g) => n + g.entries.length, 0); }
      }
    }
  }
  await activity.log(req, { kind: 'scene', homeId, text: 'ran the scene ' + (body.name ? '"' + activity.clean(body.name, 40) + '"' : '') });
  return failed ? { ok: true, ewFailed: failed } : { ok: true };
});
