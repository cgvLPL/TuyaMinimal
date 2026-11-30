// POST /api/automation  { homeId, automationId, enabled }
// App automations (ids 'app-...', 2.93.36) flip their flag in settings instead.
const { call, TuyaError } = require('../_lib/tuya');
const { handler, requireId } = require('../_lib/http');
const access = require('../_lib/access');
const activity = require('../_lib/activity');
const store = require('../_lib/store');

module.exports = handler(['POST'], async (req, body) => {
  const homeId = requireId(body.homeId, 'home');
  access.requireHome(req.user, homeId);
  const id = requireId(body.automationId, 'automation');
  if (id.startsWith('app-')) {
    const settings = await store.getJSON('settings', { icons: {} });
    const a = ((settings.appAutos && settings.appAutos[homeId]) || []).find((x) => x.id === id);
    if (!a) throw new TuyaError('Automation not found.', 'not_found', 404);
    a.enabled = !!body.enabled;
    await store.setJSON('settings', settings);
    await activity.log(req, { kind: 'automation', homeId,
      text: (body.enabled ? 'turned on' : 'turned off') + ' the automation ' + (body.name ? '"' + activity.clean(body.name, 40) + '"' : '') });
    return { ok: true, enabled: !!body.enabled };
  }
  const action = body.enabled ? 'enable' : 'disable';
  await call('PUT', `/v1.0/homes/${homeId}/automations/${id}/actions/${action}`);
  await activity.log(req, { kind: 'automation', homeId,
    text: (body.enabled ? 'turned on' : 'turned off') + ' the automation ' + (body.name ? '"' + activity.clean(body.name, 40) + '"' : '') });
  return { ok: true, enabled: !!body.enabled };
});
