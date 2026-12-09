// Shared validation for scene and automation actions (Tuya's format).
const { TuyaError } = require('./tuya');
const { requireId } = require('./http');

const DEFAULT_BACKGROUND = 'https://images.tuyacn.com/smart/rule/cover/sport.png';
const EXECUTORS = ['dpIssue', 'delay', 'device_issue', 'device_group_issue', 'irIssue', 'irIssueVii', 'ruleTrigger', 'ruleEnable', 'ruleDisable', 'deviceGroupDpIssue', 'toggle', 'dpStep', 'ewIssue'];
const bad = (msg) => new TuyaError(msg, 'bad_request', 400);
const PROP_KEY = /^[A-Za-z0-9_+\-]{1,48}$/;

function cleanValue(v, depth) {
  if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return v;
  if (typeof v === 'string' && v.length <= 256) return v;
  // Actions kept from the Tuya app (e.g. IR) can carry small nested objects; pass them through.
  if (v && typeof v === 'object' && depth < 3) {
    const out = Array.isArray(v) ? [] : {};
    for (const [k, x] of Object.entries(v)) out[k] = cleanValue(x, depth + 1);
    return out;
  }
  throw bad('Invalid action value.');
}

function cleanActions(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 40) throw bad('A scene needs 1 to 40 actions.');
  if (JSON.stringify(list).length > 20000) throw bad('This scene is too large.');
  const out = list.map((a) => {
    if (!a || !EXECUTORS.includes(a.action_executor)) throw bad('Unsupported action type.');
    const action = { action_executor: a.action_executor };
    if (a.action_executor === 'delay') {
      const p = a.executor_property || {};
      const parts = ['hours', 'minutes', 'seconds'].map((k) => {
        const n = Number(p[k] || 0);
        if (!Number.isInteger(n) || n < 0 || n > 59) throw bad('Invalid delay.');
        return n;
      });
      if (!parts.some((n) => n > 0)) throw bad('A delay must be longer than 0 seconds.');
      action.executor_property = { hours: String(parts[0]), minutes: String(parts[1]), seconds: String(parts[2]) };
      return action;
    }
    // eWeLink actions (2.93.36): switch on/off only, on an ew-<deviceid> device.
    // Tapo actions (2.95.00) ride the same executor on a tp-<deviceid> device and
    // may also set brightness / colour temperature / colour (Tuya-style codes).
    if (a.action_executor === 'ewIssue') {
      const id = String(a.entity_id || '');
      const svcPrefixes = require('./services').PREFIXES;
      const isSvc = svcPrefixes.some((p) => id.startsWith(p));
      if (!/^(ew|tp)-[A-Za-z0-9_-]{1,64}$/.test(id) && !(isSvc && /^[A-Za-z0-9_-]{1,64}$/.test(id))) {
        throw bad('Invalid external-service device.');
      }
      action.entity_id = id;
      const props = a.executor_property || {};
      if (typeof props !== 'object' || Array.isArray(props)) throw bad('Invalid action.');
      action.executor_property = {};
      for (const [k, v] of Object.entries(props)) {
        if (id.startsWith('tp-') || isSvc) {
          const okProp = (/^switch(_led|_(usb)?\d+)?$/.test(k) && typeof v === 'boolean')
            || (/^(bright|temp)_value(_v2)?$/.test(k) && typeof v === 'number' && v >= 0 && v <= 1000)
            || (/^colour_data(_v2)?$/.test(k) && v && typeof v === 'object' && ['h','s','v'].every((x) => typeof v[x] === 'number'))
            || (k === 'percent_control' && typeof v === 'number' && v >= 0 && v <= 100)
            || (k === 'control' && ['open', 'close', 'stop'].includes(v))
            || (k === 'temp_set' && typeof v === 'number' && v >= 5 && v <= 40)
            || ((k === 'mode' || k === 'fan_speed_enum') && typeof v === 'string' && v.length <= 24);
          if (!okProp) throw bad('That action isn\'t supported for this service device.');
          action.executor_property[k] = cleanValue(v, 0);
        } else {
          if (!/^switch_(usb)?\d+$/.test(k) || typeof v !== 'boolean') throw bad('eWeLink actions can only turn switches on or off.');
          action.executor_property[k] = v;
        }
      }
      if (!Object.keys(action.executor_property).length) throw bad('Every device needs something to do.');
      return action;
    }
    if (a.entity_id) action.entity_id = requireId(String(a.entity_id), 'device');
    const props = a.executor_property || {};
    if (typeof props !== 'object' || Array.isArray(props)) throw bad('Invalid action.');
    action.executor_property = {};
    for (const [k, v] of Object.entries(props)) {
      if (!PROP_KEY.test(k)) throw bad('Invalid action code.');
      action.executor_property[k] = cleanValue(v, 0);
    }
    if (a.action_executor === 'dpIssue' && !Object.keys(action.executor_property).length) throw bad('Every device needs something to do.');
    return action;
  });
  if (out[out.length - 1].action_executor === 'delay') throw bad('A scene can\'t end with a delay.');
  return out;
}


// IR remotes in scenes and automations: Tuya accepts their standard instructions as device
// actions; some accounts expect the IR-specific action type instead. Try one, then the other.
function irVariants(actions, irIds) {
  const set = new Set((Array.isArray(irIds) ? irIds : []).map(String));
  if (!set.size || !actions.some((a) => set.has(a.entity_id) && a.action_executor === 'dpIssue')) return [actions];
  return [actions, actions.map((a) => (set.has(a.entity_id) && a.action_executor === 'dpIssue' ? Object.assign({}, a, { action_executor: 'irIssue' }) : a))];
}
async function withIrFallback(actions, irIds, send) {
  let firstErr = null;
  for (const variant of irVariants(actions, irIds)) {
    try { return await send(variant); } catch (e) { if (!firstErr) firstErr = e; }
  }
  throw firstErr;
}

// eWeLink actions can't live in Tuya scenes, so scene saves split them out:
// `at` counts the Tuya actions before each one, keeping the editor's order, and
// `delay` is the total wait (seconds) of the Tuya actions before it, so the
// eWeLink part can honour the scene's waits when it runs (2.93.40).
function delaySecsOf(a) {
  if (!a || a.action_executor !== 'delay') return 0;
  const p = a.executor_property || {};
  return (Number(p.hours) || 0) * 3600 + (Number(p.minutes) || 0) * 60 + (Number(p.seconds) || 0);
}
function splitEw(actions) {
  const tuya = [], ew = [];
  let delay = 0;
  for (const a of actions || []) {
    if (a && a.action_executor === 'ewIssue') ew.push({ at: tuya.length, deviceId: a.entity_id, props: a.executor_property || {}, delay });
    else { tuya.push(a); delay += delaySecsOf(a); }
  }
  return { tuya, ew };
}
// Splits stored eWeLink scene actions into ones to run now and ones to run after
// their recorded wait. Entries saved before 2.93.40 have no delay → run now.
function ewDelayPlan(actions) {
  const now = [], later = new Map();
  for (const a of actions || []) {
    const d = Number(a && a.delay) || 0;
    if (d > 0) { if (!later.has(d)) later.set(d, []); later.get(d).push(a); }
    else now.push(a);
  }
  return { now, later: [...later.entries()].map(([delaySecs, entries]) => ({ delaySecs, entries })) };
}
const ewToAutoAction = (a) => ({ action_executor: 'ewIssue', entity_id: a.deviceId, executor_property: a.props || {} });
function hasEw(actions) {
  return (actions || []).some((a) => a && a.action_executor === 'ewIssue');
}

module.exports = { DEFAULT_BACKGROUND, cleanValue, cleanActions, bad, PROP_KEY, withIrFallback, splitEw, hasEw, delaySecsOf, ewDelayPlan, ewToAutoAction };
