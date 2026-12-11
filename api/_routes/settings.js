// GET  /api/settings              → shared settings (custom icons, card order)
// POST /api/settings { icons: { deviceId: iconKey | null } }   → merge and save
// POST /api/settings { channelIcons: { 'deviceId:switch_1': iconKey | null } } → merge and save
// POST /api/settings { order: { homeId, ids: [deviceId, ...] } } → save the card order for one home
// POST /api/settings { hidden: { homeId, ids: [deviceId, ...] } } → devices hidden from Home in one home
// POST /api/settings { shown: { homeId, ids: [deviceId, ...] } } → reading devices made visible on Home in one home
// POST /api/settings { split: { homeId, ids: [deviceId, ...] } } → multi-switch devices split into one tile per switch in one home
// POST /api/settings { hiddenChannels: { homeId, ids: ['deviceId:switch_1', ...] } } → single switches hidden from Home in one home
// POST /api/settings { floors: { homeId, list: [{ id, name }], room: { roomName: floorId } } } → the home's floors
// POST /api/settings { party: { homeId, ids: [lightId, ...], bpm, colour } } → Party scene setup for one home
// POST /api/settings { ewelinkHomes: { homeId, ids: ['ew-<deviceid>', ...] } } → eWeLink devices assigned to one home
const { handler, requireId } = require('../_lib/http');
const { TuyaError } = require('../_lib/tuya');
const store = require('../_lib/store');
const access = require('../_lib/access');
const services = require('../_lib/services');

const DEV = /^[A-Za-z0-9_-]{1,64}$/, ICON = /^[a-z]{1,16}$/;

module.exports = handler(['GET', 'POST'], async (req, body) => {
  if (!store.enabled()) throw new TuyaError('Sync needs storage. See the README section "Sync and users".', 'no_storage', 503);
  const settings = await store.getJSON('settings', { icons: {} });
  settings.icons = settings.icons || {};
  settings.channelIcons = settings.channelIcons || {};
  settings.order = settings.order || {};
  settings.hidden = settings.hidden || {};
  settings.shown = settings.shown || {};
  settings.split = settings.split || {};
  settings.hiddenChannels = settings.hiddenChannels || {};
  settings.floors = settings.floors || {};
  settings.ewelinkHomes = settings.ewelinkHomes || {};
  settings.tapoHomes = settings.tapoHomes || {};
  settings.party = settings.party || {};
  for (const k of services.HOMES_KEYS) settings[k] = settings[k] || {};
  if (req.method === 'GET') {
    if (req.user && req.user.guest) {
      // Guests only ever see the shared home's slice of the host's settings.
      const keep = new Set((req.user.homes || []).map(String));
      const trimmed = { icons: settings.icons, channelIcons: settings.channelIcons };
      for (const k of ['order','hidden','shown','split','hiddenChannels','floors','ewelinkHomes','tapoHomes','party', ...services.HOMES_KEYS]) {
        trimmed[k] = {};
        for (const [homeId, v] of Object.entries(settings[k] || {})) if (keep.has(String(homeId))) trimmed[k][homeId] = v;
      }
      Object.assign(trimmed, services.namesForHomes(settings, Array.from(keep)));
      return trimmed;
    }
    return settings;
  }
  if (req.user && req.user.guest && (body.ewelinkHomes || body.tapoHomes || body.icons || body.channelIcons ||
      services.HOMES_KEYS.some((k) => body[k]))) {
    throw new TuyaError('Guests can\'t change household-wide settings in a shared home.', 'forbidden', 403);
  }
  if (body.party && typeof body.party === 'object') {
    // Party scene setup is scene editing: admins only (an admin guest may
    // edit their granted home, like scene-edit; members just tap the tile).
    if (!req.user || req.user.role !== 'admin') {
      throw new TuyaError('Only admins can change the Party scene setup.', 'forbidden', 403);
    }
    const homeId = String(body.party.homeId || '');
    if (!DEV.test(homeId)) throw new TuyaError('Unknown home.', 'bad_request', 400);
    access.requireHome(req.user, homeId);
    const ids = Array.isArray(body.party.ids) ? body.party.ids.filter((x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(x)) : null;
    if (!ids || ids.length > 100) throw new TuyaError('Bad Party light list.', 'bad_request', 400);
    const bpm = Math.min(180, Math.max(30, Math.round(Number(body.party.bpm) || 120)));
    await access.requireDevicesInHome(req.user, homeId, ids);
    settings.party[homeId] = { ids: Array.from(new Set(ids)), bpm, colour: !!body.party.colour };
  }
  if (body.order && typeof body.order === 'object') {
    const homeId = String(body.order.homeId || '');
    if (!DEV.test(homeId)) throw new TuyaError('Unknown home.', 'bad_request', 400);
    access.requireHome(req.user, homeId);
    const ids = Array.isArray(body.order.ids) ? body.order.ids.filter((x) => typeof x === 'string' && DEV.test(x)) : null;
    if (!ids || ids.length > 500) throw new TuyaError('Bad order.', 'bad_request', 400);
    if (ids.length) settings.order[homeId] = Array.from(new Set(ids)); else delete settings.order[homeId];
  }
  if (body.hidden && typeof body.hidden === 'object') {
    const homeId = String(body.hidden.homeId || '');
    if (!DEV.test(homeId)) throw new TuyaError('Unknown home.', 'bad_request', 400);
    access.requireHome(req.user, homeId);
    const ids = Array.isArray(body.hidden.ids) ? body.hidden.ids.filter((x) => typeof x === 'string' && DEV.test(x)) : null;
    if (!ids || ids.length > 500) throw new TuyaError('Bad list of hidden devices.', 'bad_request', 400);
    if (ids.length) settings.hidden[homeId] = Array.from(new Set(ids)); else delete settings.hidden[homeId];
  }
  if (body.shown && typeof body.shown === 'object') {
    const homeId = String(body.shown.homeId || '');
    if (!DEV.test(homeId)) throw new TuyaError('Unknown home.', 'bad_request', 400);
    access.requireHome(req.user, homeId);
    const ids = Array.isArray(body.shown.ids) ? body.shown.ids.filter((x) => typeof x === 'string' && DEV.test(x)) : null;
    if (!ids || ids.length > 500) throw new TuyaError('Bad list of shown sensors.', 'bad_request', 400);
    if (ids.length) settings.shown[homeId] = Array.from(new Set(ids)); else delete settings.shown[homeId];
  }
  if (body.split && typeof body.split === 'object') {
    const homeId = String(body.split.homeId || '');
    if (!DEV.test(homeId)) throw new TuyaError('Unknown home.', 'bad_request', 400);
    access.requireHome(req.user, homeId);
    const ids = Array.isArray(body.split.ids) ? body.split.ids.filter((x) => typeof x === 'string' && DEV.test(x)) : null;
    if (!ids || ids.length > 500) throw new TuyaError('Bad list of split devices.', 'bad_request', 400);
    if (ids.length) settings.split[homeId] = Array.from(new Set(ids)); else delete settings.split[homeId];
  }
  if (body.hiddenChannels && typeof body.hiddenChannels === 'object') {
    const homeId = String(body.hiddenChannels.homeId || '');
    if (!DEV.test(homeId)) throw new TuyaError('Unknown home.', 'bad_request', 400);
    access.requireHome(req.user, homeId);
    const CH = /^[A-Za-z0-9_-]{1,64}:switch_(usb)?\d+$/;
    const ids = Array.isArray(body.hiddenChannels.ids) ? body.hiddenChannels.ids.filter((x) => typeof x === 'string' && CH.test(x)) : null;
    if (!ids || ids.length > 500) throw new TuyaError('Bad list of hidden switches.', 'bad_request', 400);
    if (ids.length) settings.hiddenChannels[homeId] = Array.from(new Set(ids)); else delete settings.hiddenChannels[homeId];
  }
  if (body.ewelinkHomes && typeof body.ewelinkHomes === 'object') {
    const homeId = requireId(body.ewelinkHomes.homeId, 'home');
    const ids = body.ewelinkHomes.ids;
    if (!Array.isArray(ids) || ids.length > 500 || ids.some((id) => typeof id !== 'string' || !/^ew-[A-Za-z0-9_-]{1,64}$/.test(id))) {
      throw new TuyaError('ewelinkHomes must be a list of up to 500 eWeLink device ids.', 'bad_request', 400);
    }
    await access.requireHome(req.user, homeId);
    if (ids.length === 0) delete settings.ewelinkHomes[homeId]; else settings.ewelinkHomes[homeId] = ids;
  }
  if (body.tapoHomes && typeof body.tapoHomes === 'object') {
    const homeId = requireId(body.tapoHomes.homeId, 'home');
    const ids = body.tapoHomes.ids;
    if (!Array.isArray(ids) || ids.length > 500 || ids.some((id) => typeof id !== 'string' || !/^tp-[A-Za-z0-9_-]{1,64}$/.test(id))) {
      throw new TuyaError('tapoHomes must be a list of up to 500 Tapo device ids.', 'bad_request', 400);
    }
    await access.requireHome(req.user, homeId);
    if (ids.length === 0) delete settings.tapoHomes[homeId]; else settings.tapoHomes[homeId] = ids;
  }
  // Generic Other Services home assignment (2.96.00): settings.<service>Homes.
  for (const svc of services.SERVICES) {
    const key = services.homesKey(svc);
    if (!body[key] || typeof body[key] !== 'object') continue;
    const homeId = requireId(body[key].homeId, 'home');
    const ids = body[key].ids;
    const re = new RegExp('^' + svc.prefix + '[A-Za-z0-9_-]{1,64}$');
    if (!Array.isArray(ids) || ids.length > 500 || ids.some((id) => typeof id !== 'string' || !re.test(id))) {
      throw new TuyaError(key + ' must be a list of up to 500 ' + svc.name + ' device ids.', 'bad_request', 400);
    }
    await access.requireHome(req.user, homeId);
    if (ids.length === 0) delete settings[key][homeId]; else settings[key][homeId] = ids;
  }
  if (body.floors && typeof body.floors === 'object') {
    // Floors of one home: [{ id, name }] and which floor each room is on.
    const homeId = String(body.floors.homeId || '');
    if (!DEV.test(homeId)) throw new TuyaError('Unknown home.', 'bad_request', 400);
    access.requireHome(req.user, homeId);
    const FID = /^[a-z0-9]{1,16}$/;
    const list = (Array.isArray(body.floors.list) ? body.floors.list : []).slice(0, 12)
      .filter((f) => f && FID.test(String(f.id)) && typeof f.name === 'string' && f.name.trim())
      .map((f) => ({ id: String(f.id), name: f.name.trim().slice(0, 30) }));
    const room = {};
    const raw = body.floors.room && typeof body.floors.room === 'object' ? body.floors.room : {};
    Object.entries(raw).slice(0, 300).forEach(([r, id]) => {
      if (typeof r === 'string' && r.length <= 80 && list.some((f) => f.id === id)) room[r] = id;
    });
    if (list.length) settings.floors[homeId] = { list, room }; else delete settings.floors[homeId];
  }
  if (body.channelIcons && typeof body.channelIcons === 'object') {
    const CHKEY = /^[A-Za-z0-9_-]{1,64}:switch_(usb)?\d+$/;
    const chEntries = Object.entries(body.channelIcons);
    if (chEntries.length > 100) throw new TuyaError('Too many changes at once.', 'bad_request', 400);
    for (const [id, key] of chEntries) {
      if (!CHKEY.test(id)) continue;
      if (key === null) delete settings.channelIcons[id];
      else if (typeof key === 'string' && ICON.test(key)) settings.channelIcons[id] = key;
    }
  }
  const changes = body.icons && typeof body.icons === 'object' ? body.icons : {};
  const entries = Object.entries(changes);
  if (entries.length > 100) throw new TuyaError('Too many changes at once.', 'bad_request', 400);
  for (const [id, key] of entries) {
    if (!DEV.test(id)) continue;
    if (key === null) delete settings.icons[id];
    else if (typeof key === 'string' && ICON.test(key)) settings.icons[id] = key;
  }
  await store.setJSON('settings', settings);
  return settings;
});
