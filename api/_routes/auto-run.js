// POST /api/auto-run — evaluates app automations (2.93.36): the ones stored in
// settings because they involve eWeLink devices, which Tuya's cloud can't run.
// Hit about once a minute by an external cron carrying the x-auto-secret header
// (AUTO_RUN_SECRET). Device conditions fire on the edge (not-true → true between
// runs; the first sighting of a device never fires), schedules fire in their
// minute. match_type follows Tuya: 1 = any condition, 2 = all conditions.
// Nothing here throws after the secret check.
const crypto = require('crypto');
const { call, config, TuyaError } = require('../_lib/tuya');
const { handler } = require('../_lib/http');
const ew = require('../_lib/ewelink');
const store = require('../_lib/store');

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function secretOk(got, want) {
  const a = Buffer.from(String(got || '')), b = Buffer.from(String(want || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Local wall-clock parts in a timezone: { hm: 'HH:MM', date: 'YYYYMMDD', day: 0-6 (Sun=0) }.
function localParts(tz, when) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour: '2-digit', minute: '2-digit', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour12: false
  }).formatToParts(when);
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
  let hour = get('hour'); if (hour === '24') hour = '00';
  return {
    hm: hour + ':' + get('minute'),
    date: get('year') + get('month') + get('day'),
    day: Math.max(0, DAYS.indexOf(get('weekday')))
  };
}

function timerDue(disp, when) {
  let lp;
  try { lp = localParts((disp && disp.timezone_id) || 'Asia/Jakarta', when); }
  catch (e) { lp = localParts('Asia/Jakarta', when); }
  if (lp.hm !== String((disp && disp.time) || '').padStart(5, '0')) return false;
  const loops = String(disp.loops || '');
  const date = String(disp.date || '').replace(/-/g, '');
  const once = /^\d{8}$/.test(date) && (loops === '' || loops === '0000000');
  if (once) return lp.date === date;
  const l = /^[01]{7}$/.test(loops) ? loops : '1111111';
  return l[lp.day] === '1';
}

function cmpVal(cur, op, value) {
  if (op === '>') return Number(cur) > Number(value);
  if (op === '<') return Number(cur) < Number(value);
  if (typeof value === 'boolean') return Boolean(cur) === value;
  if (typeof value === 'number') return Number(cur) === value;
  return String(cur) === String(value);
}

async function run() {
  const now = Date.now();
  const meta = await store.getJSON('auto:meta', {});
  meta.fired = meta.fired || {};
  if (now - (meta.lastRun || 0) < 45000) return { ok: true, skipped: true };

  const settings = await store.getJSON('settings', {});
  const autos = [];
  for (const [homeId, list] of Object.entries(settings.appAutos || {})) {
    for (const a of list || []) if (a && a.enabled) autos.push(Object.assign({ homeId }, a));
  }
  const pending = await store.getJSON('auto:pending', []);
  if (!autos.length && !pending.length) {
    meta.lastRun = now;
    await store.setJSON('auto:meta', meta);
    return { ok: true, idle: true };
  }

  // Current states for every device any condition watches (each source only if used).
  const tuyaIds = new Set(), ewIds = new Set();
  for (const a of autos) for (const c of a.conditions || []) {
    if (Number(c.entity_type) !== 1) continue;
    (String(c.entity_id).startsWith('ew-') ? ewIds : tuyaIds).add(String(c.entity_id));
  }
  const states = {};
  if (tuyaIds.size) {
    const { uid } = config();
    const list = await call('GET', `/v1.0/users/${uid}/devices`);
    for (const d of list || []) {
      if (!tuyaIds.has(String(d.id))) continue;
      const st = {};
      for (const s of d.status || []) st[s.code] = s.value;
      states[String(d.id)] = st;
    }
  }
  if (ewIds.size) {
    const things = await ew.getAllThings();
    for (const t of things || []) {
      const id = 'ew-' + t.deviceid;
      if (ewIds.has(id)) states[id] = ew.switchStatus(t.params, ew.channelCap(t.uiid));
    }
  }

  const prev = await store.getJSON('auto:prev', {});
  const newPending = [];
  let settingsDirty = false;

  async function runEwAssigned(actions, homeId) {
    const assigned = new Set(((settings.ewelinkHomes || {})[homeId]) || []);
    const r = await ew.runActions((actions || []).filter((a) => assigned.has(a.deviceId)));
    return (r && r.failed) || [];
  }
  // Same logic as scene.js: app scenes run their eWeLink actions here; Tuya
  // scenes trigger on Tuya's cloud, then the stored eWeLink overlay runs here.
  async function runSceneActions(sceneId, homeId) {
    if (String(sceneId).startsWith('app-')) {
      const sc = ((settings.appScenes || {})[homeId] || []).find((s) => s.id === sceneId);
      if (sc) return runEwAssigned(sc.actions, homeId);
      return [];
    }
    await call('POST', `/v1.0/homes/${homeId}/scenes/${sceneId}/trigger`);
    const overlay = (settings.sceneEw || {})[sceneId];
    if (overlay && overlay.length) return runEwAssigned(overlay, homeId);
    return [];
  }

  // Runs actions in order; returns a list of failures ({executor, entity_id}) so the
  // caller can leave a trace in Activity. eWeLink failures arrive via runActions'
  // {failed} list (it doesn't throw), everything else via the catch.
  async function runActions(actions, homeId, autoName) {
    const list = actions || [];
    const failures = [];
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      try {
        if (a.action_executor === 'delay') {
          const p = a.executor_property || {};
          const secs = (Number(p.hours) || 0) * 3600 + (Number(p.minutes) || 0) * 60 + (Number(p.seconds) || 0);
          newPending.push({ fireAt: Date.now() + secs * 1000, homeId, autoName, actions: list.slice(i + 1) });
          return failures;
        }
        if (a.action_executor === 'dpIssue' || a.action_executor === 'device_issue' || a.action_executor === 'irIssue' || a.action_executor === 'irIssueVii') {
          const commands = Object.entries(a.executor_property || {}).map(([code, value]) => ({ code, value }));
          await call('POST', `/v1.0/devices/${a.entity_id}/commands`, { commands });
        } else if (a.action_executor === 'ewIssue') {
          const r = await ew.runActions([{ deviceId: a.entity_id, props: a.executor_property || {} }]);
          if (r && r.failed && r.failed.length) failures.push({ executor: a.action_executor, entity_id: a.entity_id });
        } else if (a.action_executor === 'ruleTrigger') {
          const failed = await runSceneActions(a.entity_id, homeId);
          for (const id of failed) failures.push({ executor: 'ewIssue', entity_id: id });
        } else if (a.action_executor === 'ruleEnable' || a.action_executor === 'ruleDisable') {
          const on = a.action_executor === 'ruleEnable';
          if (String(a.entity_id).startsWith('app-')) {
            const target = ((settings.appAutos || {})[homeId] || []).find((x) => x.id === a.entity_id);
            if (target && !!target.enabled !== on) { target.enabled = on; settingsDirty = true; }
          } else {
            await call('PUT', `/v1.0/homes/${homeId}/automations/${a.entity_id}/actions/${on ? 'enable' : 'disable'}`);
          }
        }
      } catch (e) {
        console.error('auto-run action:', a.action_executor, e && e.message);
        failures.push({ executor: a.action_executor, entity_id: a.entity_id });
      }
    }
    return failures;
  }

  // Activity entries are best-effort but no longer silent: a failed write is logged
  // so a missing entry can be diagnosed from the function logs.
  async function logActivity(homeId, text) {
    try {
      await store.addActivity({ userName: 'Automation', homeId, kind: 'automation', text });
    } catch (e) { console.error('auto-run activity log:', e && e.message); }
  }
  async function logFailures(homeId, autoName, failures) {
    for (const f of failures || []) {
      await logActivity(homeId, 'an action in "' + String(autoName || '').slice(0, 60) + '" failed (' + f.executor + ')');
    }
  }

  // Delayed leftovers from earlier runs that are due now.
  const stillPending = [];
  for (const item of pending) {
    if (item && item.fireAt <= now) {
      const failures = await runActions(item.actions, item.homeId, item.autoName);
      await logActivity(item.homeId, 'finished the delayed actions of "' + String(item.autoName || '').slice(0, 60) + '"');
      await logFailures(item.homeId, item.autoName, failures);
    } else if (item) stillPending.push(item);
  }

  const firedNames = [];
  for (const a of autos) {
    if (now - (meta.fired[a.id] || 0) < 90000) continue;
    const conds = (a.conditions || []).map((c) => {
      const type = Number(c.entity_type), disp = c.display || {};
      if (type === 6) { const due = timerDue(disp, new Date(now)); return { ok: due, edge: false, due }; }
      if (type === 1) {
        const cur = (states[String(c.entity_id)] || {})[disp.code];
        if (cur === undefined) return { ok: false, edge: false, due: false };
        const okNow = cmpVal(cur, disp.operator, disp.value);
        const prevVal = (prev[String(c.entity_id)] || {})[disp.code];
        const edge = okNow && prevVal !== undefined && !cmpVal(prevVal, disp.operator, disp.value);
        return { ok: okNow, edge, due: false };
      }
      return { ok: false, edge: false, due: false };
    });
    const anyEdge = conds.some((c) => c.edge || c.due);
    // Tuya match types: 1 = any condition, 2 = all conditions.
    const fire = Number(a.match_type) === 2
      ? (conds.length > 0 && conds.every((c) => c.ok) && anyEdge)
      : anyEdge;
    if (!fire) continue;
    meta.fired[a.id] = now;
    firedNames.push(a.name || '');
    await logActivity(a.homeId, 'ran the automation "' + String(a.name || '').slice(0, 60) + '"');
    const failures = await runActions(a.actions, a.homeId, a.name || '');
    await logFailures(a.homeId, a.name || '', failures);
  }

  for (const k of Object.keys(meta.fired)) if (now - meta.fired[k] > 86400000) delete meta.fired[k];
  meta.lastRun = now;
  await store.setJSON('auto:prev', states);
  await store.setJSON('auto:pending', stillPending.concat(newPending));
  await store.setJSON('auto:meta', meta);
  if (settingsDirty) await store.setJSON('settings', settings);
  return { ok: true, fired: firedNames };
}

module.exports = handler(['POST'], async (req) => {
  if (!process.env.AUTO_RUN_SECRET) throw new TuyaError('Automation runner is not configured.', 'not_configured', 503);
  if (!secretOk(req.headers && req.headers['x-auto-secret'], process.env.AUTO_RUN_SECRET)) {
    throw new TuyaError('Unauthorized.', 'unauthorized', 401);
  }
  try {
    return await run();
  } catch (e) {
    console.error('auto-run:', e && e.message);
    return { ok: false, error: (e && e.message) || 'auto-run failed' };
  }
}, { public: true });
