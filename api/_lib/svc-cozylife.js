// CozyLife service client — NOT directly linkable from the cloud.
//
// Research verdict (verified Dec 2026, prior research 2026-11-26): CozyLife
// has no public cloud/developer API and no reverse-engineered consumer
// cloud login usable from serverless. github.com/cozylife's public_apis and
// hass_cozylife_cloud repos are empty placeholders; the real integrations
// (cozylife/hass_cozylife_local_pull, soulripper13/cozylife_local) are
// 100% local LAN: UDP/6095 discovery + TCP/5555 DPID JSON, unreachable from
// Vercel. CozyLife's Matter series is likewise local-only (needs a Matter
// controller). There is therefore no credential pair this form could
// collect that a CozyLife cloud would accept from a server, and collecting
// the CozyLife account password anyway would be faking it.
//
// Working route: CozyLife's official cloud-to-cloud SmartThings
// integration (maintained by CozyLife; no hub needed). Devices set up in
// the CozyLife app are linked into SmartThings by signing in to the
// CozyLife account from the SmartThings app (Devices -> Add (+) ->
// Add device -> search "CozyLife" -> sign in / approve), then controlled
// here through the SmartThings service (svc-smartthings.js). Note: since
// 2026-11-04 SmartThings API access needs a paid plan (Developer
// US$4.99/month in limited countries only; Business usage-based) and PATs
// last 24 hours, so the lasting link may not be available everywhere. Caveat: sensor values via this integration can refresh
// slowly (CozyLife-side polling; SmartThings community reports), while
// switches/lights/plugs respond normally.
//
// So this module implements the shared service interface honestly: no
// direct login is faked, link/list/command refuse with 501, and the page
// guides the user through the SmartThings route instead. A direct route
// would need either a CozyLife cloud API or a helper running on the home
// network speaking TCP/5555 to the devices.
//
// Sources:
// - Local-only HA integrations (UDP/6095 + TCP/5555, "zero reliance on the
//   CozyLife cloud"): https://github.com/soulripper13/cozylife_local and
//   https://github.com/cozylife/hass_cozylife_local_pull/issues/38
// - Official cloud-to-cloud SmartThings integration + slow sensor polling
//   caveat: https://community.smartthings.com/t/slow-infrequent-updates-for-cozylife-sensors-cloud-to-cloud-integration/303125/1
// - Users running CozyLife switches via SmartThings then onward:
//   https://community.home-assistant.io/t/need-help-installing-cozylife-assistant-integration/647932
const { TuyaError } = require('./tuya');

const NOT_LINKABLE =
  'CozyLife has no cloud API to link directly (its devices only talk on ' +
  'your home Wi-Fi) — link CozyLife into SmartThings instead, then link ' +
  'SmartThings here. See the CozyLife page for the steps.';
const NOTE =
  'CozyLife devices come in through SmartThings — CozyLife has no cloud ' +
  'API this app could sign in to (its devices only talk on your home ' +
  'Wi-Fi), so there is nothing to type here. Instead: 1) Set your devices ' +
  'up in the CozyLife app first. 2) In the SmartThings app open Devices ' +
  '→ Add (+) → Add device, search “CozyLife”, and sign in to your ' +
  'CozyLife account to approve the link — your CozyLife devices appear ' +
  'in SmartThings (no hub needed). 3) Come back here and link ' +
  'SmartThings. Note: SmartThings API access now needs a paid ' +
  'SmartThings plan (Developer plan only in some countries) — a ' +
  'personal access token works as a 24-hour test, but may stop once ' +
  'enforcement starts on 15 Dec 2026. Your CozyLife devices then show as ' +
  'SmartThings devices — assign them to a home and they work in scenes ' +
  'and automations like everything else. Note: CozyLife sensor readings ' +
  'can update slowly through SmartThings; switches, plugs and lights ' +
  'respond normally.';

function notLinkable() {
  return new TuyaError(NOT_LINKABLE, 'not_supported', 501);
}

module.exports = {
  id: 'cozylife',
  name: 'CozyLife',
  prefix: 'cl-',
  // No fields: there is no credential this form could collect (see header).
  fields: [],
  env: {},
  note: NOTE,
  staticLabel: 'Via SmartThings',
  labelOf: () => 'Via SmartThings',

  async listDevices() {
    throw notLinkable();
  },

  async command(creds, rawId, commands) {
    const known = (commands || []).some((c) => c && (
      /^switch(_led|_\d+)?$/.test(c.code) ||
      /^(bright_value|temp_value|colour_data)(_v2)?$/.test(c.code) ||
      c.code === 'percent_control'
    ));
    if (!known) throw new TuyaError('That command is not supported for CozyLife devices.', 'unsupported_command', 400);
    throw notLinkable();
  }
};
