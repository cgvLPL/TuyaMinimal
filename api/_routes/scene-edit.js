// POST /api/scene-edit
//   { op: 'create', homeId, name, background?, actions }
//   { op: 'update', homeId, sceneId, name, background?, actions }
//   { op: 'delete', homeId, sceneId }
// actions use Tuya's format: { action_executor, entity_id, executor_property }
// eWeLink actions (ewIssue, 2.93.36) can't live in Tuya scenes: mixed scenes keep
// their Tuya actions on Tuya's cloud and store the eWeLink ones as an overlay in
// settings (settings.sceneEw); scenes with only eWeLink actions are stored whole
// in settings (settings.appScenes, ids 'app-...'). Editing can move a scene
// between the two homes; the returned sceneId is the scene's current id.
const { call, TuyaError } = require('../_lib/tuya');
const { handler, requireId } = require('../_lib/http');
const { DEFAULT_BACKGROUND, cleanActions, bad, withIrFallback, splitEw } = require('../_lib/rules');
const activity = require('../_lib/activity');
const store = require('../_lib/store');
const access = require('../_lib/access');

const appId = () => 'app-' + ('00000000' + Math.random().toString(36).slice(2)).slice(-8);

async function loadSettings() {
  if (!store.enabled()) throw new TuyaError('eWeLink scenes need storage. See the README section "Sync and users".', 'no_storage', 503);
  return store.getJSON('settings', { icons: {} });
}
const appSceneOf = (ew, name, background) => ({
  id: appId(), name, background,
  actions: ew.map(({ deviceId, props }) => ({ deviceId, props }))
});
const noWaits = (actions) => {
  if (actions.some((a) => a.action_executor === 'delay')) throw bad('Waits only work in scenes that include Tuya devices.');
};

module.exports = handler(['POST'], async (req, body) => {
  const homeId = requireId(String(body.homeId || ''), 'home');
  access.requireHome(req.user, homeId);
  if (body.op === 'delete') {
    const sceneId = requireId(String(body.sceneId || ''), 'scene');
    if (sceneId.startsWith('app-')) {
      const settings = await loadSettings();
      const list = (settings.appScenes && settings.appScenes[homeId]) || [];
      const i = list.findIndex((s) => s.id === sceneId);
      if (i < 0) throw bad('Scene not found.');
      list.splice(i, 1);
      await store.setJSON('settings', settings);
    } else {
      await call('DELETE', `/v1.0/homes/${homeId}/scenes/${sceneId}`);
      if (store.enabled()) {
        const settings = await store.getJSON('settings', { icons: {} });
        if (settings.sceneEw && settings.sceneEw[sceneId]) {
          delete settings.sceneEw[sceneId];
          await store.setJSON('settings', settings);
        }
      }
    }
    await activity.log(req, { kind: 'edit', homeId, text: 'deleted the scene ' + (body.name ? '"' + activity.clean(body.name, 40) + '"' : '') });
    return { ok: true };
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 40) throw bad('Scene names must be 1 to 40 characters.');
  const background = typeof body.background === 'string' && /^https:\/\/[^\s"]{1,300}$/.test(body.background)
    ? body.background : DEFAULT_BACKGROUND;
  const actions = cleanActions(body.actions);
  // Restricted editors (admin guests) can only control devices in this home.
  await access.requireDevicesInHome(req.user, homeId, actions
    .filter((a) => ['dpIssue', 'device_issue', 'ewIssue', 'irIssue', 'irIssueVii', 'toggle', 'dpStep'].includes(a.action_executor))
    .map((a) => a.entity_id));
  const { tuya, ew } = splitEw(actions);
  // A wait on its own isn't a Tuya action a scene can be built from: scenes with
  // no Tuya device actions are app scenes (and waits there are rejected below).
  const hasTuya = tuya.some((a) => a.action_executor !== 'delay');
  if (ew.length && !store.enabled()) {
    throw new TuyaError('eWeLink scenes need storage. See the README section "Sync and users".', 'no_storage', 503);
  }
  const payload = { name, background, actions };

  if (body.op === 'create') {
    if (hasTuya) {
      const id = await withIrFallback(tuya, body.irEntities, (acts) => call('POST', `/v1.0/homes/${homeId}/scenes`, Object.assign({}, payload, { actions: acts })));
      if (ew.length) {
        const settings = await loadSettings();
        settings.sceneEw = settings.sceneEw || {};
        settings.sceneEw[String(id)] = ew;
        await store.setJSON('settings', settings);
      }
      await activity.log(req, { kind: 'edit', homeId, text: 'created the scene "' + activity.clean(name, 40) + '"' });
      return { ok: true, sceneId: String(id) };
    }
    noWaits(actions);
    const settings = await loadSettings();
    const scene = appSceneOf(ew, name, background);
    settings.appScenes = settings.appScenes || {};
    (settings.appScenes[homeId] = settings.appScenes[homeId] || []).push(scene);
    await store.setJSON('settings', settings);
    await activity.log(req, { kind: 'edit', homeId, text: 'created the scene "' + activity.clean(name, 40) + '"' });
    return { ok: true, sceneId: scene.id };
  }
  if (body.op === 'update') {
    const sceneId = requireId(String(body.sceneId || ''), 'scene');
    if (sceneId.startsWith('app-')) {
      const settings = await loadSettings();
      const list = (settings.appScenes && settings.appScenes[homeId]) || [];
      const i = list.findIndex((s) => s.id === sceneId);
      if (i < 0) throw bad('Scene not found.');
      if (hasTuya) {
        // Gained Tuya actions: move it to Tuya's cloud (+ overlay), drop the app copy.
        const id = await withIrFallback(tuya, body.irEntities, (acts) => call('POST', `/v1.0/homes/${homeId}/scenes`, Object.assign({}, payload, { actions: acts })));
        list.splice(i, 1);
        if (ew.length) { settings.sceneEw = settings.sceneEw || {}; settings.sceneEw[String(id)] = ew; }
        await store.setJSON('settings', settings);
        await activity.log(req, { kind: 'edit', homeId, text: 'edited the scene "' + activity.clean(name, 40) + '"' });
        return { ok: true, sceneId: String(id) };
      }
      noWaits(actions);
      list[i] = Object.assign(appSceneOf(ew, name, background), { id: sceneId });
      await store.setJSON('settings', settings);
      await activity.log(req, { kind: 'edit', homeId, text: 'edited the scene "' + activity.clean(name, 40) + '"' });
      return { ok: true, sceneId };
    }
    if (!hasTuya) {
      // Only eWeLink actions left: move it into the app, delete the Tuya scene.
      noWaits(actions);
      const settings = await loadSettings();
      await call('DELETE', `/v1.0/homes/${homeId}/scenes/${sceneId}`);
      const scene = appSceneOf(ew, name, background);
      settings.appScenes = settings.appScenes || {};
      (settings.appScenes[homeId] = settings.appScenes[homeId] || []).push(scene);
      if (settings.sceneEw) delete settings.sceneEw[sceneId];
      await store.setJSON('settings', settings);
      await activity.log(req, { kind: 'edit', homeId, text: 'edited the scene "' + activity.clean(name, 40) + '"' });
      return { ok: true, sceneId: scene.id };
    }
    await withIrFallback(tuya, body.irEntities, (acts) => call('PUT', `/v1.0/homes/${homeId}/scenes/${sceneId}`, Object.assign({}, payload, { actions: acts })));
    if (store.enabled()) {
      const settings = await store.getJSON('settings', { icons: {} });
      const had = !!(settings.sceneEw && settings.sceneEw[sceneId]);
      if (ew.length) {
        settings.sceneEw = settings.sceneEw || {};
        settings.sceneEw[sceneId] = ew;
        await store.setJSON('settings', settings);
      } else if (had) {
        delete settings.sceneEw[sceneId];
        await store.setJSON('settings', settings);
      }
    }
    await activity.log(req, { kind: 'edit', homeId, text: 'edited the scene "' + activity.clean(name, 40) + '"' });
    return { ok: true, sceneId };
  }
  throw bad('Unknown operation.');
}, { admin: true });
