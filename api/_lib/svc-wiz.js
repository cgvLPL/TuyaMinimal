// WiZ (Signify) service client (2.96.00) — NOT linkable by email/password.
//
// Research verdict (Dec 2026): consumer WiZ accounts have no email/password
// login at all. The WiZ app creates an anonymous cloud account tied to the
// phone install, optionally linked to Google, Apple or Facebook sign-in;
// WiZ's own help centre states sign-in is third-party only. There is
// therefore no credential pair this form could collect that the WiZ cloud
// (api.wiz.world / mqtt.wiz.world / ws.wiz.world) would accept from a
// server. The only documented cloud API is WiZ Pro (OAuth2 + GraphQL at
// api.pro.wizconnected.com), which needs a clientId issued by WiZ and
// covers Pro organisations, not consumer homes. Everything else in the
// ecosystem (pywizlight, Home Assistant's wiz integration, wiz CLIs) is
// local UDP JSON on port 38899, unreachable from serverless.
//
// So this module implements the shared service interface honestly: it
// never fakes a login or a device list, and every operation fails with a
// clear, user-facing explanation. If WiZ ever ships an email/password or
// OAuth flow for consumer homes, this is the file to fill in; the status
// mapping would be light 'dj' (switch_led / work_mode / bright_value_v2 /
// temp_value_v2 / colour_data_v2) and plug 'cz' (switch_1, cur_power),
// matching the local getPilot fields state/dimming/temp/r/g/b.
//
// Sources:
// - WiZ V2 help centre, "3rd party sign-in" (anonymous account; Google /
//   Apple / Facebook linking only):
//   https://faq.wizconnected.com/hc/en/7-wiz-v2/faq/515-3rd-party-sign-in/
// - WiZ network requirements (cloud hosts api/mqtt/ws.wiz.world, local UDP
//   38899/38900): https://assets.wizconnected.com/manuals/WiZ-Network-Configuration-v2-01162024.pdf
// - WiZ Pro API (OAuth2 clientId + GraphQL, Pro only):
//   https://docs.pro.wizconnected.com/
// - pywizlight (local UDP only, no cloud login): https://pypi.org/project/pywizlight/
const { TuyaError } = require('./tuya');

const NOT_LINKABLE =
  'WiZ accounts sign in with Google, Apple or Facebook — there is no WiZ ' +
  'email/password login, so WiZ lights cannot be linked here yet.';

function notLinkable() {
  return new TuyaError(NOT_LINKABLE, 'not_supported', 501);
}

module.exports = {
  id: 'wiz',
  name: 'WiZ',
  prefix: 'wz-',
  // No fields: there is no credential this form could collect (see header).
  fields: [],
  env: {},
  note: NOT_LINKABLE,
  labelOf: () => 'Not linkable yet',

  async listDevices() {
    throw notLinkable();
  },

  async command(creds, rawId, commands) {
    const known = (commands || []).some((c) => c && (
      /^switch(_led|_\d+)?$/.test(c.code) ||
      /^(bright_value|temp_value|colour_data)(_v2)?$/.test(c.code) ||
      c.code === 'percent_control'
    ));
    if (!known) throw new TuyaError('That command is not supported for WiZ devices.', 'unsupported_command', 400);
    throw notLinkable();
  }
};
