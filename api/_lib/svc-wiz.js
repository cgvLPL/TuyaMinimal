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
// Working route (2.96.02): WiZ's own SmartThings integration. In the WiZ
// app, Settings -> Integrations -> SmartThings shows a one-time code
// (valid ~5 minutes) that links the WiZ home into a SmartThings account;
// the lights then appear in SmartThings as ordinary switch / switchLevel /
// colorControl / colorTemperature devices and are controlled here through
// the SmartThings service (svc-smartthings.js). Note: since 2026-11-04
// SmartThings API access needs a paid plan (Developer US$4.99/month in
// limited countries only; Business usage-based) and PATs last 24 hours,
// so the lasting link may not be available in every country.
// Caveat: one WiZ home per SmartThings account.
//
// So this module still implements the shared service interface honestly:
// no direct login is faked, link/list/command refuse with 501, and the
// page guides the user through the SmartThings route instead. If WiZ ever
// ships an email/password or OAuth flow for consumer homes, this is the
// file to fill in; the status mapping would be light 'dj' (switch_led /
// work_mode / bright_value_v2 / temp_value_v2 / colour_data_v2) and plug
// 'cz' (switch_1, cur_power), matching the local getPilot fields
// state/dimming/temp/r/g/b.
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
  'WiZ has no email/password login to link directly (Google, Apple or ' +
  'Facebook only) — link WiZ into SmartThings instead, then link ' +
  'SmartThings here. See the WiZ page for the steps.';
const NOTE =
  'WiZ lights come in through SmartThings — WiZ has no email/password ' +
  'login of its own (Google, Apple or Facebook only), so there is nothing ' +
  'to type here. Instead: 1) In the WiZ app open Settings → Integrations ' +
  '→ SmartThings; it shows a one-time code (valid about 5 minutes). ' +
  '2) In the SmartThings app, add the WiZ integration and enter that code ' +
  '— your WiZ lights appear in SmartThings. One WiZ home per SmartThings ' +
  'account. 3) Come back here and link SmartThings. Note: SmartThings ' +
  'API access now needs a paid SmartThings plan (Developer plan only in ' +
  'some countries) — a personal access token works as a 24-hour test, ' +
  'but may stop once enforcement starts on 15 Dec 2026. Your WiZ ' +
  'lights then show as SmartThings devices — assign them to a home and ' +
  'they work in scenes and automations like everything else.';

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
    if (!known) throw new TuyaError('That command is not supported for WiZ devices.', 'unsupported_command', 400);
    throw notLinkable();
  }
};
