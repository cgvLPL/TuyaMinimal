// Automations ("when X, do Y"), admins only.
// GET  /api/automation-edit?homeId=..&id=..   → full automation (conditions, actions...)
// GET  /api/automation-edit?homeId=..&city=1  → { cityId, cityName } for sunrise/sunset and weather conditions
// POST /api/automation-edit { op: 'create' | 'update', homeId, automationId?, name, match_type,
//                             conditions, actions, background?, preconditions?, condition_rule? }
// POST /api/automation-edit { op: 'delete', homeId, automationId }
const { call, TuyaError } = require('../_lib/tuya');
const { cached } = require('../_lib/cache');
const { homeLocation } = require('../_lib/location');
const { handler, requireId } = require('../_lib/http');
const { DEFAULT_BACKGROUND, cleanValue, cleanActions, bad, PROP_KEY, withIrFallback, hasEw } = require('../_lib/rules');
const access = require('../_lib/access');
const activity = require('../_lib/activity');
const store = require('../_lib/store');

const ENTITY = /^[A-Za-z0-9_\-:.]{1,64}$/;
const appId = () => 'app-' + ('00000000' + Math.random().toString(36).slice(2)).slice(-8);

function cleanDisplay(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw bad('Every condition needs details.');
  const out = {};
  for (const [k, v] of Object.entries(d)) {
    if (!PROP_KEY.test(k)) throw bad('Invalid condition.');
    out[k] = cleanValue(v, 0);
  }
  return out;
}

function cleanConditions(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 10) throw bad('An automation needs 1 to 10 conditions.');
  return list.map((c, i) => {
    const type = Number(c && c.entity_type);
    if (![1, 3, 6, 15].includes(type)) throw bad('Unsupported condition type.');
    const id = String(c.entity_id || (type === 6 ? 'timer' : ''));
    if (!ENTITY.test(id)) throw bad('Invalid condition.');
    const display = cleanDisplay(c.display);
    if (type === 6) {
      if (!/^\d{2}:\d{2}$/.test(String(display.time || ''))) throw bad('Schedules need a time.');
      if (display.loops !== undefined && !/^[01]{7}$/.test(String(display.loops))) throw bad('Invalid days.');
      if (display.date !== undefined) {
        // Tuya and older clients sometimes send the date with dashes; the API
        // wants 8 digits. An empty date means no date — leave it off.
        const d = String(display.date).replace(/-/g, '');
        if (d === '') delete display.date;
        else if (!/^\d{8}$/.test(d)) throw bad('Invalid date.');
        else display.date = d;
      }
    }
    if (type === 1 && !['==', '>', '<'].includes(display.operator)) throw bad('Invalid comparison.');
    if (type === 3 && !/^[A-Za-z0-9]{1,20}$/.test(String(display.code || ''))) throw bad('Invalid weather condition.');
    const out = { entity_type: type, entity_id: id, order_num: i + 1, display };
    // Weather conditions carry the city's name, which the Tuya app shows.
    if (type === 3 && typeof c.entity_name === 'string' && c.entity_name.trim()) out.entity_name = c.entity_name.trim().slice(0, 60);
    return out;
  });
}

module.exports = handler(['GET', 'POST'], async (req, body) => {
  const q = req.method === 'GET' ? (req.query || {}) : body;
  const homeId = requireId(String(q.homeId || ''), 'home');
  access.requireHome(req.user, homeId);

  // The city Tuya uses for sunrise/sunset and weather conditions at this home.
  if (req.method === 'GET' && q.city) {
    const loc = await homeLocation(homeId);
    if (!loc) throw bad('Add your home\'s address in the Tuya app first (Home settings → Location).');
    const qs = '?lon=' + loc.lon.toFixed(6) + '&lat=' + loc.lat.toFixed(6);
    const c = await cached('city:' + loc.lat.toFixed(3) + ',' + loc.lon.toFixed(3), 7 * 24 * 3600 * 1000, async () => {
      try { return await call('GET', '/v2.0/iot-03/automations/cities/positions' + qs); }
      catch (e) { return call('GET', '/v1.0/iot-03/cities/positions' + qs); }
    });
    if (!c || !c.city_id) throw bad('Tuya couldn\'t find a city for your home\'s location.');
    return { cityId: String(c.city_id), cityName: c.city_name || loc.place || '' };
  }

  if (req.method === 'GET') {
    const id = requireId(String(q.id || ''), 'automation');
    // App automations (2.93.36) live in settings; answer in the same shape.
    if (id.startsWith('app-')) {
      const settings = store.enabled() ? await store.getJSON('settings', { icons: {} }) : {};
      const a = ((settings.appAutos && settings.appAutos[homeId]) || []).find((x) => x.id === id);
      if (!a) throw bad('Automation not found.');
      return {
        id: a.id, name: a.name || '', enabled: !!a.enabled,
        match_type: Number(a.match_type) || 1, condition_rule: '',
        background: '', preconditions: a.preconditions || [],
        conditions: a.conditions || [], actions: a.actions || []
      };
    }
    const a = await call('GET', `/v1.0/homes/${homeId}/automations/${id}`);
    return {
      id: String(a.automation_id || id), name: a.name || '', enabled: !!a.enabled,
      match_type: Number(a.match_type) || 1, condition_rule: a.condition_rule || '',
      background: a.background || '', preconditions: a.preconditions || [],
      conditions: a.conditions || [], actions: a.actions || []
    };
  }

  if (body.op === 'delete') {
    const id = requireId(String(body.automationId || ''), 'automation');
    if (id.startsWith('app-')) {
      const settings = store.enabled() ? await store.getJSON('settings', { icons: {} }) : {};
      const list = (settings.appAutos && settings.appAutos[homeId]) || [];
      const i = list.findIndex((a) => a.id === id);
      if (i < 0) throw bad('Automation not found.');
      list.splice(i, 1);
      await store.setJSON('settings', settings);
    } else {
      await call('DELETE', `/v1.0/homes/${homeId}/automations/${id}`);
    }
    await activity.log(req, { kind: 'edit', homeId, text: 'deleted the automation ' + (body.name ? '"' + activity.clean(body.name, 40) + '"' : '') });
    return { ok: true };
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 40) throw bad('Automation names must be 1 to 40 characters.');
  const match = Number(body.match_type);
  if (![1, 2, 3].includes(match)) throw bad('Choose whether any or all conditions must be met.');
  const payload = {
    name,
    background: typeof body.background === 'string' && /^https:\/\/[^\s"]{1,300}$/.test(body.background) ? body.background : DEFAULT_BACKGROUND,
    match_type: match,
    conditions: cleanConditions(body.conditions),
    actions: cleanActions(body.actions)
  };
  // Restricted editors (admin guests) can only watch/control devices that
  // belong to this home — app automations run commands directly, so a rule
  // aimed at another home's device would otherwise execute there.
  await access.requireDevicesInHome(req.user, homeId, [
    ...payload.conditions.filter((c) => c.entity_type === 1).map((c) => c.entity_id),
    ...payload.actions
      .filter((a) => ['dpIssue', 'device_issue', 'ewIssue', 'irIssue', 'irIssueVii', 'toggle', 'dpStep'].includes(a.action_executor))
      .map((a) => a.entity_id)
  ]);
  // Automations involving eWeLink devices (2.93.36) can't run on Tuya's cloud:
  // they're stored in settings and evaluated by the auto-run endpoint instead.
  const ewInvolved = payload.conditions.some((c) => String(c.entity_id).startsWith('ew-')) || hasEw(payload.actions);
  if (ewInvolved) {
    if (!store.enabled()) throw new TuyaError('eWeLink automations need storage. See the README section "Sync and users".', 'no_storage', 503);
    const WX_CODES = ['sunsetrise', 'temp', 'humidity', 'condition', 'windSpeed', 'pm25', 'aqi'];
    const badCond = payload.conditions.find((c) => ![1, 6].includes(c.entity_type) && !(c.entity_type === 3 && c.display && WX_CODES.includes(c.display.code)));
    if (badCond) throw bad(badCond.entity_type === 3
      ? 'That weather condition (' + String((badCond.display && badCond.display.code) || '?').slice(0, 30) + ') isn\'t supported in app automations yet.'
      : 'App automations can only use time, device and weather conditions for now.');
    if (![1, 2].includes(match)) throw bad('Custom condition rules aren\'t supported in app automations yet.');
    const preconditions = Array.isArray(body.preconditions) ? body.preconditions : [];
    if (preconditions.length > 5) throw bad('Too many preconditions.');
    if (preconditions.some((p) => !p || p.cond_type !== 'timeCheck')) throw bad('That precondition type isn\'t supported in app automations yet.');
    const cleanPre = preconditions.map((p) => cleanValue(p, 0));
    const OK_EXEC = ['dpIssue', 'device_issue', 'ewIssue', 'delay', 'ruleTrigger', 'ruleEnable', 'ruleDisable', 'irIssue', 'irIssueVii'];
    const unsupported = payload.actions.find((a) => !OK_EXEC.includes(a.action_executor));
    if (unsupported) throw bad('One of this automation\'s actions (' + unsupported.action_executor + ') isn\'t supported in app automations yet.');
    const settings = await store.getJSON('settings', { icons: {} });
    settings.appAutos = settings.appAutos || {};
    const list = settings.appAutos[homeId] = settings.appAutos[homeId] || [];
    if (body.op === 'create') {
      const entry = { id: appId(), name, enabled: true, match_type: match, conditions: payload.conditions, actions: payload.actions, preconditions: cleanPre };
      list.push(entry);
      await store.setJSON('settings', settings);
      await activity.log(req, { kind: 'edit', homeId, text: 'created the automation "' + activity.clean(name, 40) + '"' });
      return { ok: true, automationId: entry.id };
    }
    if (body.op === 'update') {
      const id = requireId(String(body.automationId || ''), 'automation');
      if (id.startsWith('app-')) {
        const i = list.findIndex((a) => a.id === id);
        if (i < 0) throw bad('Automation not found.');
        list[i] = Object.assign({}, list[i], { name, match_type: match, conditions: payload.conditions, actions: payload.actions, preconditions: cleanPre });
        await store.setJSON('settings', settings);
        await activity.log(req, { kind: 'edit', homeId, text: 'edited the automation "' + activity.clean(name, 40) + '"' });
        return { ok: true, automationId: id };
      }
      // Gained eWeLink content: store it here, delete the Tuya automation.
      const entry = { id: appId(), name, enabled: true, match_type: match, conditions: payload.conditions, actions: payload.actions, preconditions: cleanPre };
      list.push(entry);
      await store.setJSON('settings', settings);
      await call('DELETE', `/v1.0/homes/${homeId}/automations/${id}`);
      await activity.log(req, { kind: 'edit', homeId, text: 'edited the automation "' + activity.clean(name, 40) + '"' });
      return { ok: true, automationId: entry.id };
    }
    throw bad('Unknown operation.');
  }
  if (match === 3) {
    if (typeof body.condition_rule !== 'string' || !/^[c0-9\s&|()!]{1,200}$/.test(body.condition_rule)) throw bad('Invalid condition rule.');
    payload.condition_rule = body.condition_rule;
  }
  if (Array.isArray(body.preconditions) && body.preconditions.length) {
    if (body.preconditions.length > 5) throw bad('Too many preconditions.');
    payload.preconditions = body.preconditions.map((p) => cleanValue(p, 0));
  }

  if (body.op === 'create') {
    const id = await withIrFallback(payload.actions, body.irEntities, (actions) => call('POST', `/v1.0/homes/${homeId}/automations`, Object.assign({}, payload, { actions })));
    await activity.log(req, { kind: 'edit', homeId, text: 'created the automation "' + activity.clean(name, 40) + '"' });
    return { ok: true, automationId: String(id) };
  }
  if (body.op === 'update') {
    const id = requireId(String(body.automationId || ''), 'automation');
    if (id.startsWith('app-')) {
      // No eWeLink content left: move it back to Tuya's cloud.
      const newId = await withIrFallback(payload.actions, body.irEntities, (actions) => call('POST', `/v1.0/homes/${homeId}/automations`, Object.assign({}, payload, { actions })));
      if (store.enabled()) {
        const settings = await store.getJSON('settings', { icons: {} });
        const list = (settings.appAutos && settings.appAutos[homeId]) || [];
        const i = list.findIndex((a) => a.id === id);
        if (i >= 0) { list.splice(i, 1); await store.setJSON('settings', settings); }
      }
      await activity.log(req, { kind: 'edit', homeId, text: 'edited the automation "' + activity.clean(name, 40) + '"' });
      return { ok: true, automationId: String(newId) };
    }
    await withIrFallback(payload.actions, body.irEntities, (actions) => call('PUT', `/v1.0/homes/${homeId}/automations/${id}`, Object.assign({}, payload, { actions })));
    await activity.log(req, { kind: 'edit', homeId, text: 'edited the automation "' + activity.clean(name, 40) + '"' });
    return { ok: true, automationId: id };
  }
  throw bad('Unknown operation.');
}, { admin: true });
