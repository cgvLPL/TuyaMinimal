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
const tp = require('../_lib/tapo');
const services = require('../_lib/services');
const store = require('../_lib/store');
const autostore = require('../_lib/autostore');
const { homeLocation } = require('../_lib/location');
const { ewDelayPlan, ewToAutoAction } = require('../_lib/rules');
const { clampIrTemp, remotesOf } = require('../_lib/acbrand');
const IR_HUBS = ['wnykq', 'hwktwkq'];  // universal IR remote / IR hub categories (as in state.js)
const { sunEventUTC } = require('../_lib/sun');
const { currentWeather } = require('../_lib/weather');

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

// The sunrise/sunset instant whose LOCAL date (in tz) is `ymd`, as epoch ms.
// sunEventUTC works on UTC dates, so try the neighbouring UTC dates and pick the
// instant that lands on the wanted local date.
function sunInstant(lat, lon, ymd, isRise, tz) {
  const base = Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8));
  for (const off of [0, -1, 1]) {
    const d = new Date(base + off * 86400000);
    const s = '' + d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0');
    const ms = sunEventUTC(lat, lon, s, isRise);
    if (ms == null) continue;
    if (localParts(tz, new Date(ms)).date === ymd) return ms;
  }
  return null;
}

// Sunrise/sunset condition (entity_type 3, code 'sunsetrise'): due in the minute of
// the event (plus an optional minute offset), on the days its loops allow.
function sunDue(disp, loc, when, fallbackTz) {
  if (!loc) return false;
  const tz = (disp && disp.timezone_id) || fallbackTz || 'Asia/Jakarta';
  let lp;
  try { lp = localParts(tz, when); } catch (e) { lp = localParts('Asia/Jakarta', when); }
  const loops = String((disp && disp.loops) || '');
  const l = /^[01]{7}$/.test(loops) ? loops : '1111111';
  if (l[lp.day] !== '1') return false;
  const ms = sunInstant(loc.lat, loc.lon, lp.date, String(disp && disp.value) === 'sunrise', tz);
  if (ms == null) return false;
  const offset = Number(disp && disp.offset) || 0;
  return localParts(tz, new Date(ms + offset * 60000)).hm === lp.hm;
}

// Preconditions (Tuya's only kind: timeCheck). All must hold for the automation to fire.
function preconditionsMet(a, loc, when) {
  for (const p of a.preconditions || []) {
    if (!p || p.cond_type !== 'timeCheck') return false;
    const d = p.display || p.expr || {};
    const tz = d.timeZoneId || d.timezone_id || 'Asia/Jakarta';
    let lp;
    try { lp = localParts(tz, when); } catch (e) { lp = localParts('Asia/Jakarta', when); }
    const loops = String(d.loops || '');
    const l = /^[01]{7}$/.test(loops) ? loops : '1111111';
    if (l[lp.day] !== '1') return false;
    if (d.timeInterval === 'allDay') continue;
    if (d.timeInterval === 'daytime' || d.timeInterval === 'night') {
      if (!loc) return false;
      const rise = sunInstant(loc.lat, loc.lon, lp.date, true, tz);
      const set = sunInstant(loc.lat, loc.lon, lp.date, false, tz);
      if (rise == null || set == null) return false;
      const day = when.getTime() >= rise && when.getTime() < set;
      if (d.timeInterval === 'daytime' ? !day : day) return false;
      continue;
    }
    const start = String(d.start || '00:00').padStart(5, '0');
    const end = String(d.end || '23:59').padStart(5, '0');
    const inRange = start <= end ? (lp.hm >= start && lp.hm <= end) : (lp.hm >= start || lp.hm <= end);
    if (!inRange) return false;
  }
  return true;
}

function cmpVal(cur, op, value) {
  if (op === '>') return Number(cur) > Number(value);
  if (op === '<') return Number(cur) < Number(value);
  if (typeof value === 'boolean') return Boolean(cur) === value;
  if (typeof value === 'number') return Number(cur) === value;
  return String(cur) === String(value);
}

// Air-quality bands for pm25/aqi conditions saved with word values. Returned without
// spaces or case so 'veryUnhealthy', 'very unhealthy' and 'Very Unhealthy' all match
// (the condition's value is normalised the same way before comparing).
function airBand(code, n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return undefined;
  const cuts = code === 'pm25' ? [12, 35, 55, 150] : [50, 100, 150, 200];
  const names = ['good', 'moderate', 'unhealthy', 'veryunhealthy', 'hazardous'];
  for (let i = 0; i < cuts.length; i++) if (v <= cuts[i]) return names[i];
  return names[4];
}

// The value a weather condition compares against, picked from a weather state.
// The same pick for current and previous states keeps the edge test honest.
function wxPick(s, disp) {
  if (!s) return undefined;
  const code = disp.code;
  if (code === 'humidity') return typeof disp.value === 'string' ? s.humidity : s.humidityPct;
  if (code === 'condition' && disp.value === 'polluted') return s.aqi == null ? undefined : s.aqi > 100;
  if ((code === 'pm25' || code === 'aqi') && typeof disp.value === 'string') return airBand(code, s[code]);
  return s[code];
}

// When meta was last persisted per household (2.96.11): without Redis, a
// meta write every minute keeps Neon awake, so a run that only moved
// lastRun persists at most every 5 minutes. Fired-map changes always
// persist at once (they are the double-fire guard). With Redis the write
// is cheap and happens every run, exactly as before.
const metaPersistedAt = new Map();
async function persistMeta(meta, firedChanged) {
  const id = require('../_lib/context').tenantId();
  const now = Date.now();
  if (!autostore.redisConfigured() && !firedChanged &&
      now - (metaPersistedAt.get(id) || 0) < 5 * 60 * 1000) return;
  metaPersistedAt.set(id, now);
  await autostore.setJSON('auto:meta', meta);
}

async function runHousehold() {
  const now = Date.now();
  const [[meta, pending, prev], settings] = await Promise.all([
    autostore.getMany([['auto:meta', {}], ['auto:pending', []], ['auto:prev', {}]]),
    // Cached read (2.96.11): settings edits write through / bump the Redis
    // version stamp, so this is fresh without waking Neon every minute.
    store.getJSON('settings', {}, { cached: true })
  ]);
  meta.fired = meta.fired || {};
  if (now - (meta.lastRun || 0) < 45000) return { ok: true, skipped: true };
  const firedBefore = JSON.stringify(meta.fired);

  const autos = [];
  for (const [homeId, list] of Object.entries(settings.appAutos || {})) {
    for (const a of list || []) if (a && a.enabled) autos.push(Object.assign({ homeId }, a));
  }
  if (!autos.length && !pending.length) {
    meta.lastRun = now;
    await persistMeta(meta, false);
    return { ok: true, idle: true };
  }

  // Current states for every device any condition watches (each source only if used).
  const tuyaIds = new Set(), ewIds = new Set();
  for (const a of autos) for (const c of a.conditions || []) {
    if (Number(c.entity_type) !== 1) continue;
    (/^(ew|tp)-/.test(String(c.entity_id)) || services.byPrefix(c.entity_id) ? ewIds : tuyaIds).add(String(c.entity_id));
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
    try {
      const things = await ew.getAllThings();
      for (const t of things || []) {
        const id = 'ew-' + t.deviceid;
        if (ewIds.has(id)) states[id] = ew.switchStatus(t.params, ew.channelCap(t.uiid));
      }
    } catch (e) { /* eWeLink states just aren't refreshed this run */ }
    try {
      for (const d of await tp.getAllDevices()) {
        if (ewIds.has(d.id)) states[d.id] = d.status;
      }
    } catch (e) { /* Tapo states just aren't refreshed this run */ }
    for (const svc of services.SERVICES) {
      if (![...ewIds].some((id) => id.startsWith(svc.prefix))) continue;
      try {
        for (const d of await services.listDevices(svc)) {
          if (ewIds.has(d.id)) states[d.id] = d.status || {};
        }
      } catch (e) { /* that service's states just aren't refreshed this run */ }
    }
  }

  // Home locations, resolved lazily (only homes whose automations need the sun).
  const locByHome = {};
  async function locFor(homeId) {
    if (!(homeId in locByHome)) {
      try { locByHome[homeId] = await homeLocation(homeId); }
      catch (e) { locByHome[homeId] = null; }
    }
    return locByHome[homeId];
  }
  const needsSun = (a) => (a.conditions || []).some((c) => Number(c.entity_type) === 3 && c.display && c.display.code === 'sunsetrise')
    || (a.preconditions || []).some((p) => { const d = (p && (p.display || p.expr)) || {}; return d.timeInterval === 'daytime' || d.timeInterval === 'night'; });

  // Weather conditions (entity_type 3 besides sunsetrise): one Open-Meteo reading per
  // home, cached 10 minutes, stored under each condition's city id so the prev-state
  // snapshot and edge logic work exactly like device conditions.
  const wxNeeds = {};
  for (const a of autos) for (const c of a.conditions || []) {
    if (Number(c.entity_type) !== 3 || !c.display || c.display.code === 'sunsetrise') continue;
    const n = wxNeeds[a.homeId] = wxNeeds[a.homeId] || { cityIds: new Set(), needAir: false };
    n.cityIds.add(String(c.entity_id));
    if (c.display.code === 'pm25' || c.display.code === 'aqi' || (c.display.code === 'condition' && c.display.value === 'polluted')) n.needAir = true;
  }
  for (const [homeId, n] of Object.entries(wxNeeds)) {
    const loc = await locFor(homeId);
    if (!loc) continue;
    let wx = await autostore.getJSON('auto:wx:' + homeId, null);
    if (!wx || (n.needAir && !wx.air)) {
      try {
        const fresh = await currentWeather(loc.lat, loc.lon, n.needAir);
        wx = Object.assign({ at: Date.now(), air: !!n.needAir }, fresh);
        await autostore.setJSON('auto:wx:' + homeId, wx, 600);
      } catch (e) {
        console.error('auto-run weather:', e && e.message);
        wx = null;
      }
    }
    if (!wx) continue;
    const st = { temp: wx.temp, humidity: wx.humidityBand, humidityPct: wx.humidityPct, condition: wx.sky, windSpeed: wx.windSpeed, pm25: wx.pm25, aqi: wx.aqi };
    for (const cityId of n.cityIds) states[cityId] = st;
  }

  const newPending = [];
  let settingsDirty = false;

  async function runEwAssigned(actions, homeId) {
    const assigned = services.assignedIds(settings, homeId);
    const mine = (actions || []).filter((a) => assigned.has(a.deviceId));
    const r1 = await ew.runActions(mine.filter((a) => String(a.deviceId).startsWith('ew-')));
    const r2 = await tp.runActions(mine.filter((a) => String(a.deviceId).startsWith('tp-')));
    const r3 = await services.runActions(mine.filter((a) => services.byPrefix(a.deviceId)));
    return [...((r1 && r1.failed) || []), ...((r2 && r2.failed) || []), ...((r3 && r3.failed) || [])];
  }
  // Same logic as scene.js: app scenes run their eWeLink actions here; Tuya
  // scenes trigger on Tuya's cloud, then the stored eWeLink overlay runs here.
  async function runSceneActions(sceneId, homeId, autoName) {
    if (String(sceneId).startsWith('app-')) {
      const sc = ((settings.appScenes || {})[homeId] || []).find((s) => s.id === sceneId);
      if (sc) return runEwAssigned(sc.actions, homeId);
      return [];
    }
    await call('POST', `/v1.0/homes/${homeId}/scenes/${sceneId}/trigger`);
    const overlay = (settings.sceneEw || {})[sceneId];
    if (!overlay || !overlay.length) return [];
    // eWeLink actions behind a wait in the scene are queued for after that wait (2.93.40).
    const plan = ewDelayPlan(overlay);
    const failed = await runEwAssigned(plan.now, homeId);
    if (plan.later.length) {
      const assigned = services.assignedIds(settings, homeId);
      for (const g of plan.later) {
        const mine = g.entries.filter((a) => assigned.has(a.deviceId));
        for (const a of g.entries) if (!assigned.has(a.deviceId)) failed.push(a.deviceId);
        if (mine.length) newPending.push({ fireAt: Date.now() + g.delaySecs * 1000, homeId, autoName: autoName || '', actions: mine.map(ewToAutoAction) });
      }
    }
    return failed;
  }

  // IR remote brands, resolved lazily (only when an IR action actually runs) so
  // stored temperatures below a brand's floor can be raised at execution time.
  // Any failure leaves the map empty and actions run exactly as stored.
  let brandByRemote = null;
  async function irBrand(entityId) {
    if (!brandByRemote) {
      brandByRemote = {};
      try {
        const { uid } = config();
        const list = await call('GET', `/v1.0/users/${uid}/devices`);
        for (const h of (list || []).filter((d) => IR_HUBS.includes(d.category))) {
          const rems = await remotesOf(h.id).catch(() => []);
          for (const r of rems || []) brandByRemote[String(r.remote_id)] = r.brand_name || null;
        }
      } catch (e) { console.error('auto-run ir brands:', e && e.message); }
    }
    return brandByRemote[String(entityId)] || null;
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
          let props = a.executor_property || {};
          if (typeof props.T === 'number') props = clampIrTemp(props, await irBrand(a.entity_id));
          const commands = Object.entries(props).map(([code, value]) => ({ code, value }));
          await call('POST', `/v1.0/devices/${a.entity_id}/commands`, { commands });
        } else if (a.action_executor === 'ewIssue') {
          const runner = String(a.entity_id).startsWith('tp-') ? tp
            : services.byPrefix(a.entity_id) ? services : ew;
          const r = await runner.runActions([{ deviceId: a.entity_id, props: a.executor_property || {} }]);
          if (r && r.failed && r.failed.length) failures.push({ executor: a.action_executor, entity_id: a.entity_id });
        } else if (a.action_executor === 'ruleTrigger') {
          const failed = await runSceneActions(a.entity_id, homeId, autoName);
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
    const loc = needsSun(a) ? await locFor(a.homeId) : null;
    if (!preconditionsMet(a, loc, new Date(now))) continue;
    const timerTz = ((a.conditions || []).find((c) => Number(c.entity_type) === 6 && c.display && c.display.timezone_id) || {}).display;
    const conds = (a.conditions || []).map((c) => {
      const type = Number(c.entity_type), disp = c.display || {};
      if (type === 6) { const due = timerDue(disp, new Date(now)); return { ok: due, edge: false, due }; }
      if (type === 3 && disp.code === 'sunsetrise') { const due = sunDue(disp, loc, new Date(now), timerTz && timerTz.timezone_id); return { ok: due, edge: false, due }; }
      if (type === 3) {
        const cur = wxPick(states[String(c.entity_id)], disp);
        if (cur === undefined) return { ok: false, edge: false, due: false };
        const rawValue = (disp.code === 'condition' && disp.value === 'polluted') ? true : disp.value;
        const value = typeof rawValue === 'string' ? rawValue.toLowerCase().replace(/[\s_-]/g, '') : rawValue;
        const op = disp.operator || '==';
        const okNow = cmpVal(cur, op, value);
        const prevVal = wxPick(prev[String(c.entity_id)], disp);
        const edge = okNow && prevVal !== undefined && !cmpVal(prevVal, op, value);
        return { ok: okNow, edge, due: false };
      }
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
  // Write diet (2.96.11): unchanged prev/pending are not rewritten, and the
  // remaining writes go out as one batch. Behavior is identical — the same
  // values land in the same keys whenever they actually change.
  const nextPending = stillPending.concat(newPending);
  const writes = [];
  if (JSON.stringify(states) !== JSON.stringify(prev)) writes.push(['auto:prev', states]);
  if (JSON.stringify(nextPending) !== JSON.stringify(pending)) writes.push(['auto:pending', nextPending]);
  await autostore.setMany(writes);
  await persistMeta(meta, JSON.stringify(meta.fired) !== firedBefore);
  if (settingsDirty) await store.setJSON('settings', settings);
  return { ok: true, fired: firedNames };
}

// Multi-household (2.94.00): run the owner household, then each public
// household that finished setup, each in its own tenant context (own Tuya
// credentials, settings and auto:* state keys). One household's failure is
// logged and never stalls the rest. Households with no app automations
// return idle/skipped quickly, so the loop stays cheap.
async function runAll() {
  const ctx = require('../_lib/context');
  const tenants = require('../_lib/tenants');
  const auth = require('../_lib/auth');
  const results = {};
  try {
    results.owner = await ctx.run({ tenantId: 'owner', tuyaCfg: null, tenant: null }, runHousehold);
  } catch (e) {
    console.error('auto-run owner:', e && e.message);
    results.owner = { ok: false, error: (e && e.message) || 'failed' };
  }
  let ids = [];
  try { ids = await tenants.listTenantIds(); } catch (e) { /* no database: owner only */ }
  for (const id of ids) {
    try {
      const tenant = await tenants.getTenant(id);
      if (!tenant || tenant.disabled || !tenant.tuya) continue;
      results[id] = await ctx.run(auth.tenantContext(tenant), runHousehold);
    } catch (e) {
      console.error('auto-run tenant ' + id + ':', e && e.message);
      results[id] = { ok: false, error: (e && e.message) || 'failed' };
    }
  }
  const fired = [];
  for (const r of Object.values(results)) if (r && Array.isArray(r.fired)) fired.push(...r.fired);
  return { ok: true, fired, households: Object.keys(results).length, results };
}

module.exports = handler(['POST'], async (req) => {
  if (!process.env.AUTO_RUN_SECRET) throw new TuyaError('Automation runner is not configured.', 'not_configured', 503);
  if (!secretOk(req.headers && req.headers['x-auto-secret'], process.env.AUTO_RUN_SECRET)) {
    throw new TuyaError('Unauthorized.', 'unauthorized', 401);
  }
  try {
    return await runAll();
  } catch (e) {
    console.error('auto-run:', e && e.message);
    return { ok: false, error: (e && e.message) || 'auto-run failed' };
  }
}, { public: true });
