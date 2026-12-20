# Changelog

Newest first. The same list is in the app under **Me → About → Version**.

## 2.96.17

- Tuya-native outlet names paint at boot (Donut Lamp showing as "Switch 2" on startup). 2.96.08 seeded app-layer names (eWeLink/Tapo/Other Services) from settings, but names renamed on a Tuya multi-gang switch live only in Tuya's multiple-name API and reached the client solely via the deferred, queued spec prefetch. Now the server mirrors them into `settings.tuyaNames` — on rename, and write-through whenever a spec fetch learns them (catching Smart Life renames too) — so state payloads and the boot snapshot carry them; guests receive only names for devices in their payload. The client also persists every learned switch name on-device and seeds it before first paint, and settings names merge over (never wipe) known names. Empty spec name lists never clear a known mirror (transient Tuya errors).

## 2.96.16

- Running fans spin: the fan glyph's blades are wrapped in a `.fan-blades` group and rotate (CSS `fan-spin` keyframes, `transform-box: view-box`, origin at the hub) whenever the fan is on and online. Duration comes from the reported speed — `fan_speed_percent` maps 1–100% to 2.5s–0.4s per revolution, `fan_speed_enum`/gear `fan_speed` map onto the same scale, no speed reported = 1.2s. Applied via `deviceIcon` (Home/room tiles, device page header, wall-tablet control tiles, quick-control sheet, device lists) plus the direct-glyph spots: quick-control pill/knob, wall-tablet modular tiles, the rocker knob, and per-switch channel icons chosen as a fan. Scene/automation summary chips keep static icons (they show the action's target state, not live state). `prefers-reduced-motion` disables the spin. Demo gains a Ceiling fan (Living room, on at 60%).

## 2.96.15

- Migration endpoint auth: `migrate-db` now checks the `x-migrate-secret` header against `AUTO_RUN_SECRET` (already set for the automation runner) instead of a separate `MIGRATE_SECRET`, whose value wasn't retrievable. Same constant-time compare; unset = 404, wrong/missing = 401. Temporary — endpoint and this reuse are removed in the post-migration cleanup.

## 2.96.14

- Temporary Neon → Turso migration machinery. Turso now activates only when `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` are set **and** `TURSO_ACTIVE=1`, so credentials can be staged in the environment while the app keeps running on Neon; rollback is flag off + redeploy. New secret-guarded endpoint `POST /api/router?r=migrate-db` (`x-migrate-secret` = `MIGRATE_SECRET`; 404 when unset) with `status` / `copy` / `merge` ops: copy upserts every KV row (expiry verbatim) and insert-or-ignores activity into Turso and returns counts plus a hash manifest; merge three-way-merges a newer Neon source into live Turso against that manifest (source-only changes copied, both-changed keys reported as conflicts and never overwritten, deletions reported only, activity unioned by id). Responses carry counts/keys/hashes only, never values. Raw whole-table access lives in `store._raw`. Endpoint, flag and raw access are to be removed in the cleanup release after the migration.

## 2.96.13

- Turso (libSQL/SQLite) database backend groundwork, env-gated and inactive by default. `api/_lib/store.js` gains a `tursoBackend` sibling to the Neon backend (same tables/semantics; `?` placeholders bound in textual order, `tenant_id` folded into CREATE TABLE, integer columns coerced to Number). It is selected only when `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` are set (local `file:`/`:memory:` URLs need no token); with no `TURSO_*` env vars the Neon path is byte-for-byte the 2.96.12 behaviour. `@libsql/client` added to dependencies alongside `@neondatabase/serverless` (removed only after the migration proves out). New `tests/turso.test.js` runs the backend against local libSQL. No data moves in this release; the merge + flip happens separately.

## 2.96.12

- Redis automation state also accepts Vercel's `KV_REST_API_URL` / `KV_REST_API_TOKEN` env names.

## 2.96.11

- Database usage fix. Neon Free meters compute awake time (100 CU-hours/month); the every-minute automation runner plus wall-tablet/phone polling read Neon constantly, so the compute never suspended and the quota blew on 2026-12-19 (110.13/100 CU-hours, HTTP 402, everything DB-backed down). Now: settings (10 min, opt-in for poll/runner reads — edit routes still read fresh), Other Services credentials, eWeLink token/creds, Tapo session/creds and tenant records/index (5 min) are cached in the warm server instance with write-through invalidation and clone-in/out; session/user memo 15 s → 5 min; `services.listDevices` checks credentials inside its 30 s device cache instead of before it (was a DB read per status poll); auto-run batches its opening reads, skips rewriting unchanged `auto:prev`/`auto:pending`, and persists `auto:meta` at most every 5 minutes when only `lastRun` moved (fired-map changes always persist at once). Optional Upstash Redis (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`, REST via fetch, no new dependency): `auto:meta/prev/pending/wx` live in Redis under `home:` keys (Neon copy migrated on first read, Neon fallback on Redis errors), and cached-record writes bump a Redis version stamp so other instances re-read once instead of waiting out the TTL. Without Redis, cross-instance staleness is bounded by the TTLs above. Party Mode beats are flagged by the client and no longer write an Activity row each (~10k rows per 30-minute session before); the restore command still logs. Database quota/JSON driver errors surface as "Database unavailable right now — try again later." (server mapping + client guard); the real error stays in server logs.

## 2.96.10

- SmartThings garage doors (and doorControl / windowShade without a level) now get working controls. They classified as covers but status only carried `percent_state` 0/100, so the device page was status-only and long-press quick control never opened. Binary covers now expose `control` + `percent_control` (open=100, closed=0; opening/closing report the target plus `cover_state`, partially open/unknown expose buttons with no faked percent) marked `cover_binary`: the client hides Stop (garageDoorControl/doorControl have no stop/pause command — the backend refuses it honestly instead of sending an invalid command, and scene-editor chips drop Stop too), drags snap to Open/Closed at halfway, the page hero shows the state instead of a percent, and `percent_control` commands translate to open/close. Shades with `windowShadeLevel` keep real position and Stop→pause. Same fix for uncalibrated Shelly covers (state-only). Scenes/automations/condition watching ride the same codes, so garage doors are scene-eligible and watchable now. SwitchBot garage (plug toggle) unchanged; Meross garage openers remain unsupported, honestly. Demo gains a SmartThings-style Garage door.

- Seven new device icons added to the icon picker (Me → Device icons + per-device/per-switch choice), from Ray's photo, drawn Apple Home-style: single-colour filled glyphs with details cut out (the circle carries the kind colour — white on colour when on, coloured on grey when off), recognisable by silhouette alone: Black desk lamp (articulated arm + bell shade), White column lamp (tall rounded column on a ring base), Orange donut lamp (torus), Blue table lamp (mushroom dome), White air conditioner (wall unit + vents), Paper lantern lamp (ribbed cylinder on wire stand), Orange star lamp (smiling star, face cut out). No product colours or photo realism; the existing product photos of the same seven devices stay in the Photos group. Keys are ≤16 lowercase letters, so icon sync validation accepts them.

## 2.96.09

- One UIX at every regular size: laptop and regular tablet now use the mobile design as the reference — same floating bottom tab pill (centred, capped width), headers, type sizes, tile proportions, room/readings sideways rows, scroll edges and full-screen device control. The separate >=900px layout (left rail, permanent device/automations side panel, larger titles, hidden avatar, full-width Me/Services lists) is retired: `wide` never matches, and a >=700px CSS block scales the mobile layout by columns instead (3 tile columns at tablet width, 4 from 1024px; content max 780/1024/1120px; reading pages like Me and Other Services stay a centred 720px column). The 820px tablet no longer stretches phone tiles to ~294px. Hover lift added for fine pointers. Wall-tablet HomeView (kiosk) untouched; phone layout unchanged.

## 2.96.08

- eWeLink switch names no longer revert on boot ("Luma" showing as "Switch 2"). Root cause: saved app-layer names (settings.ewelinkNames etc.) were only read by the client from the per-device spec response, and since 2.96.03 spec prefetch is deferred to idle and queued 4-at-a-time behind every Tuya light/multi device (eWeLink devices are appended last in state) — while boot paints instantly from the last-known snapshot with empty specs. If that one spec request failed, the failed stub was never retried, so the generic name stuck all session. The names already rode along in every state payload's settings (and the snapshot); the client just ignored them. Now state/snapshot settings seed S.appNames before first paint, channelName prefers the saved name over any stale spec, spec loads merge saved names on top, renames update both, and guests receive names filtered to their granted homes' devices (state + settings routes). Same shared path fixes Tapo and all Other Services switch renames; works offline because no vendor call is involved.

## 2.96.07

- Right-swipe-back prevented everywhere, at Ray's request. What it was: (a) the app's own left-edge (24px) swipe-back gesture, added for the installed PWA on phones (device/scene-edit/auto-edit/icons/changelog/activity/backgrounds/history views), and (b) in a Safari tab, iOS's own system edge-swipe history-back, which the app deliberately left alone. Now the app gesture is removed entirely (phone and tablet), and a left-edge guard swallows rightward drags starting within 24px of the left edge (preventDefault on touchmove) plus `overscroll-behavior-x: none`, so the browser gesture gets as little purchase as a web page can deny it. Untouched: back buttons, tab bar, hash routing/deep links, wall-tablet face swiping (kiosk exempt), tile dim drag (the old 24px dim reservation is gone too), sliders/inputs/dialogs, horizontal scrollers, pull-to-refresh, vertical scrolling. Honest limit: in a Safari tab iOS can still claim the system edge gesture before the page sees it — no web page can fully block that; the installed app has no system back-swipe, so there it is simply gone.

## 2.96.06

- Party mode for lights, both ways Ray asked for: a Party section on every light's device page (toggle, 30–180 BPM tempo slider, colour-cycle toggle on colour lights) and a Party tile in Scenes (tap to start/stop, pencil picks the lights, tempo and colour cycle; setup saved per home in settings, admins edit, anyone who can control the lights can tap it). One shared client engine: the server is serverless and can't hold a beat, so the phone sends one on/off command per beat (toggle per beat; halfway on/off would double cloud commands and smear). Multiple lights party at once, each at its own tempo from the device page; the scene starts its lights together and device toggles reflect it. Safety: a beat is skipped while the previous command is in flight (never queued), three failed commands in a row stop it with a toast, it auto-stops after 30 minutes, and hiding the app / signing out / locking / switching home stops it — every stop restores the light's previous on/off (and colour/mode if cycling changed them). Foreground-only is stated on both screens; fast tempos may smear through cloud latency. Works for Tuya lights and Other Services lights (Tapo, SmartThings, Govee, Hue…) through the normal command path.

## 2.96.05

- SmartThings guidance corrected (verified 2026-12-10 in a real account + SmartThings blog/community): since 4 Nov 2026 SmartThings API access requires a paid plan — Developer Plan US$4.99/month, only US, Korea, Belgium, France, Germany, Italy, Netherlands, Spain, Sweden, UK (console shows "Country Not Supported" elsewhere); Business Plan usage-based, no country limit (partners@smartthings.com). Creating an API Access/OAuth app (console or CLI `smartthings smartapps:create`) requires the plan, and from 15 Dec 2026 API calls without one are refused (402); PATs expire after 24 hours (legacy PATs 15 Dec 2026). The SmartThings link page no longer promises a free OAuth app ("Automation → OAuth2" removed): it states the plan requirement, keeps the authorize-URL steps for households with a plan/existing app, and frames the PAT as a 24-hour test. WiZ/CozyLife pages and README carry the same caveat; token-rejection error mentions plan enforcement. No behaviour change.

## 2.96.04

- Other Services never need relinking on login. Audit + fixes: tenant credentials already lived on the household record (survive logout/session expiry/password change/new device), but (1) the owner household's Tapo form link saved only the TP-Link session — it died with the refresh token; now the login is saved AES-256-GCM-encrypted (`tapo:creds`) like a tenant's, env is fallback, unlink wipes it. Same for owner eWeLink: link form now available without env/OAuth app, login saved encrypted (`ewelink:creds`), expired tokens re-sign-in automatically. (2) Owner generic services: saved record now wins over env and token rotation (Hue/tado/SmartThings) persists even when env is set (env refresh tokens rotate and go stale); a failed call retries once if stored credentials changed underneath it (cross-instance single-use refresh race); rotation saves are best-effort, link-form saves fail loudly if they cannot be stored. (3) Tenant record mutations (link/unlink/setup/password) re-read the freshest record before saving, so a parallel request cannot clobber another service's link. (4) Client: sign-out and fresh sign-in/sign-up clear cached service status (stale "Not linked" from a previous account could stick for the whole page session); a failed status/device load now shows "Unavailable" / "still linked, devices couldn't be loaded" instead of "Not linked", and a failed service-list load is retried instead of cached as empty. Tests 323/323 (+40: logout/login/second-session/password-change/setup-re-save persistence, owner Tapo/eWeLink session-expiry re-login, env-vs-saved, rotation race).
- CozyLife via SmartThings: CozyLife has no cloud API or server-usable cloud login (devices talk only on the home LAN — UDP/6095 discovery, TCP/5555 DPID JSON; CozyLife's public API repos are empty), so direct linking is impossible from this app and no CozyLife password is collected. New CozyLife page under Me → Other Services (row reads "Via SmartThings") guides the official cloud-to-cloud route: set devices up in the CozyLife app, link them in SmartThings (Devices → Add (+) → Add device → search CozyLife → sign in to the CozyLife account; no hub needed), then link SmartThings here (OAuth recommended) — devices arrive as SmartThings devices and work in homes/scenes/automations. Caveat noted on the page: CozyLife sensor readings can refresh slowly through SmartThings. Direct link refuses 501 honestly, like WiZ.

## 2.96.03

- Faster first load. Assets: `index.html` and the service worker now reference `/app.js?v=2.96.03` / `/app.css?v=2.96.03`, and `vercel.json` serves versioned app assets and `/fonts/*` as `immutable` for a year (guarded by the `?v=` query, so the plain URLs still revalidate for old shells), icons/devices/backgrounds 30 days + stale-while-revalidate (was 1 day), and `/`, `index.html`, `version.json`, the manifest and `sw.js` explicitly `no-cache` so the self-update flow (version.json poll → drop worker/caches → reload) is unchanged. A tiny inline background style paints before `app.css` arrives. Service worker shell (`home-shell-v205`) precaches only first-paint files — device/background artwork (~130 KB) now caches on first use via the existing stale-while-revalidate handler instead of competing with first load on every update. Client boot: the first version check waits 8 s instead of competing with the first state request (then every 5 min as before); light/multi-outlet spec prefetch waits for idle, runs at most 4 at a time, and repaints once (debounced) instead of once per spec. Server: `state` fetches eWeLink/Tapo/Other Services devices in parallel with each other and, when the home is known, alongside the Tuya calls (was: each awaited in turn after Tuya); warnings and device order unchanged. Tuya device specifications are cached 6 h per household on a warm instance (`spec.js`), dropped on outlet rename (`rename.js`), so repeat opens don't spend a Tuya call per light.

## 2.96.02

- WiZ via SmartThings + SmartThings OAuth: direct WiZ linking remains impossible (no consumer email/password login), so the WiZ page now guides the working route — WiZ app Settings → Integrations → SmartThings (one-time code, ~5 min) links the WiZ home into SmartThings (one WiZ home per SmartThings account), lights arrive as ordinary SmartThings switch/level/colour devices, and a button jumps to the SmartThings link page; WiZ row in Other Services reads "Via SmartThings", direct link still refuses 501 honestly. SmartThings itself gains OAuth sign-in (recommended): household registers its own SmartThings OAuth app (Developer Workspace → Automation → OAuth2, or SmartThings CLI `smartthings apps:create` OAuth-In App; scopes `r:devices:* w:devices:* x:devices:*`, redirect URI e.g. `https://oauth.pstmn.io/v1/callback`), approves in the browser and pastes the one-time code (~60 s expiry, guided on the link page like Hue); code exchanged at `POST api.smartthings.com/oauth/token` (Basic client auth), access (~24 h) + single-use rotating refresh token persisted AES-256-GCM-encrypted via saveCreds, proactive refresh before expiry + one reactive refresh-and-retry on 401, parallel calls deduped so single-use refresh tokens can't invalidate each other. Personal access token kept as alternative field (24 h expiry noted). Devices/control/scenes/automations unchanged. Owner env: `SMARTTHINGS_CLIENT_ID/SECRET/AUTH_CODE/REDIRECT_URI/REFRESH_TOKEN` or `SMARTTHINGS_TOKEN` (in-app link preferred for OAuth — env refresh tokens rotate and go stale). Tests 283/283 (OAuth exchange/refresh/PAT/WiZ guidance stubbed).

## 2.96.01

- Fix: horizontal overflow / page shifting sideways (seen on the Philips Hue link page). Root cause: the Hue setup note contains a 136-char unbreakable authorize URL and `.note` had no `overflow-wrap`, so the text overflowed its box (scrollWidth 669 on a 402px phone) and iOS let the page pan. Fix in `public/app.css`: `overflow-wrap: anywhere` on notes/errors/labels/list values/changelog items, `width/max-width: 100%` + `min-width: 0` on form controls, `min-width: 0` on main/list/form/field containers and list-row children, plus a global `html, body { overflow-x: clip }` guard (clip creates no scroll container, so sticky/fixed tab bar, locked Devices page and kiosk swipes are unaffected; wrap/shrink fixes cover browsers without clip). Verified in the demo rig at 402px and 375px across Me, Other Services, eWeLink, Tapo and all 13 generic service link pages (real Hue/tado notes injected): scrollWidth equals innerWidth everywhere.

## 2.96.00

- Other Services, all of them: Govee, SwitchBot, LIFX, Shelly, SmartThings, Philips Hue, Meross, Yeelight / Xiaomi, Aqara, Sensibo, tado and Roborock join eWeLink and Tapo (WiZ is listed too but cannot link: consumer WiZ accounts have no email/password login — anonymous/Google/Apple/Facebook only, local UDP otherwise — so its page explains instead of faking a form; Roborock is read-only state/battery because start/pause/dock run over its MQTT cloud, not HTTPS) under Me → Other Services, each linkable per household (credentials tested live before saving, stored AES-256-GCM-encrypted, unlink wipes; owner household can use env vars instead — see .env.example). Generic framework (`api/_lib/services.js` + `api/_routes/service.js` + one `svc-<id>.js` client per service): devices assigned per home (`settings.<service>Homes`) merge into state as tiles with Tuya-style status, work in scenes/automations via the ewIssue overlay, condition watching in the automation runner, guest-admin cross-home restrictions apply, guests can't manage links. Device lists cached 30 s per household. Official APIs where they exist (Govee/SwitchBot/LIFX/Shelly/SmartThings/Sensibo); unofficial cloud sign-in for WiZ/Meross/Yeelight/Aqara/Roborock; Hue/tado via user-supplied OAuth credentials with refresh-token rotation saved back encrypted. Per-service limits are noted on each link page.

## 2.95.01

- Me page tidy-up: eWeLink and Tapo move under one **Other Services** row (subtitle shows which are linked, or "None linked"). Other Services lists both with linked email/status; each opens its existing page, back returns to Other Services, then Me.

## 2.95.00

- Tapo (TP-Link) integration, per-household like eWeLink: Me → Tapo link form (email/password, login + device list tested live before saving, password AES-256-GCM-encrypted on the tenant record, unlink wipes login + session; owner household via TAPO_EMAIL/TAPO_PASSWORD env or a saved session). Unofficial TP-Link V2 account cloud (protocol verified against piekstra/tplink-cloud-api 5.2.2): regional discovery, HMAC-SHA1-signed requests, plaintext device passthrough, private-CA TLS via bundled TP-Link CA chain + node:https. Devices assigned per home (settings.tapoHomes) merge into state as plug (`cz`) / bulb (`dj`) tiles with Tuya-style status (switch_1/cur_power, switch_led/bright_value_v2/temp_value_v2/colour_data_v2); P110/P115 energy via get_energy_usage. Scenes/automations: Tapo actions ride the ewIssue overlay (brightness/colour-temp/colour allowed), guest-admin cross-home restrictions apply, guests can't manage the Tapo link. Cameras, hubs and power strips (child outlets) are listed as not supported yet and never show as tiles. MFA accounts get a clear error (disable 2FA to link, re-enable after). Device list + info cached 30 s per household.

## 2.94.02

- Fix: custom photo background only showed on the main (Devices) screen. In standalone mode, scrolling pages (Scenes, Me, …) paint the wallpaper on `body::before` (2.93.17) with per-preset rules; the uploaded photo (`data-bg="photo"`) had no rule there, so it fell back to black off the locked Devices page. Added `photo`/`custom` rules using `var(--kbg-img)` to the scrolling-page layer, plus the missing `html[data-bg="custom"]::before`/dim rules for the wall-tablet custom wallpaper.

## 2.94.01

- Custom background photo: Me → Appearance → Background gains "Your photo" — pick any image from the device; it is downscaled/compressed client-side (longest side ≤2048 px, JPEG, same shrink ladder as the wall-tablet wallpaper) and stored device-locally in localStorage (`bgImg`, separate from the wall tablet's `kBgImg`), never in household settings. Applied with the photo-background treatment (dark palette, 35% dimming layer, top-edge theme colour). Selecting a preset replaces it, re-upload replaces the photo, Remove photo deletes it; storage-full shows a toast.

## 2.94.00

- Multi-household public sign-up: anyone can create a household with email + password and connect their own Tuya Cloud project in a setup wizard (credentials tested live, Access Secret stored AES-256-GCM-encrypted, never shown again). Every household is isolated server-side — own Tuya credentials, settings, People, activity, caches and automation state; the original owner household keeps env credentials, APP_PASSWORD sign-in and its existing data untouched. Each household can also link its own eWeLink account in Me → eWeLink (unofficial app sign-in, tested live before saving, password stored encrypted, unlink deletes it); eWeLink devices merge into assigned homes and work in scenes/automations per household. New households default to Normal (10 s) live updates. Cross-household invitations: a household admin can invite another account by email to one home as member or admin (host chooses the power; invitee must already have an account). Accepting adds a grant to the invitee's account without touching their own household — own and shared homes sit side by side in the picker, guest role applies only inside the shared home (admin guests stay restricted to granted homes and can't manage People, the host account, or the host eWeLink link), multiple grants from different households can be held at once, and an account that hasn't finished its own Tuya setup can still use a shared home. Hosts revoke in People; guests leave in Account. Email verification/password reset (Resend) and Turnstile bot check switch on when their env vars are set. Privacy policy and terms pages added. Requires DATABASE_URL + TENANT_SECRET_KEY for sign-up; without them the app behaves exactly as 2.93.44.

## 2.93.44

- Brand minimums (2.93.43) now also apply to temperatures stored before they existed. Client: `sendIrAc` clamps every IR send; opening a scene/automation in the editor raises a stored IR `T` below the brand floor (re-saving persists it, including into Tuya's copy of Tuya scenes); `editorActions` clamps again at save. Server: `/api/ir` raises `temp` to the brand floor on the hub route (brand from the shared persisted remotes cache, new `api/_lib/acbrand.js`); app automations clamp `T` at execution in auto-run (brands resolved lazily, failures leave actions as stored). Tuya-cloud automations/scenes still run Tuya's stored values until edited and re-saved in this app — nothing can intercept those. Non-simple IR actions kept "raw" in the editor are untouched, as before.

## 2.93.43

- IR air conditioners now stop at their brand's lowest settable temperature (cooling, °C) instead of a fixed 16°: Daikin / Mitsubishi Heavy / Fujitsu (incl. General) / LG 18°, Midea / Toshiba / Carrier 17°, Panasonic / Mitsubishi Electric / Samsung / Gree / Sharp / Hitachi / TCL / Hisense / Haier / Aqua / Polytron / Changhong / AUX / York / Sanyo / Electrolux and unknown brands 16°. Applied on the AC dial (phone page and wall tablet), the +/− steppers, and the scene/automation editor. WiFi ACs keep using their device-reported range. Scenes saved earlier with a lower temperature keep it until re-saved.

## 2.93.42

- App automations now support weather conditions (entity_type 3: `temp`, `humidity`, `condition`, `windSpeed`, `pm25`, `aqi`). Readings come from Open-Meteo at the home's location (cached 10 minutes in KV `auto:wx:<homeId>`), are stored in the prev-state snapshot under the condition's city id, and fire on the edge like device conditions. Humidity compares as a band (dry/comfortable/humid) or a percentage; `condition` covers sunny/cloudy/rainy/snowy plus `polluted` (US AQI > 100); pm25/aqi accept numbers or band words (good/moderate/unhealthy/very unhealthy/hazardous). Other weather codes are still rejected, now with an error naming the code. (2.93.41 is the separate iPhone 7 short-screen build.)

## 2.93.40

- Mixed scenes: eWeLink actions placed after a wait now run after that wait (previously they fired immediately). The cumulative wait is recorded on each stored eWeLink action at save time (`delay` in the sceneEw overlay); delayed actions run through the automation runner's pending queue. Applies both to tapped scenes and scenes run by app automations. Scenes saved before this version keep the old immediate behaviour until re-saved. Waits in eWeLink-only scenes are still rejected at save.

## 2.93.39

- App automations now support sunrise/sunset conditions (entity_type 3, `sunsetrise`) and `timeCheck` preconditions. Sun times are computed from the home's location (NOAA algorithm, verified against Open-Meteo within a minute); preconditions support custom time ranges (including overnight), day loops, and allDay/daytime/night intervals. Other weather conditions (temperature, humidity…) are still rejected with a clear error.

## 2.93.38

- App automation runs now reliably appear in Activity: the "ran the automation" entry is written before actions execute (so slow or failing actions can't swallow it), failed actions get their own Activity entry, delayed-action completions are logged, and a failed Activity write is no longer silent in the server logs.

## 2.93.37

- App automations now also run infrared (IR) actions and the older `device_issue` action format, so an existing automation containing one of those (e.g. an AC set up in the Tuya app) can take an eWeLink device without the "action type isn't supported" error. The error now names the unsupported type when one remains.

## 2.93.36

- eWeLink devices can now be added to scenes and automations. A scene mixing Tuya and eWeLink devices keeps its Tuya actions on Tuya's cloud and runs the eWeLink part from this app's server when tapped here; a scene with only eWeLink devices is stored in the app. Automations that include an eWeLink device — as the trigger or as an action — are stored in the app and checked about once a minute by the new auto-run endpoint (needs the `AUTO_RUN_SECRET` environment variable and a once-a-minute cron hitting it). Scenes and automations without eWeLink devices are unchanged.

## 2.93.35

- Renaming a switch right after opening the app no longer switches back to "Switch 1" / "Switch 2": a rename saved while the device's details were still loading was being overwritten when they arrived. The saved name is now kept.

## 2.93.34

- Adding the official eWeLink app ID and secret on the server no longer changes the current account sign-in: the unofficial login keeps using the mobile-app credentials that can see third-party brands (like the Smatrul adapter), and the app ID/secret are used only by the official sign-in mode.

## 2.93.33

- Opening one switch of a split (ungrouped) device now shows just that switch on its own page — one big rocker, its own name and icon — instead of every switch of the device. The whole-device page is unchanged when the device is grouped.

## 2.93.32

- Each eWeLink switch can have its own icon (tap the icon next to its name in the switch list) and its own name, even while the device is offline.

## 2.93.31

- eWeLink switches can be renamed even while the device is offline — the names live in the app, so the device doesn't need to be reachable.

## 2.93.30

- Renaming an eWeLink device's switches works now: names are saved in the app (eWeLink has no such setting to write to), so "Switch 1" can become "Lamp" and stays that way.

## 2.93.29

- eWeLink switches now actually switch: commands go over the same live connection the eWeLink app uses, instead of the web endpoint that was refusing them.

## 2.93.28

- Luma (the dual-port USB adapter) now shows its two real switches instead of four: its firmware reports four channels, but only two outlets exist — the app now knows this model and hides the phantom pair.

## 2.93.27

- Groundwork for correct switch counts on eWeLink multi-outlet devices: the server now records each device's model ID so phantom outlets (reported by the firmware but not present on the hardware) can be hidden.

## 2.93.26

- eWeLink multi-outlet devices now show every outlet as its own switch (Switch 1, Switch 2, ...), each switchable on its own. Arrange can also split them into separate tiles, like Tuya power strips.

## 2.93.25

- eWeLink multi-outlet adapters (like dual-port USB chargers) now read and switch correctly: they report their state per outlet, which the app now understands. The tile shows and controls the first outlet.
- eWeLink errors are now recorded in the server log with their code, so a failed command can be diagnosed exactly.

## 2.93.24

- Fixed eWeLink devices failing to turn on or off: the command route crashed before sending the switch command, so every toggle returned "Unexpected server error".
- eWeLink devices can now be moved into rooms: the chosen room is kept by the app (Tuya's room API doesn't know these devices and answered "permission deny").

## 2.93.23

- eWeLink can now sign in with the account email and password set on the server (EWELINK_EMAIL + EWELINK_PASSWORD), so devices work before the developer certification lands. The official sign-in page still works once the app ID is added; remove the email/password to switch back.

## 2.93.21

- AC tile temperature enlarged: font-size clamp(52px, 15vw, 72px) instead of clamp(40px, 11vw, 56px).

## 2.93.20

- Page and pull-to-refresh offset in the Home Screen app raised from safe area + 24px to + 36px.

## 2.93.19

- Pull-to-refresh indicator moved below the iOS status-bar blur, matching the 2.93.18 page offset.

## 2.93.18

- In the Home Screen app, pages start 14px lower (safe area + 24px) so the greeting and headings sit below the iOS status-bar blur.

## 2.93.17

- On pages that scroll (Scenes, Me, ...), the wallpaper is now drawn on body::before/::after instead of html::before/::after, because iOS clips the root layer at the short viewport. The Devices page is unchanged.

## 2.93.16

- Removed the temporary viewport diagnostic. The full-height page fix from 2.93.15 stays.

## 2.93.15

- iOS Home Screen apps get a layout viewport one safe-area-top shorter than the screen, and the Devices page locked the page to that height, leaving an unpainted band. The page is now 100lvh tall in standalone mode and the Devices wallpaper is anchored to the page instead of fixed.

## 2.93.14

- Temporary on-screen viewport diagnostic (debug.js) to find why iOS leaves a band under the tab bar. To be removed.

## 2.93.13

- The wallpaper layers now overscan past the top and bottom screen edges and the page uses the large viewport height on iOS, so no band shows under the floating tab bar. If the band is still there after updating, remove the app from the Home Screen and add it again: iOS stores the window size when the app is first added.

## 2.93.12

- The Devices page and the wallpaper now use the full screen height instead of the dynamic viewport, so they no longer leave a flat band at the bottom as if a browser bar were there. (Re-applied on top of the 2.93.11 rollback — the 2.93.10 attempt was rolled back before it could be tested.)

## 2.93.11

- Rolled back to the 2.93.01 code: the tab-bar and bottom-band changes from 2.93.02 through 2.93.10 are reverted (short-screen fix, docked bar, canvas background, full-screen height, and the iPhone 7 layer removal). The iOS 15 dial fallback is back. The new house app icon stays.

## 2.93.01

- Notes under the lists (like the explanation on the eWeLink page) now span the full width of the card instead of stopping in a narrow column on the left.

## 2.93.00

- eWeLink devices can now live in your homes alongside your Tuya devices: link your eWeLink account in Me > eWeLink, and each eWeLink switch or plug can be assigned to HG22A or Cove, where it shows as a plug tile you can toggle like any other. The first version covers single on/off switches and plugs only, and eWeLink devices can't join Tuya scenes or automations, which run on Tuya's cloud.

## 2.92.02

- On a slow connection, switching a tile on no longer bounces back to off for a second: after a command, the app now keeps showing what you sent until the server actually reports it (at most 10 seconds). Before, the in-flight guard cleared as soon as the command returned and the 1.5-second guard expired before Tuya's status caught up, so the next status poll merged the still-old state over the tile. The same hold applies to a full refresh landing in that window.

## 2.92.00

- Drag to dim, right on the tile: on the wall tablet, drag up or down on a light tile to brighten or dim it, and on the phone, drag left or right on a light card (the list still scrolls up and down). The tile shows the brightness as you drag, and it only sends when you let go. Tap still toggles the light, and a long press still opens its controls. Works on bulbs and the LED strip.

## 2.91.39

- Editing a saved automation with a repeating schedule no longer fails with 'Invalid date': Tuya stores a date on repeating schedules too, in either 20261125 or 2026-11-25 form, and the app passed it through as-is while the server only accepts 8 digits. The date is now normalised to 8 digits (or left off when there isn't one), on the phone and on the server, so schedules kept from the Tuya app save too.

## 2.91.38

- Each switch of a split device can now have its own icon, independent of the main device's icon: tap the icon next to a switch name on the device page to pick one. It shows on the switch's tiles, its quick-control pills and its rockers, and syncs between your devices. The distance from home no longer uses a saved phone position older than 10 minutes, so it can't still read the distance from another home you visited earlier — a stale position just hides the distance until the next fresh read. The home picker no longer shows each home's location.

## 2.91.36

- The home picker now shows the exact location the app is using for each home — its coordinates from Tuya plus the place name — under the home's name, so a swapped location is visible at a glance instead of guessed at. (Diagnostic for the two homes showing each other's location.)

## 2.91.35

- When saving (or deleting) a scene or automation fails, the reason now scrolls into view: before, it appeared just above the Save button, which can sit below the fold on a long editor while the Save button itself stays stuck to the bottom — so a failure could look like nothing happened at all.

## 2.91.34

- A split switch can now be hidden on its own: in Arrange, each switch of a split device has its own eye, so you can hide one switch while the others stay on Home and in the Devices list. Hidden switches stay faded in Arrange so you can bring them back, and they stay hidden on the wall tablet too. Dragging a split device in Arrange moves all its switches together, and the order still saves per device. The choice syncs between your devices.

## 2.91.33

- A power strip or multi-gang switch can now be split into one tile per switch, or kept as a single tile — turn on Separate tiles on the device page. Each switch gets its own tile, with its own name and on/off state, on Home and in the Devices list, on the phone and the wall tablet; turn it off to merge them back into one tile. The choice syncs between your devices.

## 2.91.32

- Fixed moving a device to a room kicking the room's other devices out: Tuya's add-to-room call sets the room's device list to exactly the IDs sent, and the app was only sending the moved device. It now reads who's already in the room first and sends the full list — everyone already there, plus the moved device — so nobody else leaves. If the room can't be read, the move is refused instead of risking it.

## 2.91.31

- Distance from home no longer asks for location permission over and over: the prompt only appears when you switch Distance from home on in Me → Appearance. Background refreshes — the weather update every few minutes, coming back to the app — reuse the last saved position and never ask, so a one-time grant or a dismissed prompt no longer means being asked again on every launch. Your last known position is kept on this phone so the distance still shows without asking.

## 2.91.30

- Fixed the sizing on iPhone 7 (iOS 15): the thermostat and temperature dial size everything in container units (cqw), which Safari only supports from version 16, so on iOS 15 the dial number fell back to tiny text, the mode buttons lost their size and the gaps collapsed. Browsers without cqw now get viewport-based sizes that match the modern sizing at phone width. Other devices are unchanged — the fallback is skipped entirely where cqw works.

## 2.91.29

- Made the temperature number on the full-screen AC dial smaller: it was 38% of the dial width and crowded the ring, so it now sits at 28% with clear space around it. The Home-face tile dial and everything else are unchanged.

## 2.91.28

- Fixed the clock colour picker running off the screen on narrow screens: on a phone in portrait the colour circles were wider than the screen, so the first colour and the Done button were cut off. The picker now fits the screen width, the circles shrink a little and wrap if needed, so every colour and Done stay reachable. The wall tablet is unchanged.

## 2.91.27

- Wall tablet: the night clock now has a colour setting — Amber or Red. Press and hold the numerals clock, and under the background choices there's a Night row: Amber keeps the warm amber numerals on black, Red turns the whole night clock red, like Apple HomeView's Night Mode. The dim digital night clock on the other faces follows the same colour. Amber is the default.

## 2.91.26

- Fixed the Firmware section: it was calling the old firmware API that needs a separate subscription, so Tuya refused it. It now uses the current firmware API, which is part of the standard device service. If Tuya still refuses, the section says so plainly instead of showing an error on every device page.
- Fixed the Firmware section showing the same version twice: a device can report the same firmware on two modules, so identical rows are now collapsed into one; genuinely different modules are labelled with their module name.

## 2.91.25

- Smart door locks get their own section on the device page: unlock or lock remotely, see the last few unlocks with how they were opened (fingerprint, PIN, guest code) and when, and see your guest codes with their validity. Remote locking only works on all-in-one Wi-Fi locks.
- Every device page now has a Firmware section: it shows the current firmware version, and when an update is available, an Update button to install it.

## 2.91.24

- The Energy section's all-time total no longer needs the data statistics service: when Tuya refuses the statistics total, the app now reads the plug's own live cumulative counter instead, so the All time row shows up without any subscription.

## 2.91.23

- Fixed the Energy section showing a "Tuya refused" error for a plug that simply hasn't been used: when the power log answers but finds no reports, the section now shows 0 kWh for the last 7 days instead of an error, and a successful daily-statistics call is shown even when every day is 0 kWh. The all-time total still needs the data statistics service authorized in your Tuya cloud project.

## 2.91.22

- Fixed the Room row on a device page: the room name was sitting in the middle of the row because the value and the chevron were separate items in the row — they're now grouped together, so the room name sits right-aligned next to the chevron, like the Model row below it.

## 2.91.21

- You can now move a device to another room right from its own page: tap Room, pick the new room, and it's moved in Tuya too — no need to open the Tuya app. The room also shows in the Tuya app, since the move is written to Tuya's own room data.

## 2.91.20

- The bottom navigation is now a dark frosted-glass pill, like the reference: the bar is a darker tinted glass over your wallpaper, the current tab sits in a darker capsule with an amber icon, and the whole pill sits lower — closer to the bottom edge.

## 2.91.19

- The HomeView face is now truly edge to edge: the face was sitting inside the page container's padding (28px at the top, up to 48px at the sides), so it never actually reached the screen edges — the old pinned background layer was just hiding that. The container padding is gone and the face carries that padding itself, so the face fills the whole screen and its background with it, while the content keeps the same margins. This also fixes the same inset on the Weather face's sky.

## 2.91.18

- The numerals clock's background no longer pulls in from the edges while you swipe: it was painted on a layer pinned to the screen, which the browser re-anchors once the face starts moving — it's now painted on the face itself, so it slides away with the face and stays edge to edge. The night look is unchanged (amber numerals on black).

## 2.91.17

- The HomeView face now fills the whole screen: it no longer shrinks to a smaller card while you drag it, so there is no dark strip at the top and bottom mid-swipe. The face dots sit on top of the face, so the face does not need the space they used to take.
- Swiping on a touch screen is easier: the face now tells the browser to leave horizontal swipes to the app (it was treating a drag as a possible scroll and fighting it), and a swipe is only cancelled as "vertical" once your finger has clearly moved that way — a small wobble at the start no longer kills it.

## 2.91.16

- The LED strip colour diagnostic line is gone (quick control and device page), now that the colour read is fixed.
- HomeView swiping is now a direct slide: the face follows the finger with a plain sideways move instead of shrinking as you drag, and the face change is a plain slide with no scale or rounded-card animation. Scaling and animating the corner radius forced the whole face (backdrop blur, clock filters) to re-rasterise every frame, which is what made swiping feel laggy. The slide is also shorter (0.38s), and the outgoing face is flattened while it slides away so it costs less to paint.

## 2.91.15

- Fixed the LED strip's brightness pill going black: the strip reports its older colour code on the 0-1000 scale, so the saturation percentage reached 392% and the pill's lightness went negative. Saturation is now clamped to 100%, so the pill shows the strip's real colour (orange) instead of black. The hue already followed the strip correctly.

## 2.91.14

- The LED strip colour diagnostic now also shows on the strip's device page, under the colour wheel and swatches — it was only in the quick control, so it didn't appear in the view the strip's page opens. Nothing else changes.

## 2.91.13

- Temporary diagnostic for the LED strip colour: a small line under a colour light's swatches now shows both colour codes the strip reports (e.g. `v2 h240 · v1 — → uses v2`) so the wrong read can be traced. Nothing else changes.

## 2.91.12

- Colour lights that report both colour codes now use the one that's actually current: some LED strips keep the older colour value up to date and let the newer one go stale, so the app showed blue while the strip was orange. The pill, the ring and the wheel now follow the strip's real colour.

## 2.91.11

- Wall tablet mode is now called HomeView: the Me row reads 'HomeView' and the exit button says 'Leave HomeView'. Nothing else changes — same faces, same controls.

## 2.91.10

- The AC thermostat now scales with the screen: the dial's big number grows and shrinks with the dial itself, the mode buttons, labels and gaps grow with the tile, and the full-screen dial fills the screen height instead of stopping at a fixed size. The Home-face thermostat tile also gains the degree symbol it was missing (24°).

## 2.91.9

- The wall tablet AC tile now shows the degree symbol on its big temperature — 24° instead of 24 — on the Home face and on the AC's full-screen page, including while you drag the dial. The phone's AC tile already showed it.

## 2.91.8

- The 'N hidden devices' link under the Devices heading is gone — hidden devices are no longer announced on Home. You can still see and unhide them in Arrange, where hidden tiles stay faded with the eye badge.

## 2.91.7

- Temperature and humidity sensors now have a card on Home — hidden by default, so Home stays clean. Tap Arrange and the eye on a sensor's card to show it; shown sensors stay shown on your other devices too. The Climate and Humidity chips at the top are unchanged.

## 2.91.6

- Wall tablet: the night always-on display now follows the clock style — on the numerals clock, the numerals stay on at night in warm amber on black, with white hands, like the dim digital night clock. The digital clock keeps the dim digital time, which already matches it.
- Device cards no longer show live power — a plug or switch card just says On. Electric usage stays on the device's own screen, in the Energy section (live watts, volts, amps and the 7-day chart).

## 2.91.5

- The app now updates itself when a new version is deployed: it checks for a new version every 5 minutes and reloads with fresh files, so a long-running wall tablet no longer stays a version behind.
- The version shown in Me → About is fixed: 2.91.4's entry was missing from the app's own changelog, so it still showed 2.91.3.

## 2.91.4

- When the connection drops, every device now shows as offline — "No Response" on the wall tablet, like Apple Home — instead of keeping its last-known state. They come back on their own when the connection returns.

## 2.91.3

- Wall tablet: swiping between faces now follows your finger, like HomeView — the face moves with the drag and springs to the next face (or back) when you let go.
- A slow drag past halfway also changes face, and swiping past the first or last face resists instead of moving freely.

## 2.91.2

- Weather symbols are now filled silhouettes like Apple's Weather app: a solid sun and moon, a plump cloud, and the sun or moon peeking from behind the cloud when it's partly cloudy.
- Partly cloudy nights now show the moon behind the cloud instead of the sun.

## 2.91.1

- Wall tablet: the face dots at the bottom fade out after 3 seconds without a touch, and come back on the next touch.

## 2.91.0

- Floors: in Me → Floors, add your home's floors (rename, reorder or remove them) and put each room on a floor.
- Home shows a floor switch above the rooms: pick a floor to see only its rooms and devices. All floors shows everything.
- Wall tablet: floors are listed before the rooms in the top bar; pick one to show every device on that floor.
- Floors sync across your devices when sync is on; otherwise they're saved on each device.

## 2.90.0

- Wall tablet mode now scales to any screen, from an iPhone 7 to a 13-inch iPad, in 16:9, 16:10, 4:3, 18:9 and other shapes, portrait or landscape. Text, readings, chips and the top bar grow and shrink with the screen instead of staying a fixed size.
- Portrait: the room picker gets its own row under the weather and time, and Home tiles grow taller so they fill the screen.

## 2.89.0

- Wall tablet: choose its own wallpaper. Press and hold a Home page, then tap the picture button next to +. Pick Same as app, Night sky, any of the app's photos, or a photo of your own from the tablet.
- The wallpaper only applies in wall tablet mode on that device; the rest of the app keeps its own background. The numerals clock's Wallpaper option uses it too.

## 2.88.0

- Wall tablet: the Weather face now looks like HomeView's: a huge temperature with sunrise or sunset, wind and humidity floating underneath (symbol, value, label), without the hourly card. Tap the weather in the top bar for the Weather page with the hourly forecast.
- The Weather face stays on at night: no night clock over it, just its own night sky.
- After 2 minutes without a touch the wall tablet now returns to whichever of Clock or Weather you left it on.

## 2.87.0

- Wall tablet: press and hold the numerals clock to change its background: sky, mint, peach, lavender, sun, graphite or your wallpaper.
- On the wallpaper the numerals turn into liquid glass: frosted, refracting the picture behind, with a lit edge.

## 2.86.1
- Wall tablet numerals clock redrawn to match HomeView's face: drawn in proportion to the screen's height, with 12 above the centre, 6 below it, 9 and 3 either side (overlapping like the original), in light navy numerals; hour and minute hands with a thin neck from the centre and then a thick white bar; a long, thin second hand with a short tail sweeping smoothly; a white centre dot; a flat sky-blue background; and the day (FRI 6) in teal at the bottom left.

## 2.86.0
Wall tablet, after a HomeView walkthrough video.
- **Drag to set a level:** press inside a light or blind tile on a Home page and drag up or down. The tile lifts, fills yellow from the bottom and shows the percentage; letting go sets it. A tap still switches it on or off; a sideways swipe still changes page.
- **Card carousel:** changing face slides the old face away and the new one in as rounded cards with a gap, instead of a quick fade.
- **Edit mode:** press and hold a Home page. Tiles jiggle and get a – badge (removes it from your favourites). Tap a tile and choose **S** (1×1), **M** (2×1, icon beside the name) or **L** (2×2); the other tiles slide into place, and if it no longer fits it moves to the next page and the screen follows it. The bottom bar has **+** (the favourites list) and **Done**. ACs start as L. Sizes are kept on the tablet.
- **Weather from the widget:** on Home pages, tapping the weather in the top bar grows the Weather page out of it, with a ✕ to go back. The Weather page now has a glass card with sunrise or sunset, wind and humidity, and an hourly strip for the next 12 hours (time, symbol, chance of rain, temperature). The weather service now also returns the next 12 hours.
- **Numerals clock:** tap the Clock face to switch to a big-numeral analog clock (12, 3, 6 and 9 large and overlapping on pale blue, thin white hands with a sweeping second hand, the day in a corner). Tap again to go back.

## 2.85.0
- **More Home pages:** the wall tablet's Home slide now spills onto extra pages with the same layout when there are more tiles than fit. A page holds a 3×3 grid of tiles on square screens, 3×4 on portrait, 4×3 on landscape and 5×3 on very wide screens (an AC tile counts as 2×2). Each page gets its own dot; swipe or tap to move between them. The limit of nine favourites is gone, and by default all devices and scenes are included (circuit breakers aside).
- **Room picker:** the Home pages' top bar shows the room names in small, dim text, with the chosen one white on a faint capsule. **All** shows your favourites; a room shows every device in that room (ACs first). The choice is remembered on the tablet.

## 2.84.0
- Wall tablet: removed the fourth slide (All controls), which repeated the Home slide. There are now three: **Clock**, **Weather** and **Home**. Anything you want on the wall tablet goes on the Home slide (press and hold it to choose up to nine devices and scenes). A tablet that was left on the old fourth slide opens on the Clock.

## 2.83.1
- Wall tablet Home face tiles restyled after HomeView's: the symbol sits near the top, the name is larger and can wrap onto two lines, and Room · State sits underneath. Off tiles are clearer glass that picks up the wallpaper's colours; on tiles stay cream with dark text.
- The large AC tiles go back to the HomeView layout: the set temperature large in the middle, with ⌄, the name and room, and ⌃ along the bottom.

## 2.83.0
- **Wall tablet Home face, uniform big tiles:** every favourite other than the ACs is the same size, and the grid picks the columns and rows that give the biggest tiles for the screen (landscape, portrait or wide), letting them stretch a little so the grid fills it. Symbols, temperatures, names and rooms line up across the grid.
- **ACs keep their large 2×2 tiles:** the set temperature large with ⌄ and ⌃ either side of it, and the full name and room underneath. Tap the number or name for the full control.
- The analog clock widget is removed (the Clock face shows the time), and the small condition / high-low / time bar from the Weather and All controls faces sits on top, so all four faces match.

## 2.82.2
Clouds on the wall tablet's Weather face, rebuilt after how Apple's Weather app renders them (per a reverse-engineering of the app's scene files: tiled cloud images scrolling in seamless loops, some under a perspective transform so they recede toward the horizon, and cloud textures pre-lit in lit/shadowed variants blended by sun angle).
- **Pre-lit cloud textures:** generated once on the device from layered noise (a seamless band), with the lighting baked in from the sun's real position (from today's sunrise and sunset): bright tops and shaded bases by day, warm highlights and mauve shadows at golden hour, dim grey at night. Overcast, rain and storm clouds are thicker and darker.
- **Layers at different depths:** two or three layers (far, mid, near) scroll at different speeds, each moving exactly one tile per loop so it never jumps; the near layer is tilted in perspective toward the horizon. Layer edges fade softly.
- **Sky:** at sunrise and sunset the sky now warms toward the horizon.
- Only still images slide, so it stays smooth; generation takes about a second on a slow tablet and the clouds fade in. The textures are the app's own (no Apple assets).

## 2.82.1
- **Realistic clouds** on the wall tablet's Weather face: each cloud is a cluster of puffs (bigger in the middle, flat underneath, lighter on top) with fluffy edges from a noise texture, instead of a soft circle. Overcast and rain clouds are grey, and at night clouds are dim and moonlit. They're sized from the screen's long side, so they no longer look round on portrait screens. Each cloud is drawn once and only slides, so it stays smooth.
- **Fixed:** the big temperature's glass edge was drawn on the font's inner outlines too, leaving a small mark inside some digits (like the 2). The digits now use a glass gradient with a light rim around their outer shape only.

## 2.82.0
- **Animated Weather face (wall tablet):** the sky now moves with the conditions. Clear days get a glowing sun with slowly turning rays; clear nights get twinkling stars; partly cloudy and overcast skies have soft clouds drifting across (darker when overcast); rain falls at a slant, heavier in downpours; storms add dark clouds and lightning flashes; snow drifts down; fog rolls slowly past.
- It sits behind the temperature and readings, uses only smooth GPU-friendly animation, stops when the device's Reduce Motion setting is on, and is hidden during the night look. A background refresh keeps the same clouds and drops, so nothing jumps.
- Demo: `/?demo&wx=95#kiosk` (or 0, 3, 45, 61, 71; add `&night`) previews other weather.

## 2.81.9
- Tablets and computers: opening an air conditioner, IR remote or air quality monitor full-screen also loaded its controls into the side panel on the right, so a second copy showed behind the blur and during the animation. The side panel now keeps showing the device it was on (or the first other device) and never shows these full-screen devices.

## 2.81.8
- Tablets and computers (900 px and wider): the person button at the top right of Home, next to the weather, is gone; it opened the same Me page as **Me** in the sidebar. Phones already used Me in the tab bar.

## 2.81.7
- Wall tablet **Weather** and **All controls** faces share a smaller top bar, like HomeView's: the weather symbol and condition with today's high/low under it at the top left, and just the time (no AM/PM) at the top right. The date is no longer shown there.

## 2.81.6
- Wall tablet **All controls** face: laid out like the Weather face, with the date and weather small at the top left and the time small at the top right; both scale with the screen. The ✕ (hold to leave) moved to the bottom-right corner, as on the other faces.
- Fixed: since 2.81.0 the ✕ on the Weather and Home faces was drawn too small.

## 2.81.5
- Wall tablet **All controls** face: removed the big clock at the top, which repeated the Clock face. A slim line with the date and weather (and the ✕) stays, so the climate chips, scenes, rooms and controls move up and fit on one screen.

## 2.81.4
- **Weather appears instantly:** the last weather is kept on the device (without the home's location) and shown straight away when the app opens, then refreshed in the background. Nothing is kept when PIN unlock is on, the same as the device snapshot.
- **Weather updates more often:** every 3 minutes while the app is open (was 10), immediately when you return to the app, and whenever the wall tablet switches to the Weather face. The server now caches weather for 5 minutes (was 10); Open-Meteo itself updates current conditions about every 15 minutes.
- If an update fails, the last weather stays on screen and it tries again in about 30 seconds, instead of the weather disappearing.

## 2.81.3
- Wall tablet Home face: the empty **+** tile no longer shows next to your favourites; press and hold the face to choose them. It only appears when no favourites are chosen, so there's still a way to start.

## 2.81.2
- Home picker: each home's icon is now flat, like the Home app's: a plain orange tile with a solid white house, without the gradient, glass highlight or shadows.

## 2.81.1
- **Home picker, after Apple's Liquid Glass and icon guidance:** the homes sit in one glass panel as rows divided by a hairline, instead of a separate glass pill each (Apple advises against glass on glass). The current home is marked with an orange checkmark rather than a filled row, and shows its number of accessories; "Tap to switch" is gone. Panel, row and icon corners are concentric. Each home's icon is a layered tile: a solid house with a crisp door cut-out, a glass highlight on top and a soft shadow under the symbol. In light mode the panel is lighter with dark text.

## 2.81.0
Wall tablet, after Apple's HomeView reference screens.
- **Weather face (new):** the outdoor temperature huge in frosted glass on a sky that matches the conditions (clear, partly cloudy, overcast, fog, rain, storm, snow, and a night sky). The condition and today's high/low sit top left, the time top right, and along the bottom the next sunrise or sunset, the wind and the outdoor humidity. The faces are now Clock, Weather, Home and All controls.
- **Home face redesigned:** a 2×2 thermostat for the first AC in your favourites (the set temperature huge, ⌄ ⌃ either side of its name, and the room with the AC's own measured temperature, never a room sensor's), a minimal analog clock (tick marks, no numbers), and square tiles with a large symbol, the name and **Room · State**. Tiles turn cream with dark text when on, and are frosted glass over your wallpaper when off. Lamps with a product photo get the matching symbol on this face.
- **Scales with the screen:** text, tiles, gaps, the face dots and the ✕ are sized from the screen, so a small wall tablet and a large display show the same layout. The tile grid re-fits when the tablet rotates.
- The weather service now also returns today's high/low, sunrise and sunset, wind speed (km/h, or mph with °F) and outdoor humidity.

## 2.80.1
- **Climate and Humidity chips:** the icon colour now follows the reading (the average of live sensors), on the same scale as their full-screen pages. Temperature: light blue when cold or cool, green when comfortable (20–26 °C), orange when warm, red when hot. Humidity: orange when dry (under 30 %), blue when comfortable, light blue when humid, purple when very humid. The chip's spoken label says how it feels.
- **Fixed:** the Air and Outdoor air chip icons were always green, because a broader style overrode the air quality colours. They now show yellow (moderate), orange, red or purple as the air gets worse.
- **Home picker:** each home has the Home app's filled house on an orange gradient tile.

## 2.80.0
- **Home picker:** tapping the home's name under the greeting now opens it like a device: it zooms out of the name into a full-screen page over the blurred background (the same as device controls), with a big glass row for each home. The current home is ticked and shows its number of accessories; tap another to switch, or tap outside / go back to close. The ⌄ now sits right after the name.
- 2.78.0 and 2.79.0 (the redesigned wall tablet Home and Clock faces) were rolled back; this release builds on 2.77.0.

## 2.77.0
More of Apple's HomeView on the wall tablet.
- **Home face** (like HomeView's Home Modular face): the time, date and weather on top, and a 3×3 grid of large tiles for your favourite accessories and scenes. Tap a tile to switch it on or off or run the scene; AC tiles open the full-screen control. By default it shows your ACs first, then other accessories, then scenes. Circuit breakers are left out of the defaults, so one stray tap can't cut the power, but you can still pick them.
- **Choose favourites by pressing and holding** the Home face (or tapping an empty slot): a sheet lists accessories and scenes. Tap to add, in order, up to nine; tap again to remove. Saved on the tablet.
- **Three faces:** Clock, Home and All controls (the full dashboard from before). Swipe sideways or tap the dots. A swipe that starts on a Home face tile changes face without pressing the tile.
- **Back to the Clock face when idle:** after 2 minutes without a touch, like HomeView showing a simpler face when nobody is close.

## 2.76.0
Inspired by Apple's HomeView smart display.
- **Clock face (wall tablet):** a second face beside the Home face (the controls). Swipe sideways, or tap the dots at the bottom, to switch. It shows a very large clock, the date, and glanceable readings: weather, the home's indoor temperature and humidity (averaged across live sensors), and air quality (a sensor's, otherwise outdoor). The wall tablet remembers which face you left it on.
- **Night look (wall tablet):** from 22:00 to 06:00 the screen goes black with a dim, warm amber clock, the date and the same readings, on either face. It replaces the red clock that showed only the time and date. Tap anywhere to wake it for a minute, as before.
- Swipes that start on controls (AC dials, tiles, scene and room rows, climate chips) don't change face, so they work as before. In a normal browser tab, sideways swipes no longer trigger the browser's back/forward gesture in wall tablet mode.

## 2.75.1
- Tablets and laptops: in the scene and automation editors, the Save / Cancel bar floated about 130 px above the bottom of the screen, covering the buttons under it. It now sits at the bottom (16 px from the edge) while you scroll, and after the last item at the end of the page. Phones are unchanged.

## 2.75.0
- **Wall tablet:** each AC card's name now has an arrow; tapping it opens the AC's full-screen control (the same as on a phone: zoom animation, blurred background, all modes, fan and the settings gear). The dial and buttons on the card itself work as before.
- **Wall tablet:** IR remotes (TV etc.) now have a tile that opens the full-screen remote.
- **Wall tablet:** the Climate, Humidity, Air and Outdoor air chips already open their full-screen pages here.
- **Wall tablet:** pressing Esc with a control open closes the control, instead of also leaving wall tablet mode.

## 2.74.0
- **Tablets and laptops:** the air conditioner, IR remotes (TV etc.) and air quality monitors now open the same full-screen control as on a phone (zoom out of the tile, blurred background, gear for settings) instead of the side panel. Back, Esc or tapping outside closes it. Other devices keep the side panel.
- **Air chip:** tapping the AQI chip now opens the monitor's full-screen page (the one with the most worrying reading, when there are several) on every screen size, like Climate and Humidity, instead of jumping to the history list.
- The air quality monitor's page has a new **Show history** button for its charts (not on the wall tablet, where nothing navigates away).
- Climate and Humidity already opened full-screen on big screens.

## 2.73.0
- **Climate** and **Humidity** chips now open like a device, the same as Outdoor air: the zoom-out-of-the-chip animation, the blurred background, and a full-screen page.
- The page has a big ring with the reading (or the average of several sensors plus their range), coloured and labelled by how it feels: Cold / Cool / Comfortable / Warm / Hot for temperature, Dry / Comfortable / Humid / Very humid for humidity.
- Below it, a tile per sensor with its reading, its other reading (humidity or temperature) and a low-battery note. Tapping a tile opens that sensor's history chart; Back returns to Home. Inside a room, only that room's sensors are included.
- On the wall tablet the page opens too (tiles are display-only there). The old list that expanded under the chips is no longer used for temperature and humidity.

## 2.72.1
- Tapping **Outdoor air** now opens it like a device: the same zoom-out-of-the-chip animation and blurred background, and the air quality monitor's page (AQI ring, a tile each for PM2.5, PM10, ozone and NO₂, and where the data comes from). Tap outside or go back to close. It replaces the list that used to expand under the chips.

## 2.72.0
- Outdoor air quality: when the home has no air quality sensor reporting, Home (and the wall tablet) shows an **Outdoor air** chip with the US AQI for the home's location, coloured like indoor readings. Tap it for PM2.5, PM10, ozone and nitrogen dioxide, plus where the data comes from and when it was checked.
- Data comes from the Open-Meteo air quality API (Copernicus CAMS; free, no key), fetched with the weather for the home's address and cached for 30 minutes. If it is unavailable, the chip simply doesn't show; the weather is unaffected.
- As soon as an air quality sensor is online in any room, its reading is used instead.

## 2.71.2
- Room capsules and the Climate/Humidity/Air chips: their shadows were cut off by the sideways-scrolling row, leaving a hard dark band. The rows now leave room for a slightly tighter shadow, so it fades out evenly. Spacing between the rows is unchanged.
- On a photo background, the selected room's name no longer shows a grey box (a text shadow meant for text sitting on the photo).

## 2.71.1
- The Climate, Humidity and Air chips are now the same size as the room capsules (42 pt, same icon and text sizes), so the two rows line up. The wall tablet is unchanged.

## 2.71.0
- Sensor history charts are interactive, like Apple Health: drag (or tap) across a chart to see the reading and its time at that point. Let go to return to the latest reading.
- All charts on the page follow the same moment, so temperature and humidity can be compared at a glance.
- With a mouse, readings show on hover; with a keyboard, focus a chart and use the arrow keys (Home/End jump to the ends, Esc resets). Vertical swipes still scroll the page.
- The dot on the newest reading is now always perfectly round.

## 2.70.1
- Phones: less empty space between the status bar and the greeting.
- Room selector: slimmer capsules (42 pt tall instead of 52) with a smaller icon and text, so it takes less space.

## 2.70.0
- Faster launch: the app now opens from its saved copy straight away instead of waiting on the network, then refreshes that copy in the background. Updates still arrive through the usual update check.
- Device icons now share one set of cut-out masks with fixed ids, so redraws leave them untouched. Layout work per tile tap is roughly halved.
- Every screen was checked pixel by pixel against 2.69.1: nothing looks or works differently.

## 2.69.1

- PIN screen laid out like the iPhone lock screen: a light title and thin hollow rings at the top, then bright glass keys with a crisp rim, thin digits and spaced-out letters, with 0 on its own row. Plain text buttons sit in the bottom corners: 'Use Password' (or Cancel when setting a PIN) on the left, and Delete on the right once you've typed. When choosing a PIN, Continue appears under the rings once it's long enough.

## 2.69.0

- PIN screen in Liquid Glass, following Apple's design guidance. The keys are clear glass rounds, so your wallpaper shows through, with the iPhone's ABC letters under the digits. A key lights up and swells the moment you touch it, then settles back. The keypad comes into focus from a blur when the screen opens, and the dots are glass beads that fill with light. A wrong PIN shakes the dots, and the delete key only appears once you've typed something.
- 'Use password instead' (and Cancel) are glass capsules. With Reduce Transparency or Increase Contrast turned on, the keys are solid instead of glass.

## 2.68.0

- Automations look like the Home app's Automation tab: one card with a row per automation. Each row shows a round trigger icon (a clock for times and sunrise/sunset, the device for device triggers), an arrow, and the devices it controls (in colour when it turns them on, grey when off). The trigger is the title ('Sunset, Daily', '7:00 PM, Daily'), with 'Disabled' or what it controls underneath. Tap a row to edit it; the Enable switch is now at the top of the editor, and + makes a new one.
- README: new screenshots of the current design (room groups, full-screen light, AC, TV remote, air quality, blind, automations) and new GIFs for rooms and blinds; the other GIFs were re-recorded.

## 2.67.0

- Inside a room, devices are grouped like the Home app under Climate, Lights, Shades, Security, Speakers & TVs, Switches & Outlets and Other, each with its own heading. Lamps plugged into a smart plug count as Lights (by their photo or a name like 'lamp' or 'light'). 'All' and Arrange stay one grid.
- Opening a room slides its devices in from the side, and going back to All slides them back. The room you pick scrolls fully into view in the rooms row.

## 2.66.0

- Rooms look like the Home app's buttons along the top: capsules in one row that scrolls sideways, matching the Climate chips. Each has a round icon, the room name and how many devices are on ('3 on', 'All off'). The room you're viewing is a bright, inverted capsule.
- New filled room icons in the Home app's style: All, living room (sofa), bedroom (double bed), kitchen (pot), dining (fork and knife), bathroom (bathtub), laundry (washer), hallway (door), garden (leaf), office (monitor), garage (car) and home. Indonesian room names (tamu, tidur, dapur, makan, mandi, cuci) are recognised too. The wall tablet's room pills use the same icons.

## 2.65.0

- Curtains and roller blinds: the full-screen control shows the blind itself. Fabric with slats comes down from the top with a bar at the bottom, the open window below, and you drag the bar to set the position. Open, Stop and Close buttons sit underneath (Stop halts it where it is).
- While a blind moves, it says 'Opening to 80%…' or 'Closing…' on its page and tile, the active button pulses, and the app checks on it every couple of seconds so the pill follows the real position until it arrives.
- Long-press a curtain or blind tile to open its quick control. The tablet panel's Open, Stop and Close buttons have icons and show the same moving status.

## 2.64.0

- Hide devices from Home: tap the Arrange button and each tile gets an eye badge in its corner. Tap it to hide that device; hidden tiles stay faded in Arrange so you can bring them back. Hidden devices leave Home and the wall tablet but still work in scenes, automations and 'turn everything off'. Hidden devices sync between your devices like the tile order.

## 2.63.2

- Home: the climate row shows just the Air (AQI) chip beside Climate and Humidity, still in one row that scrolls sideways. PM2.5, CO₂ and the other readings are on the monitor's full-screen page.

## 2.63.1

- Home: Climate, Humidity and the air readings now sit in one row that scrolls sideways. After the Air (AQI) chip come PM2.5, PM10, PM1, CO₂, formaldehyde and VOC chips, each with a coloured dot for how good it is, and a range when there are several monitors.

## 2.63.0

- Air quality monitors: PM2.5, PM10, PM1, CO₂, formaldehyde and VOC readings, with an Air Quality Index worked out from the particle readings (US EPA bands) unless the monitor reports its own. A colour-coded Air chip sits beside Climate and Humidity on Home and the wall tablet. The monitor's page has a big AQI ring and a glass tile for each reading, each with a coloured dot for how good it is. CO₂-only monitors show a comfort level (Fresh, Fair, Stuffy, Poor).
- Smart circuit breakers: their own icon. Live power, voltage and current are decoded from the breaker's coded reading, so the tile shows watts like a smart plug. The settings list total energy, leakage current, temperature and any alarms, and a tripped breaker shows 'Tripped: Overload' (or whichever alarm) on its tile.

## 2.62.1

- TV remote rebuilt on the Tuya app's layout in iOS 26 glass. Power and Menu sit at the top. Volume and Channel rockers are either side of Back and Home. A large round direction pad has OK in the middle. Number and More buttons at the bottom open the number pad, and Mute, Input and any other buttons, in a glass panel below.

## 2.62.0

- TV and other IR remotes have a proper remote layout. Power sits at the top beside Input and Mute. Volume and Channel rockers sit either side of a round direction pad with OK in the middle, with Back, Home and Menu below and a number pad when the remote has digits. Any other buttons go in a grid underneath. Buttons are recognised by name, so any remote fills in what it has.
- On phones the remote opens full screen like the other device controls. The gear holds only its settings. Tablets show the same remote in the side panel.

## 2.61.0

- Scenes and automations: IR remote steps set up in the Tuya app now say what they do, like 'Cool, 24°, fan auto', 'Power Off' or 'Press Power', in the editor and in the scene and automation summaries, instead of just 'IR remote action'. They work from Tuya's standard AC instructions, its other settings formats, or the description the Tuya app saves beside raw IR codes.

## 2.60.1

- Fixed: the temperature and humidity history page couldn't be scrolled (since 2.59.0).
- Status bar on iPhone: since iOS 26.1, apps added to the home screen can't draw behind the clock and battery. iOS fills that strip with a solid colour instead (an iOS bug Apple has been told about). With a photo background, that strip is now the colour of the photo's top edge instead of black, so it blends in.

## 2.60.0

- Tab bar: switching tabs now plays the iOS 26 lens animation. The capsule lifts into a clear glass lens, taller than the bar with a bright rim and the icons showing through, glides to the new tab, then settles back into the tinted capsule as the new icon swells.

## 2.59.6

- Device controls: the icon on a lit knob or pill no longer has dark outlines. It was drawn in a see-through colour, so its outline doubled up where it crossed the filled shape; it's now drawn solid and faded as a whole.

## 2.59.5

- AC fan speed is back to the round Auto button and the Low / Medium / High slider, now set in from the screen edges so it isn't squeezed against them.

## 2.59.4

- Temperature sensors: the battery level now shows on the sensor's history page (tap Climate) and in its settings, with a small battery icon, in orange with 'replace soon' when it's low.
- Battery works however the sensor reports it: a percentage (battery_percentage, va_battery, battery_value) or only a level (battery_state: low, medium, good). The 'Sensor battery low' warning understands all of them too.

## 2.59.3

- AC fan speed is now four equal buttons (Auto, Low, Medium, High) instead of a round Auto button beside a slider, on the device page and the wall tablet.
- The settings sheet behind the gear no longer repeats the big control: no power switch, brightness, colour, outlet switches, curtain slider or AC dial. Only the settings are left (switch names, timer, energy, model). Sensors no longer show their reading twice.
- The blurred backdrop behind a device now reaches up behind the clock and battery.

## 2.59.2

- Photo backgrounds now fill the whole screen, up behind the clock and battery, with no black band at the top (Aura now fills the screen too).
- Weather: no longer stuck on Drizzle. The forecast model says drizzle whenever a trace of rain is possible, so it now only shows drizzle or rain when rain is actually falling, and otherwise describes the sky from the cloud cover.

## 2.59.1

- Device controls: removed the white outline round the big pills, colour circles and AC dial. A focus ring now shows only when you use a keyboard.

## 2.59.0

- On phones, a device now opens like the Home app: a full-screen control over the blurred home screen, with the name and status at the top. Lights get a brightness pill (filled with the light's colour) and white and colour circles under it; switches a knob; power strips one pill per outlet; curtains a pill you drag to set how far they're open; air conditioners the thermostat dial and modes.
- The gear opens a sheet with everything else: timers, switch names, energy, model and more. Devices with nothing to show big (sensors, remotes) open straight to it.
- Close with the X, a tap outside, Back or Escape. Tablets and laptops keep the side panel.

## 2.58.0

- Faster: a tap, a room switch or a live update now changes only the parts of the screen that changed, instead of rebuilding the whole page. A tap does about 40% less work and the slowest taps take half as long; scroll positions, focus and images stay put.
- Smoother scrolling on the plain background: tiles and panels skip a live blur there (it looked identical, since there's nothing behind them to blur). Photo backgrounds and the tab bar keep their glass.
- Long-press a power strip or multi-gang switch for one pill per switch, like a light group in the Home app. The heading shows All On, All Off or how many are on.
- The gear in the quick control now slides up a settings sheet with all of the device's controls over the pills; close it to drop back to them. Open full page is at the bottom.
- Picking a room (on Home or the wall tablet) crossfades the list into the new set of tiles.

## 2.57.1

- Laptops and tablets: the top edge of the first row of device tiles no longer gets faded or cut off, including the ring around a selected tile.
- README: new screenshots of the current look, plus animated GIFs of quick control, the thermostat, tile switching and the tab bar.

## 2.57.0

- Long-press a device tile (on Home or the wall tablet) for a quick control, like the Home app. The tile grows into a tall control over the blurred screen. Switches and plugs get a knob that slides up and fills with colour when on. Dimmable lights get a brightness pill: drag up or down to set the brightness, drag to the bottom or tap to turn off. The gear opens all the device's controls. Tap outside, press Back or press Escape to close, and it shrinks back into its tile. A normal tap still switches the device as before.
- Wall tablet mode: AC cards are a quarter shorter, with the name and current temperature on one line and a bigger dial, so there's no empty space and more tiles fit on screen.

## 2.56.2

- Fixed: IR air conditioners now show changes made on another phone, the wall tablet or the Tuya app within about 12 seconds (temperature, mode, fan, on/off) on the tile, the AC screen and wall tablet mode. Before, it could take up to a minute, or five when idle. Your own changes aren't undone while they're being sent. To save Tuya API calls, AC settings are checked on every third update and shared between open screens.

## 2.56.1

- A long press on iPhone, iPad or Android no longer starts selecting text or opens a Copy / Look Up / Save image menu, anywhere in the app, and images can't be dragged. Text boxes (names, passwords, PINs) still let you select, copy and paste, and right-click with a mouse works as before.

## 2.56.0

- Switching devices on and off is animated like the Home app: the tile lights up (or dims) with a small squeeze and bounce, the icon's circle fills with colour from the centre (or drains back to it), the icon pops as it changes colour, and the status fades in. Also on wall tablet tiles. With Reduce Motion on, it just switches.

## 2.55.0

- iOS 26 glass motion on the tab bar: switching tabs makes the glass capsule glide to the new tab, stretching like a droplet on the way and springing into place as the icon pops. Pressing a tab makes the glass swell and brighten under your finger. With Reduce Motion on, it just switches.

## 2.54.1

- Tab bar is more like glass: lighter tint and blur so what's behind shows through with more colour, a soft sheen across the top and gentle depth along the bottom (no outline), and a glassy capsule for the current tab. With Reduce Transparency on, it stays solid.

## 2.54.0

- Tab bar like the Home app's: clearer tinted glass, solid icons (grid, sparkles, person), and the current tab shown as a darker capsule with a yellow icon (orange in light mode). No labels and no outline, same three tabs.

## 2.53.0

- Device icons in the Home app style, keeping all the different icons. The main part of each icon is solid (bulb, lamp shade, fan blades, plug, lock) with stands, arms and frames as lines, and details like sockets, keyholes and drums cut out. Each kind of device has its colour: lights yellow, plugs and appliances amber, climate and curtains blue, heaters orange, security teal, TVs and speakers purple, plants green. When on, the circle takes the colour and the icon turns white; when off, the icon is coloured in a grey circle. Also in wall tablet mode.
- Unreachable devices: their icon turns grey with a small ⚠ badge, like the Home app's "No Response". The tile itself no longer fades.

## 2.52.6

- The bottom navigation bar no longer has a white outline. It keeps its glass look and shadow. With Increase Contrast turned on, the edge stays so the bar is easy to see.

## 2.52.5

- Temperature sensors show their exact reading with one decimal everywhere: the Climate summary ("19.8–21.5°" instead of "20–22°"), each sensor, the gauges, sensor screens and history, wall tablet mode, and "Current" on AC screens. Set temperatures ("Cooling to 24°") stay whole numbers.

## 2.52.4

- AC tiles: when the big number is the set temperature (IR remotes without a thermometer), the line underneath says only what the AC is doing ("Cooling", "Heating", "Auto", "Fan only", "Drying", "Off") instead of repeating "Cooling to 21°".

## 2.52.3

- AC tiles: when an AC can't measure the room (for example an IR remote whose blaster has no thermometer), the big number shows the temperature it's set to, coloured by mode, instead of an icon.

## 2.52.2

- AC fan: the Auto button is now a round symbol (a fan with a small A) instead of the word "Auto", on AC screens and in wall tablet mode. It's filled while the fan is on automatic, and the label above the slider still says Auto, Low, Medium or High.

## 2.52.1

- Wall tablet mode: AC mode symbols are in one row that slides sideways, like on the AC screen, instead of wrapping onto two lines. The next symbol fades in at the edge, the selected mode stays in view, and the row keeps its position after a tap.

## 2.52.0

- Air conditioner tiles now look like the Home app's thermostat tile: twice as tall, with the room temperature in large numbers at the top, coloured by what the AC is doing (blue cooling, orange heating, blue-to-orange auto, teal fan or dry, grey off), and the name and status ("Cooling to 24°") at the bottom. Tap the tile to open the thermostat. ACs with no thermometer show their icon at the top instead. Smaller tiles fill in beside it.

## 2.50.2

- AC screens: the mode symbols stay full size, and the row slides left and right when they don't all fit (IR ACs on phones), with a soft fade at the edges. The row keeps its position after a tap, and the selected mode is always in view.

## 2.50.1

- Fixed: on IR AC screens the six mode buttons were squeezed into ovals. They now stay round and share the row evenly.

## 2.50.0

- Air conditioner screens (phone and tablet panel) now use the thermostat from wall tablet mode: "Current" and humidity at the top, a large arc you drag to set the temperature, coloured by mode, and the modes as symbols (power, snowflake, sun, auto, fan, droplet). IR ACs keep the fan slider. The device tiles on Home are unchanged.
- Fixed: changing an AC's mode and then quickly setting the temperature could jump back to the old temperature. A status refresh no longer overwrites a change that's still being sent (this also applies to + / − buttons and sliders).

## 2.49.1

- Fixed: repeating schedules from the Tuya app (like 07:00 on weekdays) were shown as one-time schedules. Tuya also stores a date on repeating schedules. They now show their days, and saving keeps them repeating.
- Automations: sunrise/sunset and weather conditions from the Tuya app now show what they are ("At sunset", "Outside above 30°", "Weather turns rainy") with their city, instead of "Weather condition from the Tuya app". You can switch between sunrise and sunset, and change outside temperature, weather and humidity conditions.
- Automations: new Sunrise / sunset button under When. It uses the same city as your other weather automations, or Tuya's city for your home's location.

## 2.49.0

- Automations: one-time schedules made in the Tuya app now show their date and time ("Once, Tue, Nov 10 at 7:30 AM") instead of "One-off schedule from the Tuya app", and you can edit them. Each time under When has a Repeat / Once switch: Repeat picks days of the week, Once picks a date. If the date has passed, the card says so.

## 2.48.1

- Android, Windows and other devices now use Inter, a free font made to match Apple's San Francisco, so the app looks the same everywhere. Apple devices keep the real San Francisco. Inter comes with the app (about 30 KB per weight), is only downloaded on devices that need it, and works offline.

## 2.48.0

- Uses Apple's own font, San Francisco (the iOS system font), on iPhone, iPad and Mac, instead of Outfit. Other devices use their own system font. The app no longer downloads a font from Google, so the first load is a little faster.

## 2.47.0

- Colour lights: iOS 26 colour controls. A colour wheel you drag (colour around the edge, paler towards the middle), preset colours with a ring on the selected one, and a thick brightness bar filled with the current colour. White / Color is now a capsule switch with a sliding thumb.
- Fixed: since 2.44.0, opening a light in White mode could fail because the wall tablet AC dial reused a name from the brightness dial.

## 2.46.0

- Wall tablet mode: a slim row of room pills (All rooms, Living room, Bedroom...) sits above the tiles. Tap one to show only that room's devices, ACs and climate readings. The tablet remembers the choice, and it doesn't change the room on the Home tab.

## 2.45.0

- Wall tablet mode: AC modes are now round symbols instead of words: power (Off), snowflake (Cool), sun (Heat), A (Auto), fan (Fan) and droplet (Dry). The selected one fills with its colour, and its name shows underneath.

## 2.44.1

- Wall tablet mode: IR AC remote tiles are now the same size as other AC tiles. Their modes sit in two columns above the fan slider.

## 2.44.0

- Wall tablet mode: the AC widget now looks like the Home app's thermostat: the current temperature and humidity under its name, a large arc you drag to set the temperature (blue for cooling, orange for heating), "Set to" in the middle, and a mode menu with a check mark (Off, Cool, Heat, Auto...). IR ACs keep the fan slider.

## 2.43.2

- Wall tablet mode uses compact device tiles too (round icon on the left, name and state beside it), so many more devices fit on screen. Tap a tile to switch it on or off.

## 2.43.1

- Smoother switches: rocker switches, toggle switches and tile icons now slide (and change colour) in one smooth motion with a gentle spring, instead of jumping or restarting when the screen updates.

## 2.43.0

- Tidier switch-group screen: the list under the rockers is now just "Switch names" (tap one to rename it), without repeating the on/off switches.
- Faster cold starts: with the database connected, the server remembers your homes, rooms, which devices are in which room and your IR remotes (IDs and names only), so opening the app after a quiet spell asks Tuya for half as much. In tests the first load went from 0.7 s to 0.3 s. New devices still appear straight away, and Refresh now forgets the remembered details.

## 2.42.0

- Devices with several switches (2- and 3-gang wall switches, power strips) now show a rocker for each switch, like the Home app: "1 On • 2 Off" at the top, two per row with the name under each, and a Turn all on/off button. Tap a rocker or swipe it up or down. The list below still lets you rename each switch.
- Rocker switches now light up yellow with a white icon when on, like the Home app.

## 2.41.2

- Scroll bars are hidden throughout the app; scrolling works as before.

## 2.41.1

- The Arrange button above the devices is now an icon (two arrows); it turns into a checkmark while you're arranging.

## 2.41.0

- More compact device tiles, like the Home app: a short tile with the round icon on the left and the name and state beside it, so about twice as many fit on screen. Tap the icon to turn a device on or off, or the name for its full controls.

## 2.40.0

- Device cards on the home screen now match the wall tablet: glass when off, and bright white with a yellow round icon when on.

## 2.39.1

- Wall tablet mode shows temperature and humidity the same way: Climate and Humidity summary capsules above the scenes (tap to see each sensor when there are several).

## 2.39.0

- Temperature and humidity on the home screen now look like the Home app's summaries: capsule buttons at the top with an icon, "Climate" or "Humidity" and the reading (a range like 24–26° when you have several sensors). Tap one to see each sensor, or its history if you only have one.

## 2.38.0

- Wall tablet mode redesigned in the iOS 26 style. A Lock Screen-style clock sits at the top, with the date and weather above it. Scenes are capsules like the Home app. Below is a grid of glass widgets: sensors with gauges, large AC widgets, and Control Center-style device tiles that turn bright when on.
- At night (22:00–06:00) wall tablet mode now works like StandBy: only a dim red clock stays on a black screen. Tap anywhere to bring everything back for a minute.

## 2.37.1

- On iPhone the background now runs all the way to the top, behind the clock and battery, instead of a black bar. If the bar is still there after updating, remove Home from the home screen and add it again (iOS reads this setting when the app is added).

## 2.37.0

- Opening the app is faster: the server now starts all its Tuya requests side by side instead of in four or five waves, gets the Tuya sign-in ready while it checks your session, and looks up IR remotes alongside everything else. In tests with typical cross-region delays the first load went from 1.2 s to 0.7 s.
- Me → Settings shows how long the last full update took. If it's slow, see "Speed: put the server next to Tuya" in the README: choosing a Vercel function region near your Tuya data center is the biggest speed-up.

## 2.36.0

- Fewer Tuya API calls: open screens share one device-status request on the server, Refresh now can skip the cache at most every 15 seconds, and the app checks less often when left idle (every 30 s), in wall tablet mode (every 15 s) and when the tablet is dimmed at night (every minute). It catches up as soon as you touch it.
- Timeouts: a Tuya request gives up after 8 seconds and the app's own requests after 20, with a clear message, instead of spinning.
- The Android back gesture (or back button) in the scene and automation editor now asks before throwing away unsaved changes.
- Faster start: the app shows your devices from last time straight away (with "Updating…") while it fetches fresh states. Smaller icons and backgrounds, the font no longer delays the first paint, and images are cached longer.

## 2.35.2

- Wall tablet mode: the AC fan speed is a slider with an Auto button, the same as on the AC screen.

## 2.35.1

- Wall tablet mode now has an Air conditioners section: each AC gets a card with power, a big target temperature with − and + buttons, mode buttons, and fan speed for IR remote ACs. ACs no longer appear as plain on/off tiles there.

## 2.35.0

- A design pass following Apple's Liquid Glass guidance. Glass is now kept for things that float above the content (tab bar, sidebar, back buttons, Save bar, dialogs), while device cards, lists and panels sit on a calmer, mostly solid surface that's easier to read.
- The phone tab bar shrinks while you scroll down and comes back when you scroll up. Lists fade softly at their edges, and buttons spring and light up when pressed.
- Rounder, matching corners (inner shapes follow their container) and section labels in normal capitalisation instead of ALL CAPS. The app follows the Reduce Transparency, Increase Contrast and Reduce Motion settings.

## 2.34.0

- Arrange your device cards: tap Arrange above the cards, drag a card by its handle (or use the arrow keys), then tap Done. The order is saved for each home and syncs across your devices when sync is on.
- Wall tablet mode (Me → Wall tablet mode): a full-screen dashboard with a big clock, weather, sensor gauges, scenes and your first 12 devices. It keeps the screen awake where the browser allows, dims itself from 22:00 to 06:00 (tap to wake), and you press and hold the ✕ to leave.

## 2.33.0

- Plain on/off devices (plugs, switches and lamps without dimming) now have a big rocker switch: the knob sits at the bottom when off and slides up, glowing, when on. Tap it, or swipe it up or down. Power strips keep the all-outlets button.

## 2.32.0

- Temperature and humidity sensors on the home screen now show round gauges with an icon, the label and the reading. The dot on each gauge marks the value (0–40° for temperature, 0–100% for humidity). Tap one for its history, as before.

## 2.31.1

- The AC and thermostat screen no longer shows the device photo above the temperature dial. The photo still shows on the device card and in the header.

## 2.31.0

- New app logo: a little house on the horizon at sunrise, on the home screen icon, the sign-in screen and the tablet sidebar. Installed apps may keep the old home screen icon until you reinstall.

## 2.30.0

- Scenes and automations explain themselves: scene cards say what they do ("Ceiling light off · Floor lamp on, 29%") and automations show when and what ("Every day at 7:00 PM → Porch light on").
- Scene and automation editor: Save stays at the bottom of the screen while you scroll, it shows when there are unsaved changes, and it asks before throwing them away. Duplicate a scene or automation to start a copy.
- A tidier Me tab: your profile, then Home, Activity, People and Device icons. Appearance (background, weather units, distance), Settings (live updates, PIN, sync) and About each have their own page.

## 2.29.0

- AC fan speed is now a slider (Low, Medium, High) with an Auto button beside it. The slider is dimmed while the fan is on Auto.

## 2.28.0

- New AC and thermostat screen: a large room temperature on the left (with an arrow when it's warming or cooling) and a dial on the right. Drag the dial up for warmer or down for cooler, tap above or below the pointer to change by one degree, or use the arrow keys. IR remotes show the blaster's own thermometer when it has one.

## 2.27.0

- More device photos: a white air conditioner, a paper lantern lamp and an orange star lamp, in Me > Device icons.

## 2.26.0

- Device photos: choose a black desk lamp, white column lamp, orange donut lamp or blue table lamp in Me > Device icons. The photo shows on the device card and its screen, with a warm glow (in the light's colour) when it is on and a muted look when it is off.

## 2.25.0

- Timers: on a device's screen, choose Turn off (or on) in 15 min, 30 min, 1 hour or 2 hours. Upcoming timers show with a Cancel button.
- Sensor history: tap a temperature or humidity reading for charts of the last 24 hours or 7 days, with low, average and high.

## 2.24.0

- Five more backgrounds: Ember, Tide, Mist, Halftone and Dusk.
- Me > Background is now a picker with previews. Photo backgrounds get a light dimming layer so text stays readable.

## 2.23.0

- Optional backgrounds: choose Aura (a soft colour glow on black) in Me > Background. The app switches to its dark look so everything stays readable.

## 2.22.0

- Redesigned to follow Apple's Liquid Glass guidelines: glass only on the navigation layer (tab bar, side rail, back buttons, alerts), standard materials for cards and lists, a plain system background, system label colours, a quiet selected-tab fill, and toggles that turn glassy while pressed. Respects Reduce Transparency and Increase Contrast.

## 2.21.1

- Calmer glass: a softer, more neutral backdrop, a subtler sheen and quieter edges, keeping the depth.

## 2.21.0

- Stronger liquid glass: clearer surfaces with more blur, a light-catching sheen and brighter edges, over a more colourful backdrop. Turn on Reduce Transparency on your phone for solid surfaces.

## 2.20.1

- Neater People list: name and Remove on one line, role and home menus side by side at equal width.

## 2.20.0

- IR remotes in scenes and automations: set an IR air conditioner's power, temperature, mode and fan, or press any button on a TV or other IR remote.

## 2.19.0

- Activity log in Me: see who turned what on or off, ran scenes, switched automations, edited scenes and automations, changed people, and signed in, for the last 30 days. Members only see their own homes.

## 2.18.0

- Optional distance from home under the greeting ("You're 12 km from home"), turned on in Me. Your location stays on your phone.
- Pinch and double-tap zoom are turned off.

## 2.17.1

- Tidier Me tab: removed the explanatory notes under Device icons and People.

## 2.17.0

- 23 new device icons: column, desk, table, pendant and wall lamps, spotlight, fairy lights, lantern, star light, night light, Christmas tree, air purifier, humidifier, water heater, coffee maker, washing machine, fridge, robot vacuum, lock, doorbell, garage, plant and pet feeder.

## 2.16.0

- What's new: this changelog, under Me > About > Version. After an update, a message offers to show what changed.

## 2.15.1

- IR air conditioners and other IR remotes show their brand (for example Bedroom, Daikin).

## 2.15.0

- Updates install themselves: the app reloads once at a quiet moment instead of needing to be reopened.
- Live updates no longer pause after touching a slider without moving it.
- No more zooming in on iPhone when tapping menus and fields.
- No double-tap zoom or text selection when tapping cards and switches.
- Swipe back only runs in the installed app, so it no longer clashes with Safari's own back swipe.
- Faster switches and live updates when people and sync are set up.

## 2.14.2

- The greeting no longer slips under the iPhone status bar blur.

## 2.14.1

- Energy history works for many more plugs: it falls back to the plug's energy reports, or estimates from its wattage.
- If history still isn't available, the Energy section explains why and offers Try again.

## 2.14.0

- Switches pulse gently until Tuya confirms a command.
- Offline devices show a clear red Offline tag.
- Swipe from the left edge to go back (installed app on phones).
- Gentle slide and fade transitions between screens.

## 2.13.1

- The first row of device cards no longer looks cut off under the header.
- The device count next to Devices is easier to read in dark mode.

## 2.13.0

- Pull down to refresh on any page.
- Energy for plugs that measure power: live watts on the card, plus volts, amps and a 7-day chart on the plug's screen.

## 2.12.0

- A more compact top section on phones: weather beside the greeting, smaller room tiles and readings.

## 2.11.0

- The bottom navigation shows icons only.

## 2.10.0

- The top of the Devices page stays put; only the device cards scroll.

## 2.9.0

- All off is a simple power button.
- Device icons moved to Me > Device icons.

## 2.8.0

- Create, edit and delete automations: times, device triggers and sensor thresholds, then devices, waits or scenes.

## 2.7.0

- A Liquid Glass look: frosted surfaces, a colourful backdrop and a floating tab bar.

## 2.6.1

- Weather shows in Celsius by default.

## 2.6.0

- The greeting says Hi with your name, plus the current weather at your home.

## 2.5.0

- Admins can limit a member to one home.

## 2.4.0

- Sync and people now use a Neon database.

## 2.3.1

- Fits Vercel's free plan: all server endpoints run through one function.

## 2.3.0

- All off asks for confirmation before turning everything off.

## 2.2.0

- A new design: greeting header, room tiles, picture-style cards and a brightness dial.

## 2.1.0

- Device states update about every 4 seconds, with a speed setting in Me.

## 2.0.0

- Colour control for RGB lights.
- All off for a room or the whole home.
- People: separate passwords for family members, with admin and member roles.
- Icons sync across devices.

## 1.7.0

- Temperature and humidity sensors show as readings above your devices.

## 1.6.0

- Create, edit and delete tap-to-run scenes.

## 1.5.0

- More reliable IR air conditioner control, with a fallback when the IR blaster can't be found.

## 1.4.0

- IR blasters: each remote you set up (AC, TV...) appears as its own device.

## 1.3.0

- Unlock the app with a PIN instead of the password.

## 1.2.0

- Switching homes shows only that home's devices.
- Choose a custom icon for any device.

## 1.1.0

- Multi-outlet devices: control each outlet or all at once, and rename outlets.

## 1.0.0

- First version: devices, rooms, scenes, automation switches, phone and tablet layouts, demo mode.

