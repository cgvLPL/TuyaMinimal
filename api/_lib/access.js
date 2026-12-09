// Home restrictions: an admin can limit a member to certain homes. These checks run on the server,
// so a restricted member can't see or control other homes' devices even by calling the API directly.
const { call, config, TuyaError } = require('./tuya');
const { cached, SLOW } = require('./cache');

const IR_HUBS = ['wnykq', 'hwktwkq'];

// Guests (invited from another household) stay restricted to their granted
// home(s) even when the host made them an admin of that home.
function restricted(user) { return !!user && Array.isArray(user.homes) && (user.role !== 'admin' || user.guest); }
function homeAllowed(user, homeId) { return !restricted(user) || user.homes.includes(String(homeId)); }
function requireHome(user, homeId) {
  if (!homeAllowed(user, homeId)) throw new TuyaError('You don\'t have access to this home.', 'forbidden', 403);
}

async function homeDeviceIds(homeId) {
  const ids = new Set();
  try {
    const list = await cached('homedevs:' + homeId, SLOW, () => call('GET', `/v1.0/homes/${homeId}/devices`));
    if (Array.isArray(list)) { list.forEach((d) => ids.add(d.id || d.dev_id)); return ids; }
  } catch (e) { /* fall back to rooms */ }
  try {
    const r = await cached('rooms:' + homeId, SLOW, () => call('GET', `/v1.0/homes/${homeId}/rooms`));
    const rooms = Array.isArray(r) ? r : (r && r.rooms) || [];
    for (const room of rooms) {
      const devs = await cached('roomdevs:' + homeId + ':' + room.room_id, SLOW,
        () => call('GET', `/v1.0/homes/${homeId}/rooms/${room.room_id}/devices`));
      (devs || []).forEach((d) => ids.add(d.id || d.dev_id));
    }
  } catch (e) { /* nothing more we can do: unknown devices stay hidden */ }
  return ids;
}

// null = no restriction. Otherwise the set of device IDs this user may see and control,
// including IR remotes set up on blasters inside their homes.
async function allowedDeviceIds(user) {
  if (!restricted(user)) return null;
  const ids = new Set();
  for (const homeId of user.homes) (await homeDeviceIds(homeId)).forEach((id) => ids.add(id));
  try {
    const { uid } = config();
    const all = await cached('userdevs', 15000, () => call('GET', `/v1.0/users/${uid}/devices`));
    const hubs = (all || []).filter((d) => ids.has(d.id) && IR_HUBS.includes(d.category));
    for (const hub of hubs) {
      try {
        const remotes = await cached('remotes:' + hub.id, SLOW, () => call('GET', `/v2.0/infrareds/${hub.id}/remotes`));
        (remotes || []).forEach((r) => ids.add(String(r.remote_id)));
      } catch (e) { /* no IR service */ }
    }
  } catch (e) { /* keep what we have */ }
  return ids;
}

async function requireDevice(user, deviceId) {
  const ids = await allowedDeviceIds(user);
  if (ids && !ids.has(deviceId)) throw new TuyaError('You don\'t have access to this device.', 'forbidden', 403);
}

// A restricted user (e.g. an admin guest) editing a scene/automation in one
// granted home must not be able to aim it at devices in another home of the
// host household. App automations execute device commands directly, so the
// home check on the route alone is not enough — every device the rule
// watches or controls has to belong to that one home (Tuya devices and IR
// remotes on its blasters, plus eWeLink devices assigned to it).
async function requireDevicesInHome(user, homeId, deviceIds) {
  if (!restricted(user)) return;
  const wanted = Array.from(new Set((deviceIds || []).map(String).filter(Boolean)));
  if (!wanted.length) return;
  const allowed = await allowedDeviceIds({ role: 'admin', guest: true, homes: [String(homeId)] });
  try {
    const settings = await require('./store').getJSON('settings', {});
    for (const id of ((settings.ewelinkHomes || {})[homeId] || [])) allowed.add(String(id));
    for (const id of ((settings.tapoHomes || {})[homeId] || [])) allowed.add(String(id));
  } catch (e) { /* no settings: no eWeLink device is assigned here */ }
  for (const id of wanted) {
    if (!allowed.has(id)) {
      throw new TuyaError('That device isn\'t in this home, so it can\'t be used here.', 'forbidden', 403);
    }
  }
}

module.exports = { restricted, homeAllowed, requireHome, allowedDeviceIds, requireDevice, requireDevicesInHome };
