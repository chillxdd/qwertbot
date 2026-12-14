import { deriveRecapPresentation } from './recapState.js';
import { initReliabilitySection } from './sections/reliability.js';
import { $, esc, postJson } from './shared.js';
import { initMessagingSection } from './sections/messaging.js';
import { initLoreSection } from './sections/lore.js';
import { initViewerProfilesSection } from './sections/viewerProfiles.js';
import { initCustomCommandsSection } from './sections/customCommands.js';
import { initTimersSection } from './sections/timers.js';
import { initEventSubReactionsSection } from './sections/eventSubReactions.js';
import { initAutomationSection } from './sections/automation.js';
import { initOauthSection } from './sections/oauth.js';
import { initRenderLogsSection } from './sections/renderLogs.js';
import { initYoutubeSection } from './sections/youtube.js';
import { initAdvancedFiltersSection } from './sections/advancedFilters.js';
import { initDiscordPresenceSection } from './sections/discordPresence.js';
import { initStreamLifecycleSection } from './sections/streamLifecycle.js';
import { initVipsSection } from './sections/vips.js';
import { initTitleHelp } from './titleHelp.js';

initTitleHelp();

let loggedIn = false;
let config = { channelName: 'generalqwert', maxStreamLoreLength: 12000 };
const countdown = (ms) => { const s=Math.max(0,Math.ceil(ms/1000)); return `${Math.floor(s/60)}min ${s%60}s`; };
const uptime = (ms) => { const s=Math.max(0,Math.floor((Number(ms)||0)/1000)); const h=Math.floor(s/3600); const m=Math.floor((s%3600)/60); const sec=s%60; return `${h}h ${m}m ${sec}s`; };

function setChatOpen(open) {
  $('chatSidebar').classList.toggle('open', open);
  document.body.classList.toggle('chat-open', open);
  $('chatToggleIcon').textContent = open ? '›' : '‹';
  $('chatToggle').setAttribute('aria-label', open ? 'Hide Chat' : 'Show Chat');
  $('chatToggle').setAttribute('title', open ? 'Hide Chat' : 'Show Chat');
  $('chatToggle').setAttribute('aria-expanded', open ? 'true' : 'false');
}

async function loadConfig() {
  try {
    const response = await fetch('/webui-config', { cache: 'no-store' });
    const d = await response.json();
    if (d.success) config = { ...config, ...d };
  } catch (_) {}

}

let twitchChatLoaded = false;
function ensureTwitchChatLoaded() {
  if (twitchChatLoaded) return;
  const channel = String(config.channelName || 'generalqwert').replace(/[^a-zA-Z0-9_]/g, '') || 'generalqwert';
  $('twitchChatFrame').title = `${channel} Twitch chat`;
  $('twitchChatFrame').src = `https://www.twitch.tv/embed/${channel}/chat?darkpopout=1&parent=${encodeURIComponent(location.hostname)}`;
  twitchChatLoaded = true;
}

await loadConfig();
const messaging = initMessagingSection({ $, postJson });
const viewerProfiles = initViewerProfilesSection({ $, esc, postJson });
const lore = initLoreSection({ $, postJson, maxBotPersonalityNameLength: config.maxBotPersonalityNameLength, maxBotPersonalityLength: config.maxBotPersonalityLength, maxBotPersonalityCooldownSeconds: config.maxBotPersonalityCooldownSeconds, botUsername: config.botUsername, viewerProfiles });
const customCommands = initCustomCommandsSection({ $, esc, postJson, config: config.customCommands || {} });
const discordPresence = initDiscordPresenceSection({ $, postJson });
const streamLifecycle = initStreamLifecycleSection({ $, postJson });
const advancedFilters = initAdvancedFiltersSection({ $, esc, postJson });
const timers = initTimersSection({ $, esc, postJson, config: config.timers || {}, advancedFilters });
const eventSubReactions = initEventSubReactionsSection({ $, esc, postJson, config: config.timers || {}, advancedFilters });
const automation = initAutomationSection({ $, postJson });
const oauth = initOauthSection({ $, postJson });
const renderLogs = initRenderLogsSection({ $, postJson });
const youtube = initYoutubeSection({ $, esc, postJson, advancedFilters });
const vips = initVipsSection({ $, esc, onOpenDiagnostics: () => showPlatform('diagnostics', 'oauthTab') });
void messaging;
const reliability = initReliabilitySection({ $, postJson, isLoggedIn: () => loggedIn, onResolved: () => status() });
let statusLoading = false;
let statusPending = false;



async function status() {
  if (statusLoading) { statusPending = true; return; }
  statusLoading = true;
  try {
    const d = await (await fetch('/status', { cache: 'no-store', signal: AbortSignal.timeout(10000) })).json();
    $('qStatus').textContent = d.qwert.reconnecting ? 'RECONNECTING' : d.qwert.statusKnown ? (d.qwert.live ? 'LIVE' : 'OFFLINE') : 'CHECKING';
    $('qStatus').className = `value ${d.qwert.reconnecting ? 'warn' : d.qwert.live ? 'good' : d.qwert.statusKnown ? 'bad' : 'warn'}`;
    $('qDetail').innerHTML = `<a target="_blank" rel="noopener noreferrer" href="${esc(d.qwert.twitchUrl)}">Watch on Twitch</a><br><a target="_blank" rel="noopener noreferrer" href="https://www.youtube.com/@generalqwert/streams">Watch on YouTube</a>`;
    const streamTiming = d.qwert.reconnecting
      ? (Number(d.qwert.reconnectDeadline) > Date.now()
        ? `<b>Reconnect grace:</b> ${esc(uptime(d.qwert.reconnectDeadline - Date.now()))} remaining`
        : '<b>Reconnect grace:</b> Awaiting Twitch confirmation')
      : `<b>Uptime:</b> ${esc(uptime(d.qwert.uptimeMs))}`;
    $('streamMeta').innerHTML = d.qwert.live ? `<br><b>Title:</b> ${esc(d.qwert.title || 'Unknown')}<br><b>Category:</b> ${esc(d.qwert.category || 'Unknown')}<br>${streamTiming}` : '';

    $('bStatus').textContent = d.bot.online ? 'ONLINE' : 'OFFLINE';
    $('bStatus').className = `value ${d.bot.online ? 'good' : 'bad'}`;
    // Keep Bot Status identical in mod and read-only views. Recap details live in AI Recap.
    $('bDetail').textContent = '';

    const recapUi = deriveRecapPresentation(d);
    $('recapState').textContent = recapUi.state;
    $('recapState').className = `value ${recapUi.good ? 'good' : 'warn'}`;
    $('recapLogging').textContent = recapUi.collection;
    $('recapLogging').className = `value ${recapUi.collection === 'ACTIVE' ? 'good' : 'warn'}`;
    $('recapNext').textContent = recapUi.next;
    $('recapReliabilityNotice').textContent = recapUi.notice;
    const recapEventCount = Number(d.bot.twitchEventsInWindow || 0);
    $('recapWindow').textContent = `${d.bot.messagesInWindow || 0} msg / ${recapEventCount} recap event${recapEventCount === 1 ? '' : 's'}`;

    $('dbStatusLabel').textContent = 'Database Status';
    $('dbStatus').textContent = d.database.connected ? 'CONNECTED' : 'OFFLINE';
    $('dbStatus').className = `value ${d.database.connected ? 'good' : 'bad'}`;
    $('dbDetail').textContent = loggedIn
      ? (d.database.connected ? 'Ready' : 'Check database connection')
      : '';

    const singleAccountMode = Boolean(d.oauth.singleAccountMode);
    const botMissing = d.oauth.botMissingScopes || [];
    const broadcaster = d.oauth.broadcaster || {};
    const broadcasterMissing = broadcaster.missingScopes || [];
    const botReady = Boolean(d.oauth.stored && botMissing.length === 0);
    const broadcasterReady = Boolean(broadcaster.stored && broadcasterMissing.length === 0);
    const chatReady = Boolean(d.oauth.chatApiReady);
    $('chatApiStatusLabel').textContent = loggedIn ? 'Twitch Chat API / Bot Badge' : 'Chat Connection';
    $('chatApiStatusBox').textContent = loggedIn
      ? (chatReady ? (singleAccountMode ? 'CHAT READY' : 'BOT BADGE READY') : 'NOT READY')
      : (chatReady ? (singleAccountMode ? 'CONNECTED' : 'CONNECTED AS CHATBOT') : 'NOT CONNECTED');
    $('chatApiStatusBox').className = `value ${chatReady ? 'good' : 'warn'}`;
    $('chatApiDetail').textContent = loggedIn
      ? (chatReady
        ? singleAccountMode
          ? 'Outgoing messages use the broadcaster account as the sender; Twitch does not show the Chat Bot badge for the channel broadcaster.'
          : 'Outgoing bot messages use Twitch Send Chat Message API + App Access Token.'
        : (!botReady || !broadcasterReady
          ? singleAccountMode ? 'Complete the combined OAuth grant in Diagnostics → Twitch OAuth.' : 'Complete both OAuth grants in Diagnostics → Twitch OAuth.'
          : 'OAuth grants are present, but Twitch Chat API is not ready. Check Diagnostics.'))
      : '';

    if (loggedIn) {
      $('pauseBtn').disabled = recapUi.disabled.pause;
      $('resumeBtn').disabled = recapUi.disabled.resume;
      $('stopRecapSystemBtn').disabled = recapUi.disabled.stop;
      $('clearRecapWindowBtn').disabled = recapUi.disabled.clear;
      $('storedBtn').disabled = Boolean(recapUi.disabled.preview);
      void reliability.refresh();
      oauth.updateStatus(d);
    }
  } catch (_) {
    const botDetailEl = $('bDetail');
    if (botDetailEl) botDetailEl.textContent = '';
    $('recapState').textContent = 'STATUS UNAVAILABLE';
    $('recapReliabilityNotice').textContent = 'Cannot confirm the current bot state. Refresh before using controls.';
    for (const id of ['pauseBtn', 'resumeBtn', 'stopRecapSystemBtn', 'clearRecapWindowBtn', 'storedBtn']) $(id).disabled = true;
  } finally {
    statusLoading = false;
    if (statusPending) { statusPending = false; void status(); }
  }
}


const NATIVE_RESPONSE_FIELDS = {
  commands: [
    ['response', 'Response', 'Variable: $(user)']
  ],
  last: [
    ['response', 'Clip Response Format', 'Used when !last points to a stored Twitch clip. Variables: $(user), $(clipurl), $(cliptitle)'],
    ['cooldown', 'Cooldown', 'Variables: $(user), $(remaining)'],
    ['empty', 'No Saved Clip', 'Variable: $(user)'],
    ['error', 'Error', 'Variable: $(user)']
  ],
  vipinfo: [
    ['none', 'No VIP', 'Used when Twitch confirms that the viewer has no VIP. Leave blank to silence this reply.'],
    ['temporary', 'Temporary VIP', 'A timed VIP benefit. $(remaining) gives the time left and $(expires_at) gives its expiry. Leave blank to silence this reply.'],
    ['stream_session', 'Stream Session VIP', 'VIP for its qualifying stream session. The stream end time is not known in advance. Leave blank to silence this reply.'],
    ['permanent', 'Permanent VIP', 'VIP with no automatic expiry. Leave blank to silence this reply.'],
    ['booster', 'Booster VIP', 'VIP while the linked Discord server boost qualifies. The boost end time is not known in advance. Leave blank to silence this reply.'],
    ['unavailable', 'Status Unavailable', 'Used when the bot cannot reliably confirm the viewer’s current VIP status or type. Leave blank to silence this reply.']
  ],
  setlast: [
    ['success', 'Success (blank = silent)', 'Variables: $(user), $(clipurl), $(cliptitle)'],
    ['fail', 'Fail Response', 'Variable: $(user)'],
    ['cooldown', 'Cooldown', 'Variables: $(user), $(remaining)']
  ],
  textlast: [
    ['success', 'Text Fallback', 'Variables: $(user), $(date), $(timestamp), $(category)'],
    ['cooldown', 'Cooldown', 'Variables: $(user), $(remaining)'],
    ['busy', 'Already Processing', 'Variable: $(user)'],
    ['offline', 'Stream Offline', 'Variable: $(user)'],
    ['wrongCategory', 'Wrong Pokémon Category', 'Variables: $(user), $(category)'],
    ['timingError', 'Missing Stream Start Time', 'Variable: $(user)'],
    ['apiError', 'Twitch API / Timing Error', 'Variables: $(user), $(error), $(status)']
  ],
  cliplast: [
    ['success', 'Success (blank = silent)', 'Variables: $(user), $(clipurl), $(cliptitle)'],
    ['cooldown', 'Cooldown', 'Variables: $(user), $(remaining)'],
    ['busy', 'Already Processing', 'Variable: $(user)'],
    ['offline', 'Stream Offline', 'Variable: $(user)'],
    ['wrongCategory', 'Wrong Pokémon Category', 'Variables: $(user), $(category)'],
    ['invalidArguments', 'Invalid Duration / Arguments', 'Variables: $(user), $(error)'],
    ['clipsDisabled', 'Clipping Disabled', 'Variables: $(user), $(error), $(status)'],
    ['clipsRestricted', 'Clipping Restricted', 'Variables: $(user), $(error), $(status)'],
    ['twitchCategoryNotClippable', 'Twitch Category Not Clippable', 'Variables: $(user), $(category), $(error), $(status)'],
    ['titleRejected', 'Clip Title Rejected', 'Variables: $(user), $(error), $(status)'],
    ['authError', 'Twitch Auth / Scope Error', 'Variables: $(user), $(error), $(status)'],
    ['rateLimited', 'Twitch Rate Limit', 'Variables: $(user), $(error), $(status)'],
    ['apiError', 'Twitch API / Network Error', 'Variables: $(user), $(error), $(status)'],
    ['unpublished', 'Accepted But Not Published', 'Variables: $(user), $(error)'],
    ['saveError', 'Clip Created But !last Save Failed', 'Variables: $(user), $(clipurl), $(cliptitle), $(error)'],
    ['fail', 'Unknown Failure', 'Variables: $(user), $(error), $(status)']
  ],
  clip: [
    ['success', 'Success (blank = silent)', 'Variables: $(user), $(clipurl), $(cliptitle)'],
    ['fail', 'Fail Response', 'Variable: $(user)'],
    ['cooldown', 'Cooldown', 'Variables: $(user), $(remaining)']
  ],
  recap: [
    ['cooldown', 'Cooldown', 'Variables: $(user), $(remaining)'],
    ['offline', 'Offline', 'Variable: $(user)'],
    ['paused', 'Paused', 'Variable: $(user)'],
    ['generating', 'Generating', 'Variable: $(user)'],
    ['eta', 'Next Recap ETA', 'Variables: $(user), $(remaining)']
  ],
  startrecap: [
    ['offline', 'Offline', 'Variable: $(user)'],
    ['alreadyRunning', 'Already Running', 'Variable: $(user)'],
    ['success', 'Resumed', 'Variables: $(user), $(remaining)']
  ],
  stoprecap: [
    ['offline', 'Offline', 'Variable: $(user)'],
    ['alreadyPaused', 'Already Paused', 'Variable: $(user)'],
    ['generating', 'Generating', 'Variable: $(user)'],
    ['success', 'Paused', 'Variables: $(user), $(messages), $(remaining)']
  ],
  optout: [
    ['success', 'Opted Out', 'Variable: $(user)'],
    ['error', 'Error', 'Variable: $(user)']
  ],
  optin: [
    ['reactivated', 'Profile Reactivated', 'Variable: $(user)'],
    ['fresh', 'Fresh Profile', 'Variable: $(user)'],
    ['error', 'Error', 'Variable: $(user)']
  ]
};
const NATIVE_SETTING_DEFAULTS = {
  clip: { defaultDuration: 45 },
  cliplast: { defaultDuration: 45, allowedUsernames: [] }
};
const NATIVE_SETTING_FIELDS = {
  clip: [
    ['defaultDuration', 'Default Duration', 'Used when duration is omitted.', 'number']
  ],
  cliplast: [
    ['defaultDuration', 'Default Duration', 'Used when duration is omitted.', 'number'],
    ['allowedUsernames', 'Allowed Usernames', 'Up to 100 Twitch usernames, one per line. @ is optional; names are matched case-insensitively. These users may run only !cliplast and still share its normal cooldown.', 'textarea']
  ]
};
let nativeResponses = null;
let nativeResponseDefaults = null;
let nativeClipSettings = null;
let nativeLastClip = null;
let nativeLastText = null;
let nativeClipCooldowns = null;
let editingNativeCommand = null;
let nativeResponseMaxLength = 450;

async function loadNativeResponses() {
  const d = await postJson('/native-commands/responses/get', {});
  if (!d.success) throw new Error(d.error || 'Could not load native command responses.');
  nativeResponses = d.responses || {};
  nativeResponseDefaults = d.defaults || {};
  nativeClipSettings = d.clipSettings || nativeClipSettings || {};
  nativeLastClip = d.lastClip || null;
  nativeLastText = d.lastText || null;
  nativeClipCooldowns = d.clipCooldowns || nativeClipCooldowns || {};
  nativeResponseMaxLength = Number(d.maxLength || 450);
}

function renderNativeResponseFields(command) {
  const responseFields = (NATIVE_RESPONSE_FIELDS[command] || []).map(([key, label, help]) => {
    const value = nativeResponses?.[command]?.[key] ?? '';
    const fieldId = `nativeResponse-${command}-${key}`;
    return `<div class="native-response-field"><label class="prompt-label" for="${esc(fieldId)}">${esc(label)}</label><textarea id="${esc(fieldId)}" data-native-response-key="${esc(key)}" maxlength="${nativeResponseMaxLength}" aria-describedby="${esc(fieldId)}-help">${esc(value)}</textarea><div id="${esc(fieldId)}-help" class="detail">${esc(help)}</div></div>`;
  });

  const settingFields = (NATIVE_SETTING_FIELDS[command] || []).map(([key, label, help, type]) => {
    const rawValue = nativeClipSettings?.[command]?.[key] ?? '';
    if (type === 'textarea') {
      const value = Array.isArray(rawValue) ? rawValue.join('\n') : String(rawValue || '');
      return `<div class="native-response-field"><label class="prompt-label">${esc(label)}</label><textarea data-native-setting-key="${esc(key)}" data-native-setting-type="textarea" rows="6" placeholder="username_one\nusername_two">${esc(value)}</textarea><div class="detail">${esc(help)}</div></div>`;
    }
    const attrs = type === 'number' ? ' min="5" max="60" step="1"' : '';
    return `<div class="native-response-field"><label class="prompt-label">${esc(label)}</label><input data-native-setting-key="${esc(key)}" data-native-setting-type="${esc(type)}" type="${type}" value="${esc(rawValue)}"${attrs}><div class="detail">${esc(help)}</div></div>`;
  });

  const info = [];
  const introduction = [];
  if (command === 'vipinfo') {
    introduction.push(`<div class="native-response-field"><div class="detail"><b>Everyone:</b> <code>!vipinfo</code> checks the invoking viewer’s own VIP in this Twitch channel.</div><div class="detail"><b>Cooldown:</b> 5 seconds globally, shared by all viewers, moderators, and command aliases. Requests during the cooldown are silently skipped. This cooldown is fixed.</div><div class="detail">Choose the reply for each VIP type. Leave a response blank to silence that type. Each response must be a single line, up to ${nativeResponseMaxLength} characters.</div></div>`);
    introduction.push('<div class="native-response-field"><div class="prompt-label">Available Variables</div><div class="detail"><code>$(user)</code> — viewer name; <code>$(vip_type)</code> — VIP type; <code>$(remaining)</code> — time left or the condition that ends the benefit; <code>$(expires_at)</code> — expiry when one is known (UTC); <code>$(benefits)</code> — all applicable VIP types, including overlapping sources; <code>$(status)</code> — current VIP status; <code>$(detail)</code> — overlapping benefits and any status clarification.</div><div class="detail">Permanent VIP has no automatic expiry. Stream Session VIP lasts for its stream. Booster VIP lasts while the linked Discord boost qualifies; a confirmed removal grace period may show time left. When benefits overlap, the reply uses Permanent VIP first, then an active Temporary or Stream Session benefit, then Booster VIP. Keep <code>$(detail)</code> in your reply to explain the other benefits and any pending or uncertain status.</div></div>');
  }
  if (command === 'last' || command === 'setlast' || command === 'cliplast' || command === 'textlast') {
    const current = nativeLastText?.message
      ? esc(nativeLastText.message)
      : nativeLastClip?.url
        ? `<a href="${esc(nativeLastClip.url)}" target="_blank" rel="noopener noreferrer">${esc(nativeLastClip.url)}</a>`
        : 'None saved yet.';
    const currentRecord = nativeLastText?.message ? nativeLastText : nativeLastClip?.url ? nativeLastClip : null;
    const sourceLabels = { cliplast: '!cliplast', setlast: '!setlast', textlast: '!textlast', webui: 'WebUI manual override' };
    const source = currentRecord?.source ? (sourceLabels[currentRecord.source] || currentRecord.source) : '';
    const when = currentRecord?.setAt ? new Date(currentRecord.setAt).toLocaleString() : '';
    const meta = source || when ? `<div class="detail">Source: ${esc(source || 'Unknown')}${when ? ` | Set: ${esc(when)}` : ''}</div>` : '';
    info.push(`<div class="native-response-field native-current-clip"><label class="prompt-label">Current Stored !last</label><div class="detail">${current}</div>${meta}</div>`);
  }
  if (command === 'last') {
    const editable = nativeLastText?.message ? nativeLastText.message : '';
    info.push(`<div class="native-response-field native-manual-last"><label class="prompt-label" for="nativeManualLastValue">Manual !last Override (WebUI only)</label><textarea id="nativeManualLastValue" data-native-manual-last maxlength="${nativeResponseMaxLength}" placeholder="Type the exact text !last should return.">${esc(editable)}</textarea><div class="detail">This directly replaces the stored !last value with text and clears the currently stored clip. It can only be changed here in the authenticated WebUI; no chat command accepts arbitrary manual text.</div><div class="custom-editor-actions"><button type="button" data-save-manual-last>Set Current !last</button></div></div>`);
  }
  if (command === 'last' && nativeClipCooldowns?.lastSeconds != null) {
    info.push(`<div class="detail">Cooldown: ${esc(nativeClipCooldowns.lastSeconds)}s global.</div>`);
  }
  if (command === 'clip' && nativeClipCooldowns?.clipSeconds != null) {
    info.push(`<div class="detail">Cooldown: ${esc(nativeClipCooldowns.clipSeconds)}s global.</div>`);
  }
  if (command === 'setlast') {
    const seconds = nativeClipCooldowns?.setlastSeconds ?? 60;
    info.push(`<div class="detail">Cooldown: ${esc(seconds)}s shared with !cliplast and !textlast. Clip must be from an approved official Pokémon category.</div>`);
  }
  if (command === 'textlast') {
    const seconds = nativeClipCooldowns?.textlastSeconds ?? 60;
    info.push(`<div class="detail">Moderator-only. Saves a text fallback as the current !last. Cooldown: ${esc(seconds)}s shared with !setlast and !cliplast.</div>`);
    info.push(`<div class="detail">Date uses Canadian Pacific time (America/Vancouver). Stream timestamp is current live uptime minus 60 seconds, clamped at 00:00:00.</div>`);
  }
  if (command === 'cliplast') {
    const seconds = nativeClipCooldowns?.cliplastSeconds ?? 60;
    info.push(`<div class="detail">Broadcaster and moderators are always allowed. Configured usernames may also use !cliplast, but they still share the same ${esc(seconds)}s cooldown and busy lock with !setlast and !textlast. Shared Chat guest-origin users cannot use the allowlist.</div>`);
    info.push(`<div class="detail">Current live category must be an approved official Pokémon title.</div>`);
    info.push(`<div class="detail">Failure responses are selected by the exact failure stage. <b>Accepted But Not Published</b> is only used after Twitch accepts the create request and the follow-up API checks succeed but the clip never appears.</div>`);
  }
  if (command === 'clip' || command === 'cliplast') {
    info.push(`<div class="detail native-command-syntax"><code>!${esc(command)} [title]</code><br><code>!${esc(command)} [5–60s]</code><br><code>!${esc(command)} [5–60s] | [title]</code><br>A duration by itself uses automatic naming.</div>`);
  }

  $('nativeResponseFields').innerHTML = [...introduction, ...settingFields, ...responseFields, ...info].join('');
  $('nativeResponseVariableHelp').hidden = command === 'vipinfo';
  const manualSaveButton = $('nativeResponseFields').querySelector('[data-save-manual-last]');
  if (manualSaveButton) manualSaveButton.onclick = saveManualLastOverride;
}

async function saveManualLastOverride() {
  if (editingNativeCommand !== 'last') return;
  const field = $('nativeResponseFields').querySelector('[data-native-manual-last]');
  const message = String(field?.value || '').trim();
  if (!message) {
    $('nativeResponseMsg').textContent = 'Enter a manual !last response first.';
    return;
  }
  $('nativeResponseMsg').textContent = 'Updating stored !last...';
  const d = await postJson('/native-commands/last/manual', { message });
  if (!d.success) {
    $('nativeResponseMsg').textContent = d.error || 'Could not manually update !last.';
    return;
  }
  nativeLastClip = d.lastClip || null;
  nativeLastText = d.lastText || null;
  renderNativeResponseFields('last');
  $('nativeResponseMsg').textContent = 'Stored !last updated from WebUI.';
}

async function openNativeResponseDialog(command) {
  editingNativeCommand = command;
  $('nativeResponseMsg').textContent = 'Loading...';
  try { await loadNativeResponses(); }
  catch (err) { $('nativeResponseMsg').textContent = err.message; return; }
  $('nativeResponseDialogTitle').textContent = command === 'last' ? '!last Settings & Stored Value' : NATIVE_SETTING_FIELDS[command]?.length ? `!${command} Settings & Responses` : `!${command} Responses`;
  renderNativeResponseFields(command);
  $('nativeResponseMsg').textContent = '';
  const dialog = $('nativeResponseDialog');
  if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
}

function closeNativeResponseDialog() {
  const dialog = $('nativeResponseDialog');
  if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open');
}

async function saveNativeResponseDialog() {
  if (!editingNativeCommand) return;
  const commandResponses = { ...(nativeResponses?.[editingNativeCommand] || {}) };
  $('nativeResponseFields').querySelectorAll('[data-native-response-key]').forEach((field) => {
    commandResponses[field.dataset.nativeResponseKey] = field.value.trim();
  });
  nativeResponses = { ...(nativeResponses || {}), [editingNativeCommand]: commandResponses };
  const commandSettings = { ...(nativeClipSettings?.[editingNativeCommand] || {}) };
  $('nativeResponseFields').querySelectorAll('[data-native-setting-key]').forEach((field) => {
    const settingType = field.dataset.nativeSettingType || field.type;
    commandSettings[field.dataset.nativeSettingKey] = settingType === 'number' ? Number(field.value) : field.value.trim();
  });
  if (Object.keys(commandSettings).length) {
    nativeClipSettings = { ...(nativeClipSettings || {}), [editingNativeCommand]: commandSettings };
  }
  $('nativeResponseMsg').textContent = 'Saving...';
  const d = await postJson('/native-commands/responses/save', { responses: nativeResponses, clipSettings: nativeClipSettings });
  if (!d.success) { $('nativeResponseMsg').textContent = d.error || 'Could not save responses.'; return; }
  nativeResponses = d.responses || nativeResponses;
  nativeClipSettings = d.clipSettings || nativeClipSettings;
  renderNativeResponseFields(editingNativeCommand);
  $('nativeResponseMsg').textContent = 'Saved.';
}

function resetNativeResponseDialog() {
  if (!editingNativeCommand) return;
  if (nativeResponseDefaults?.[editingNativeCommand]) {
    nativeResponses = { ...(nativeResponses || {}), [editingNativeCommand]: JSON.parse(JSON.stringify(nativeResponseDefaults[editingNativeCommand])) };
  }
  if (NATIVE_SETTING_DEFAULTS[editingNativeCommand]) {
    nativeClipSettings = { ...(nativeClipSettings || {}), [editingNativeCommand]: JSON.parse(JSON.stringify(NATIVE_SETTING_DEFAULTS[editingNativeCommand])) };
  }
  renderNativeResponseFields(editingNativeCommand);
  $('nativeResponseMsg').textContent = 'Defaults loaded. Save to apply them.';
}

const USER_LEVEL_LABELS = { everyone: 'Everyone', subscriber: 'Subscriber', twitch_vip: 'VIP', moderator: 'Moderator', owner: 'Broadcaster' };
function normalizedUserLevel(value) {
  return Object.prototype.hasOwnProperty.call(USER_LEVEL_LABELS, value) ? value : 'everyone';
}
function userLevelBadgeHtml(value) {
  const level = normalizedUserLevel(value);
  return `<span class="user-level-badge user-level-${level}">${esc(USER_LEVEL_LABELS[level])}</span>`;
}

async function showAuthenticatedUi({ loadLore = true } = {}) {
  loggedIn = true;
  $('login').style.display = 'none';
  $('protected').style.display = 'block';
  $('logoutBtn').hidden = false;
  $('password').value = '';
  $('loginMsg').textContent = '';
  if (loadLore) await lore.loadMemory();
  await messaging.loadPrompt();
  await automation.loadSettings();
  await status();
  applyRequestedSection();
  // Load the Twitch embed only after the login overlay is gone and the dashboard layout is stable.
  requestAnimationFrame(() => requestAnimationFrame(ensureTwitchChatLoaded));
}

function showLogin(message = '') {
  loggedIn = false;
  renderLogs.onVisibilityChange(false);
  vips.onVisibilityChange(false);
  $('protected').style.display = 'none';
  $('logoutBtn').hidden = true;
  $('login').style.display = 'block';
  $('loginMsg').textContent = message;
  void status();
  setTimeout(() => $('password').focus(), 0);
}

async function doLogin() {
  const p = $('password').value;
  if (!p) return;
  const d = await postJson('/mod-login', { password: p });
  $('password').value = '';
  if (!d.success) {
    $('loginMsg').textContent = d.error;
    return;
  }
  await showAuthenticatedUi();
}

async function doLogout() {
  const d = await postJson('/mod-logout', {});
  if (!d.success) return;
  showLogin();
}

async function restoreSession() {
  try {
    const response = await fetch('/mod-session', { cache: 'no-store', credentials: 'same-origin' });
    const d = await response.json();
    if (d.authenticated) {
      await showAuthenticatedUi();
      return;
    }
  } catch (_) {}
  showLogin();
}

$('loginBtn').onclick = doLogin;
$('logoutBtn').onclick = doLogout;
$('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doLogin(); } });
window.addEventListener('dashboard-auth-expired', () => showLogin('MOD session expired. Please log in again.'));
$('chatToggle').onclick = () => setChatOpen(!$('chatSidebar').classList.contains('open'));
setChatOpen(false);

async function recapAction(action) {
  const d = await postJson('/recap-control', { action });
  $('recapMsg').textContent = d.message || d.error;
  status();
}
$('pauseBtn').onclick = () => recapAction('pause-generation');
$('resumeBtn').onclick = () => recapAction('start');
$('stopRecapSystemBtn').onclick = async () => {
  const confirmed = window.confirm(
    'STOP RECAP SYSTEM?\n\nThis freezes the recap subsystem: automatic generation and chat/event collection will both pause, active recap Gemini work will be cancelled, and the current window will be PRESERVED.\n\nTagged Questions, timers, EventSub reactions, and normal bot operation are not stopped.'
  );
  if (!confirmed) return;
  $('stopRecapSystemBtn').disabled = true;
  $('recapMsg').textContent = 'Stopping recap system and preserving current window...';
  await recapAction('stop-system');
};
$('clearRecapWindowBtn').onclick = async () => {
  const confirmed = window.confirm(
    'CLEAR CURRENT RECAP WINDOW?\n\nThis permanently deletes all chat messages and Twitch events currently collected for the active recap window. Completed recap history and session memory are not deleted.\n\nGeneration/collection mode will otherwise stay as it is. If a recap is actively generating from this window, that generation will be cancelled so cleared content cannot still be sent.'
  );
  if (!confirmed) return;
  $('clearRecapWindowBtn').disabled = true;
  $('recapMsg').textContent = 'Clearing current recap window...';
  await recapAction('clear-window');
};


function selectCommandsView(view = 'commands', { load = true } = {}) {
  const commandsSelected = view === 'commands';
  const timersSelected = view === 'timers';
  const reactionsSelected = view === 'reactions';
  const nativeSelected = view === 'native';
  $('customCommandsView').classList.toggle('open', commandsSelected);
  $('timersView').classList.toggle('open', timersSelected);
  $('eventReactionsView').classList.toggle('open', reactionsSelected);
  $('nativeCommandsView').classList.toggle('open', nativeSelected);
  $('customCommandsViewTab').classList.toggle('active', commandsSelected);
  $('timersViewTab').classList.toggle('active', timersSelected);
  $('eventReactionsViewTab').classList.toggle('active', reactionsSelected);
  $('nativeCommandsViewTab').classList.toggle('active', nativeSelected);
  $('customCommandsViewTab').setAttribute('aria-selected', commandsSelected ? 'true' : 'false');
  $('timersViewTab').setAttribute('aria-selected', timersSelected ? 'true' : 'false');
  $('eventReactionsViewTab').setAttribute('aria-selected', reactionsSelected ? 'true' : 'false');
  $('nativeCommandsViewTab').setAttribute('aria-selected', nativeSelected ? 'true' : 'false');
  // Automation Spacing applies to Timers and EventSub Reactions. EventSub adds reaction timing context.
  $('automationSpacingCard').hidden = !(timersSelected || reactionsSelected);
  $('automationSpacingTitle').textContent = reactionsSelected ? 'Automation Spacing & Reaction Timing' : 'Automation Spacing';
  $('automationReactionTimingDetail').hidden = !reactionsSelected;
  if (load) {
    customCommands.onVisibilityChange(commandsSelected);
    timers.onVisibilityChange(timersSelected);
    eventSubReactions.onVisibilityChange(reactionsSelected);
  }
}
$('customCommandsViewTab').onclick = () => selectCommandsView('commands');
$('timersViewTab').onclick = () => selectCommandsView('timers');
$('eventReactionsViewTab').onclick = () => selectCommandsView('reactions');
$('nativeCommandsViewTab').onclick = () => selectCommandsView('native');
const nativeCommandUserLevelFilter = $('nativeCommandUserLevelFilter');
function applyNativeCommandUserLevelFilter() {
  const level = nativeCommandUserLevelFilter?.value || 'all';
  document.querySelectorAll('#nativeCommandList [data-native-command]').forEach((card) => {
    card.hidden = level !== 'all' && normalizedUserLevel(card.dataset.userLevel) !== level;
  });
}
if (nativeCommandUserLevelFilter) nativeCommandUserLevelFilter.onchange = applyNativeCommandUserLevelFilter;
applyNativeCommandUserLevelFilter();
document.querySelectorAll('.native-response-edit-btn').forEach((button) => {
  button.onclick = () => openNativeResponseDialog(button.closest('[data-native-command]')?.dataset.nativeCommand || '');
});
$('closeNativeResponseDialogBtn').onclick = closeNativeResponseDialog;
$('saveNativeResponseBtn').onclick = saveNativeResponseDialog;
$('resetNativeResponseBtn').onclick = resetNativeResponseDialog;
$('nativeResponseDialog').addEventListener('click', (event) => { if (event.target === $('nativeResponseDialog')) closeNativeResponseDialog(); });
selectCommandsView('commands', { load: false });

const twitchSections = {
  customCommandsTab: 'customCommandsPanel',
  messagingTab: 'messagingPanel',
  loreTab: 'lorePanel',
  vipTab: 'vipPanel'
};
const youtubeSections = {
  youtubeAutomationTab: 'youtubeAutomationPanel'
};
const diagnosticsSections = {
  diagnosticsHealthTab: 'renderLogsPanel',
  oauthTab: 'oauthPanel',
  youtubeOauthTab: 'youtubeOauthPanel'
};
const allSectionPanels = [...Object.values(twitchSections), ...Object.values(youtubeSections), ...Object.values(diagnosticsSections), 'generalSettingsPanel'];

function closeAllDashboardSections() {
  allSectionPanels.forEach((panelId) => $(panelId)?.classList.remove('open'));
  [...Object.keys(twitchSections), ...Object.keys(youtubeSections), ...Object.keys(diagnosticsSections)].forEach((tabId) => {
    $(tabId)?.classList.remove('active');
    $(tabId)?.setAttribute('aria-expanded', 'false');
    $(tabId)?.setAttribute('aria-selected', 'false');
  });
  customCommands.onVisibilityChange(false);
  timers.onVisibilityChange(false);
  eventSubReactions.onVisibilityChange(false);
  viewerProfiles.onVisibilityChange(false);
  renderLogs.onVisibilityChange(false);
  discordPresence.onVisibilityChange(false);
  streamLifecycle.onVisibilityChange(false);
  advancedFilters.onVisibilityChange(false);
  youtube.onAutomationVisibilityChange(false);
  youtube.onOauthVisibilityChange(false);
  youtube.onDiagnosticsVisibilityChange(false);
  vips.onVisibilityChange(false);
}

function openSubsection(tabId, group) {
  const map = group === 'youtube' ? youtubeSections : group === 'diagnostics' ? diagnosticsSections : twitchSections;
  const panelId = map[tabId];
  if (!panelId) return;
  closeAllDashboardSections();
  $(panelId).classList.add('open');
  $(tabId).classList.add('active');
  $(tabId).setAttribute('aria-expanded', 'true');
  $(tabId).setAttribute('aria-selected', 'true');
  if (panelId === 'customCommandsPanel') selectCommandsView('commands');
  if (panelId === 'lorePanel') lore.selectMemoryView('lore');
  if (panelId === 'youtubeAutomationPanel') youtube.onAutomationVisibilityChange(true);
  if (panelId === 'youtubeOauthPanel') youtube.onOauthVisibilityChange(true);
  if (panelId === 'oauthPanel') void status();
  if (panelId === 'vipPanel') vips.onVisibilityChange(true);
  if (panelId === 'renderLogsPanel') {
    renderLogs.onVisibilityChange(true);
    youtube.onDiagnosticsVisibilityChange(true);
  }
}

function showPlatform(platform, preferredTab = null) {
  for (const id of ['twitchTab', 'youtubeTab', 'generalTab', 'diagnosticsTab']) {
    $(id).classList.toggle('active', id === `${platform}Tab`);
    $(id).setAttribute('aria-selected', String(id === `${platform}Tab`));
  }
  $('twitchSubNav').hidden = platform !== 'twitch';
  $('youtubeSubNav').hidden = platform !== 'youtube';
  $('diagnosticsSubNav').hidden = platform !== 'diagnostics';
  closeAllDashboardSections();
  if (platform === 'twitch') openSubsection(preferredTab && twitchSections[preferredTab] ? preferredTab : 'customCommandsTab', 'twitch');
  else if (platform === 'youtube') openSubsection(preferredTab && youtubeSections[preferredTab] ? preferredTab : 'youtubeAutomationTab', 'youtube');
  else if (platform === 'general') {
    $('generalSettingsPanel').classList.add('open');
    discordPresence.onVisibilityChange(true);
    streamLifecycle.onVisibilityChange(true);
    advancedFilters.onVisibilityChange(true);
  } else if (platform === 'diagnostics') openSubsection(preferredTab && diagnosticsSections[preferredTab] ? preferredTab : 'diagnosticsHealthTab', 'diagnostics');
}

Object.keys(twitchSections).forEach((tabId) => { $(tabId).onclick = () => openSubsection(tabId, 'twitch'); });
Object.keys(youtubeSections).forEach((tabId) => { $(tabId).onclick = () => openSubsection(tabId, 'youtube'); });
Object.keys(diagnosticsSections).forEach((tabId) => { $(tabId).onclick = () => openSubsection(tabId, 'diagnostics'); });
$('twitchTab').onclick = () => showPlatform('twitch');
$('youtubeTab').onclick = () => showPlatform('youtube');
$('generalTab').onclick = () => showPlatform('general');
$('diagnosticsTab').onclick = () => showPlatform('diagnostics');

function applyRequestedSection() {
  if (!loggedIn) return;
  const query = new URLSearchParams(location.search);
  const youtubeConnected = query.get('youtube_oauth') === 'success';
  const requested = query.get('section');
  if (youtubeConnected || requested === 'youtube-oauth') showPlatform('diagnostics', 'youtubeOauthTab');
  else if (requested === 'twitch-oauth' || requested === 'oauth') showPlatform('diagnostics', 'oauthTab');
  else if (requested === 'vips') showPlatform('twitch', 'vipTab');
  else return;
  if (youtubeConnected) $('youtubeOauthMsg').textContent = 'YouTube OAuth connected successfully.';
  query.delete('youtube_oauth');
  query.delete('section');
  history.replaceState({}, '', `${location.pathname}${query.size ? `?${query}` : ''}${location.hash}`);
}
await restoreSession();
applyRequestedSection();
setInterval(status, 15000);
