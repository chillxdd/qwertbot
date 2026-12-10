const DURATION_UNITS = { minutes: 60, hours: 3600, days: 86400, weeks: 604800 };
const MAX_DURATION_SECONDS = 365 * 86400;
const VIP_TYPES = { temporary: 'Temporary VIP', stream_session: 'Stream Session VIP', permanent: 'Permanent VIP', booster: 'Booster VIP' };
const DEFAULT_REWARD_TITLES = { temporary: '7 Day VIP', stream_session: 'Stream Session VIP', permanent: 'Permanent VIP' };
const DEFAULT_REWARD_PROMPTS = {
  temporary: 'Temporary VIP access. Wait for your current VIP to expire before redeeming again. Attempts while VIP is active are refunded.',
  permanent: 'Permanent VIP with no automatic expiry. Redeem only when you have no active VIP. Attempts while VIP is active are refunded.',
  stream_session: 'VIP until this stream session ends. Brief disconnects keep the same session. Redeem only without an active VIP. Ineligible requests are refunded.'
};
const OLD_TEMPORARY_REWARD_PROMPT = 'Temporary VIP access. Repeat redemptions extend your remaining VIP time.';
const DEFAULT_RESPONSES = {
  enabled: true,
  success: '@{user}, you now have {vip_type} ({duration})!',
  alreadyTemporary: '@{user}, you had active Temporary VIP when this request was checked ({remaining} remaining then). Please wait for it to expire before redeeming VIP again. Your points were refunded.',
  alreadySession: '@{user}, you had Stream Session VIP when this request was checked. Please wait for that stream session to end before redeeming VIP again. Your points were refunded.',
  alreadyPermanent: '@{user}, you already had Permanent VIP when this request was checked. Your points were refunded.',
  failed: '@{user}, your VIP request could not be completed. Your points were refunded.',
  review: '@{user}, your VIP request needs moderator review. Its result has not been confirmed yet.',
  refundPending: '@{user}, your VIP request is awaiting refund confirmation. A moderator may need to review it.'
};
const RESPONSE_FIELDS = [
  ['success', 'vipResponseSuccess', 'VIP granted'],
  ['alreadyTemporary', 'vipResponseAlreadyTemporary', 'Already has Temporary VIP'],
  ['alreadySession', 'vipResponseAlreadySession', 'Already has Stream Session VIP'],
  ['alreadyPermanent', 'vipResponseAlreadyPermanent', 'Already has Permanent VIP'],
  ['failed', 'vipResponseFailed', 'Other failure, refunded'],
  ['review', 'vipResponseReview', 'Needs review'],
  ['refundPending', 'vipResponseRefundPending', 'Refund pending']
];
const RESPONSE_TOKENS = new Set(['user', 'display_name', 'reward', 'vip_type', 'duration', 'remaining', 'expires_at', 'points', 'reason']);
const RESPONSE_MAX_LENGTH = 500;
const BOOSTER_RESPONSE_TOKENS = new Set(['user', 'display_name', 'discord_user', 'server']);
const DEFAULT_BOOSTER_RESPONSES = { enabled: false, granted: '{user} now has VIP while boosting the Discord server. Thank you for the support!', removed: "{user}'s Booster VIP has ended." };
function cleanResponseText(value) {
  return String(value ?? '').replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
    .replace(/[\u0000-\u001F\u007F-\u009F]+/gu, ' ')
    .replace(/[\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '')
    .replace(/\s+/gu, ' ').trim();
}
function responseStartsCommand(value) { return /^(?:\/|\.[A-Za-z])/u.test(value); }
function sampleDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return 'duration unavailable';
  if (seconds === 0) return '0 seconds';
  const parts = [];
  let remaining = Math.floor(seconds);
  for (const [name, unit] of [['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]]) {
    const amount = Math.floor(remaining / unit);
    remaining %= unit;
    if (amount) parts.push(`${amount} ${name}${amount === 1 ? '' : 's'}`);
    if (parts.length === 2) break;
  }
  return parts.join(' ');
}
const REDEMPTION_LABELS = {
  pending: 'Pending', granting: 'Assigning VIP', review: 'Needs review',
  refund_pending: 'Refund pending', fulfill_pending: 'Fulfillment pending',
  fulfilled: 'Fulfilled', refunded: 'Refunded', canceled: 'Canceled', failed: 'Not granted',
  external_fulfilled: 'Fulfilled outside QwertBot'
};

export function initVipsSection({ $, esc, onOpenConnections }) {
  let state = null;
  let visible = false;
  let refreshTimer = null;
  let loading = null;
  let busy = false;
  let editingRewardId = null;
  let extendingUserId = null;
  let confirmingRedemptionId = null;
  let confirmingVerificationId = null;
  let activeView = 'members';
  let settingsDirty = false;
  let settingsLoaded = false;
  let responseSettingsDirty = false;
  let responseSettingsLoaded = false;
  let responseEditorTarget = 'shared';
  let responseEditorMode = 'override';
  let responseOverrideDraft = null;
  let boosterState = null;
  let boosterLoading = null;
  let boosterSettingsDirty = false;
  let boosterSettingsLoaded = false;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'your local time';

  function message(id, text = '', error = false) {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('bad', error);
  }

  function normalizeResponseTemplate(value, label, tokens = RESPONSE_TOKENS) {
    const normalized = cleanResponseText(value);
    if (Array.from(normalized).length > RESPONSE_MAX_LENGTH) throw new Error(`${label} must contain at most 500 characters.`);
    if (responseStartsCommand(normalized)) throw new Error(`${label} cannot start with a slash or dot command.`);
    const text = normalized.replace(/\{([^{}]*)\}/gu, (match, token) => {
      if (!tokens.has(token)) throw new Error(`${label} uses an unsupported token: ${match}`);
      return '';
    });
    if (/[{}]/.test(text)) throw new Error(`${label} contains an incomplete or unsupported token. Use the listed tokens in single braces.`);
    return normalized;
  }

  function responseField(id, scope = 'reward') {
    return $(scope === 'shared' ? id.replace(/^vipResponse/, 'vipSharedResponse') : id);
  }

  function rawResponses(scope = 'reward') {
    const result = { enabled: responseField('vipResponsesEnabled', scope).checked };
    for (const [key, id] of RESPONSE_FIELDS) result[key] = responseField(id, scope).value;
    return result;
  }

  function responsesPayload(scope = 'reward') {
    const result = rawResponses(scope);
    for (const [key, , label] of RESPONSE_FIELDS) result[key] = normalizeResponseTemplate(result[key], label);
    return result;
  }

  function defaultResponses() { return { ...DEFAULT_RESPONSES, ...(state?.responseDefaults || {}) }; }
  function sharedResponses() { return { ...defaultResponses(), ...(state?.settings?.responses || {}) }; }
  function responseMode(reward) { return reward?.responseMode === 'inherit' || !reward ? 'inherit' : 'override'; }
  function selectedResponseReward() { return (state?.rewards || []).find((item) => item.rewardId === responseEditorTarget); }

  function renderResponsePreview(scope = 'reward') {
    const field = (id) => responseField(id, scope);
    for (const [, id, label] of RESPONSE_FIELDS) {
      const count = Array.from(cleanResponseText(field(id).value)).length;
      field(`${id}Count`).textContent = `${count}/500`;
      field(`${id}Count`).classList.toggle('bad', count > RESPONSE_MAX_LENGTH);
      let error = '';
      try { normalizeResponseTemplate(field(id).value, label); } catch (err) { error = err.message; }
      field(id).setCustomValidity?.(error);
    }
    const [key, id, label] = RESPONSE_FIELDS.find(([key]) => key === field('vipResponsePreviewType').value) || RESPONSE_FIELDS[0];
    let template;
    try { template = normalizeResponseTemplate(field(id).value, label); }
    catch (err) {
      field('vipResponsePreview').textContent = err.message;
      field('vipResponsePreview').classList.add('bad');
      field('vipResponsePreviewDetail').textContent = 'Fix this template before saving. No message is sent by this preview.';
      return;
    }
    field('vipResponsePreview').classList.remove('bad');
    if (!(scope === 'shared' && responseEditorTarget === 'shared') && sharedResponses().enabled === false) {
      field('vipResponsePreview').textContent = 'All VIP redemption responses are turned off in Shared defaults.';
      field('vipResponsePreviewDetail').textContent = 'Custom responses stay saved but cannot bypass the shared master switch. No message would be sent.';
      return;
    }
    if (!field('vipResponsesEnabled').checked || !template) {
      field('vipResponsePreview').textContent = !field('vipResponsesEnabled').checked
        ? 'Chat responses are off.' : 'This outcome is silent because its response is blank.';
      field('vipResponsePreviewDetail').textContent = 'No message would be sent. Existing response text is kept when the overall switch is off.';
      return;
    }
    const reward = scope === 'shared' ? selectedResponseReward() : null;
    const type = scope === 'reward' ? $('vipRewardType').value : reward ? vipType(reward) : $('vipSharedResponseVipType').value;
    const permanent = type === 'permanent';
    const session = type === 'stream_session';
    const amount = scope === 'reward' ? Number($('vipRewardDurationAmount').value || 7) : Number(reward?.durationAmount || 7);
    const unit = scope === 'reward' ? $('vipRewardDurationUnit').value || 'days' : reward?.durationUnit || 'days';
    const reason = key === 'alreadyTemporary' ? 'You had active Temporary VIP when this request was checked.' : key === 'alreadyPermanent'
      ? 'You already had Permanent VIP when this request was checked.' : key === 'alreadySession' ? 'You had Stream Session VIP when this request was checked.'
        : key === 'review' ? 'The VIP result could not be confirmed and needs moderator review.'
          : key === 'refundPending' ? 'The Channel Point refund has not been confirmed yet.' : key === 'success' ? 'VIP assignment was confirmed.' : 'VIP assignment could not be completed.';
    const sample = {
      user: 'exampleviewer', display_name: 'ExampleViewer',
      reward: cleanResponseText(scope === 'reward' ? $('vipRewardTitle').value : reward?.title || DEFAULT_REWARD_TITLES[type]) || 'VIP reward',
      vip_type: VIP_TYPES[type] || VIP_TYPES.temporary,
      duration: permanent ? 'no automatic expiry' : session ? 'until this stream session ends' : sampleDuration(amount * DURATION_UNITS[unit]),
      remaining: key === 'alreadySession' ? 'until this stream session ends' : key === 'alreadyPermanent' ? 'time unavailable'
        : key === 'alreadyTemporary' ? '2 days 3 hours' : session ? 'until this stream session ends' : permanent ? 'time unavailable' : '2 days 3 hours',
      expires_at: key === 'alreadySession' ? 'stream end (after disconnect grace)' : key === 'alreadyPermanent' ? 'no automatic expiry'
        : key === 'alreadyTemporary' ? '2030-01-08 20:00:00 UTC' : permanent ? 'no automatic expiry' : session ? 'stream end (after disconnect grace)' : '2030-01-08 20:00:00 UTC',
      points: (Number(scope === 'reward' ? $('vipRewardCost').value : reward?.cost) || 10000).toLocaleString('en-US'), reason
    };
    const rendered = cleanResponseText(template.replace(/\{([^{}]*)\}/gu, (_, token) => sample[token]));
    if (!rendered || responseStartsCommand(rendered)) {
      field('vipResponsePreview').textContent = 'This sample would be silent because its rendered text is empty or starts with a command.';
      field('vipResponsePreviewDetail').textContent = 'Add ordinary message text before this token. No message is sent by this preview.';
      return;
    }
    const characters = Array.from(rendered);
    const preview = characters.length <= RESPONSE_MAX_LENGTH ? rendered : `${characters.slice(0, RESPONSE_MAX_LENGTH - 1).join('').trimEnd()}\u2026`;
    field('vipResponsePreview').textContent = preview;
    field('vipResponsePreviewDetail').textContent = `Sample only for @exampleviewer. No message is sent. ${Array.from(preview).length}/500 characters${characters.length > RESPONSE_MAX_LENGTH ? ' · Shortened to the chat limit.' : '.'} VIP type and duration describe the requested reward. Remaining time and expiry in existing-VIP rejections describe the blocking VIP.`;
  }

  function fillResponses(config, scope = 'reward') {
    const defaults = defaultResponses();
    responseField('vipResponsesEnabled', scope).checked = config?.enabled !== false;
    for (const [key, id] of RESPONSE_FIELDS) {
      responseField(id, scope).value = typeof config?.[key] === 'string' ? config[key] : defaults[key];
      responseField(id, scope).placeholder = defaults[key];
    }
    renderResponsePreview(scope);
  }

  function updateRewardResponseMode() {
    const inherited = $('vipRewardResponseMode').value === 'inherit';
    $('vipRewardCustomResponses').hidden = inherited;
    const config = sharedResponses();
    $('vipRewardResponseSummary').textContent = inherited
      ? `Uses shared responses (${config.enabled ? 'on' : 'off'}). Configure them in Responses & Settings. Saved custom text stays available if you switch back.`
      : `Only this reward uses these custom responses. You can also edit them from Responses & Settings.${config.enabled === false ? ' All VIP responses are currently muted by the shared master switch.' : ''}`;
    for (const [, id] of RESPONSE_FIELDS) $(id).disabled = inherited || busy;
    $('vipResponsesEnabled').disabled = inherited || busy;
  }

  function loadResponses(reward) {
    const saved = reward?.responses;
    $('vipRewardResponseMode').value = responseMode(reward);
    const custom = saved || (reward ? { ...defaultResponses(), enabled: false } : sharedResponses());
    $('vipResponsePreviewType').value = 'success';
    fillResponses(custom);
    updateRewardResponseMode();
  }

  function loadResponseSettings() {
    const reward = selectedResponseReward();
    const shared = responseEditorTarget === 'shared';
    responseEditorMode = shared ? 'override' : responseMode(reward);
    responseOverrideDraft = reward?.responses || { ...sharedResponses(), ...(reward && responseMode(reward) === 'override' ? { enabled: false } : {}) };
    $('vipSharedResponseMode').value = responseEditorMode;
    $('vipSharedResponseModeField').hidden = shared;
    $('vipSharedResponseVipTypeField').hidden = !shared;
    fillResponses(shared || responseEditorMode === 'inherit' ? sharedResponses() : responseOverrideDraft, 'shared');
    responseSettingsDirty = false;
    responseSettingsLoaded = true;
    updateResponseSettingsMode();
  }

  function updateResponseSettingsMode() {
    const shared = responseEditorTarget === 'shared';
    const inherited = !shared && $('vipSharedResponseMode').value === 'inherit';
    const unconfigured = !shared && selectedResponseReward()?.configured === false;
    $('vipResponseSettingsHelp').textContent = shared
      ? 'Shared templates apply to new requests for rewards set to Use shared responses. This master switch turns all VIP redemption messages on or off, including custom responses. Blank templates silence their outcome.'
      : inherited ? 'This reward uses the saved shared responses shown below. Choose Custom responses to edit only this reward. Its saved custom text is kept.'
        : 'Custom responses apply only to this reward. Saving here does not change its title, cost, VIP type, or other reward settings.';
    if (unconfigured) $('vipResponseSettingsHelp').textContent = 'Configure this reward’s VIP settings in Channel Point Rewards first. Its response settings will then be available here.';
    $('vipSharedResponsesEnabledLabel').textContent = shared ? 'Enable VIP redemption responses' : 'Send responses for this reward';
    $('vipResponseMasterNotice').hidden = shared || sharedResponses().enabled !== false;
    for (const [, id] of RESPONSE_FIELDS) responseField(id, 'shared').disabled = inherited || unconfigured || busy;
    $('vipSharedResponsesEnabled').disabled = inherited || unconfigured || busy;
    $('vipSaveResponsesBtn').textContent = shared ? 'Save Shared Responses' : 'Save Reward Responses';
  }

  function renderSettings() {
    if (!settingsLoaded || !settingsDirty) {
      $('vipReconnectGraceMinutes').value = state?.settings?.reconnectGraceMinutes ?? 5;
      settingsLoaded = true;
    }
    const rewards = state?.rewards || [];
    $('vipResponseTarget').innerHTML = '<option value="shared">Shared defaults</option>'
      + rewards.map((item) => `<option value="${esc(item.rewardId)}">${esc(item.title || 'Untitled reward')} — ${responseMode(item) === 'inherit' ? 'shared' : 'custom'}</option>`).join('');
    if (responseEditorTarget !== 'shared' && !selectedResponseReward()) {
      if (!responseSettingsDirty) responseEditorTarget = 'shared';
      else $('vipResponseTarget').innerHTML += `<option value="${esc(responseEditorTarget)}">Unavailable reward · unsaved edits</option>`;
    }
    $('vipResponseTarget').value = responseEditorTarget;
    if (!responseSettingsLoaded || !responseSettingsDirty) loadResponseSettings();
    else renderResponsePreview('shared');
    if ($('vipRewardDialog').open) renderResponsePreview();
    $('vipSettingsUnsaved').textContent = settingsDirty ? 'Unsaved settings' : '';
    $('vipResponsesUnsaved').textContent = responseSettingsDirty ? 'Unsaved responses' : '';
  }

  function boosterResponsesPayload() {
    return { enabled: $('vipBoosterResponsesEnabled').checked,
      granted: normalizeResponseTemplate($('vipBoosterResponseGranted').value, 'Booster grant response', BOOSTER_RESPONSE_TOKENS),
      removed: normalizeResponseTemplate($('vipBoosterResponseRemoved').value, 'Booster removal response', BOOSTER_RESPONSE_TOKENS) };
  }

  function renderBoosterPreview() {
    for (const [id, label] of [['vipBoosterResponseGranted', 'Booster grant response'], ['vipBoosterResponseRemoved', 'Booster removal response']]) {
      const count = Array.from(cleanResponseText($(id).value)).length;
      $(`${id}Count`).textContent = `${count}/500`;
      $(`${id}Count`).classList.toggle('bad', count > RESPONSE_MAX_LENGTH);
      let error = '';
      try { normalizeResponseTemplate($(id).value, label, BOOSTER_RESPONSE_TOKENS); } catch (err) { error = err.message; }
      $(id).setCustomValidity?.(error);
    }
    const masterOff = sharedResponses().enabled === false;
    $('vipBoosterMasterNotice').hidden = !masterOff;
    $('vipBoosterResponsePreviewDetail').textContent = 'Sample only. No message is sent.';
    if (masterOff || !$('vipBoosterResponsesEnabled').checked) {
      $('vipBoosterResponsePreview').textContent = masterOff ? 'Booster responses are muted by the shared VIP response master switch.' : 'Booster chat responses are off.';
      return;
    }
    try {
      const key = $('vipBoosterResponsePreviewType').value === 'removed' ? 'removed' : 'granted';
      const template = boosterResponsesPayload()[key];
      if (!template) { $('vipBoosterResponsePreview').textContent = 'This outcome is silent because its response is blank.'; return; }
      const sample = { user: 'exampleviewer', display_name: 'ExampleViewer', discord_user: 'example.discord', server: boosterState?.connection?.guildName || 'Qwert’s Discord' };
      const rendered = cleanResponseText(template.replace(/\{([^{}]*)\}/gu, (_, token) => sample[token]));
      if (!rendered || responseStartsCommand(rendered)) { $('vipBoosterResponsePreview').textContent = 'This sample would be silent because its rendered text is empty or starts with a command.'; return; }
      const characters = Array.from(rendered);
      const preview = characters.length <= RESPONSE_MAX_LENGTH ? rendered : `${characters.slice(0, RESPONSE_MAX_LENGTH - 1).join('').trimEnd()}…`;
      $('vipBoosterResponsePreview').textContent = preview;
      $('vipBoosterResponsePreviewDetail').textContent = `Sample only. No message is sent. ${Array.from(preview).length}/500 characters${characters.length > RESPONSE_MAX_LENGTH ? ' · Shortened to the chat limit.' : '.'}`;
    } catch (err) { $('vipBoosterResponsePreview').textContent = err.message; }
  }

  function renderBoosterSettings() {
    if (!boosterState) return;
    if (!boosterSettingsLoaded || !boosterSettingsDirty) {
      const settings = boosterState.settings || {};
      const defaults = { ...DEFAULT_BOOSTER_RESPONSES, ...(boosterState.responseDefaults || {}) };
      const responses = { ...defaults, ...(settings.responses || {}) };
      $('vipBoosterEnabled').checked = settings.enabled === true;
      $('vipBoosterGuildId').value = settings.guildId || '';
      $('vipBoosterRemovalGrace').value = settings.removalGraceMinutes ?? 5;
      $('vipBoosterSyncInterval').value = settings.syncIntervalMinutes ?? 10;
      $('vipBoosterResponsesEnabled').checked = responses.enabled === true;
      $('vipBoosterResponseGranted').value = responses.granted;
      $('vipBoosterResponseRemoved').value = responses.removed;
      $('vipBoosterResponseGranted').placeholder = defaults.granted;
      $('vipBoosterResponseRemoved').placeholder = defaults.removed;
      boosterSettingsLoaded = true;
    }
    $('vipBoosterGuildId').required = $('vipBoosterEnabled').checked;
    $('vipBoosterSettingsUnsaved').textContent = boosterSettingsDirty ? 'Unsaved Booster settings' : '';
    renderBoosterPreview();
  }

  function renderBoosterMembers() {
    const query = $('vipBoosterSearch').value.trim().toLowerCase();
    const filter = $('vipBoosterMemberFilter').value;
    const labels = { active: 'Booster VIP active', covered: 'Covered by another VIP benefit', protected: 'Existing VIP preserved', pending: 'Waiting to sync', unknown: 'VIP status unknown', waiting_slot: 'Waiting for a VIP slot', paused: 'Auto-grants paused', inactive: 'No active Booster VIP', removal_pending: 'Removal pending', review: 'Needs review', disabled: 'Synchronization off' };
    const members = Array.isArray(boosterState?.members) ? boosterState.members : [];
    const filtered = members.filter((member) => {
      if (filter === 'boosting' && member.boosting !== true) return false;
      if (filter === 'attention' && !member.error && !['unknown', 'waiting_slot', 'pending', 'removal_pending', 'review'].includes(member.vipStatus)) return false;
      return !query || `${member.twitchUsername || ''} ${member.discordUsername || ''} ${member.discordUserId || ''} ${member.twitchUserId || ''}`.toLowerCase().includes(query);
    });
    $('vipBoosterMembersBody').innerHTML = filtered.map((member) => {
      const paused = member.manualPaused ?? member.paused === true;
      const actions = [];
      if (member.linkId && member.linked !== false) actions.push(button('booster-verify', member.linkId, 'Verify Status'));
      if (member.twitchUserId) actions.push(button('booster-pause', member.twitchUserId, paused ? 'Resume auto-grants' : 'Pause auto-grants'));
      if (member.linkId && member.linked !== false) actions.push(button('booster-unlink', member.linkId, 'Unlink', { danger: true }));
      const boost = member.boosting === true ? badge('Boosting', 'good') : member.boosting === false ? badge('Not boosting', 'neutral') : badge('Unknown', 'warn');
      const status = labels[member.vipStatus] || String(member.vipStatus || 'Not checked').replace(/_/g, ' ');
      const tone = member.error || ['pending', 'unknown', 'waiting_slot', 'removal_pending', 'review'].includes(member.vipStatus) ? 'warn' : ['active', 'covered'].includes(member.vipStatus) ? 'good' : 'neutral';
      const sources = Array.isArray(member.sourceLabels) ? member.sourceLabels.map((source) => typeof source === 'string' ? source : source?.label || '').filter(Boolean) : [];
      return `<tr><td><strong>${esc(member.twitchUsername || member.twitchUserId || 'Twitch account unavailable')}</strong><div class="detail">Discord: ${esc(member.discordUsername || member.discordUserId || 'Unknown')}</div>${member.discordUserId ? `<div class="detail">ID: ${esc(member.discordUserId)}</div>` : ''}${member.linked === false ? '<div class="detail warn">Unlinked · benefit cleanup pending</div>' : member.linkSource === 'manual' || member.source === 'manual' ? '<div class="detail">Moderator-verified link</div>' : ''}</td><td>${boost}</td><td>${badge(status, tone)}${paused ? '<div class="detail">Future Booster grants are paused for this viewer.</div>' : ''}${sources.length ? `<div class="detail">VIP benefits: ${esc(sources.join(' · '))}</div>` : ''}${member.removalDueAt ? `<div class="detail">Removal grace ends ${esc(date(member.removalDueAt))}. Other active VIP benefits remain.</div>` : ''}${member.error ? `<div class="detail bad">${esc(member.error)}</div>` : ''}</td><td>${esc(date(member.lastCheckedAt))}${member.boosting === null ? '<div class="detail warn">Boost eligibility is not confirmed.</div>' : ''}</td><td><div class="vip-row-actions">${actions.join('') || '<span class="detail">—</span>'}</div></td></tr>`;
    }).join('') || '<tr><td colspan="5" class="vip-empty">No linked members match this view. Viewers can link their accounts from the public page, or a moderator can add a verified link below.</td></tr>';
    const unlinked = Array.isArray(boosterState?.unlinkedBoosters) ? boosterState.unlinkedBoosters : [];
    $('vipBoosterUnlinkedList').innerHTML = unlinked.map((member) => `<div class="vip-booster-unlinked-row"><div><strong>${esc(member.discordUsername || member.discordUserId || 'Discord booster')}</strong><div class="detail">Discord ID: ${esc(member.discordUserId || 'Unknown')}</div></div>${member.discordUserId ? button('booster-prefill', member.discordUserId, 'Add link') : ''}</div>`).join('') || '<div class="detail">No unlinked boosters were reported in the latest check.</div>';
  }

  function renderBoosters() {
    if (!boosterState) return;
    const connection = boosterState.connection || {};
    const linking = boosterState.linking || {};
    const settings = boosterState.settings || {};
    $('vipBoosterConnectionStatus').textContent = connection.ready ? 'READY' : connection.botConnected ? 'SETUP NEEDED' : 'NOT CONNECTED';
    $('vipBoosterConnectionStatus').className = `value ${connection.ready ? 'good' : 'warn'}`;
    const intent = { requested: 'Member status updates requested', missing: 'Member status access is missing', disabled: 'Member status updates are disabled', unknown: 'Member status access is unknown' };
    $('vipBoosterConnectionDetail').textContent = [connection.guildName ? `Server: ${connection.guildName}` : connection.guildFound === false ? 'Configured server not found' : '', intent[connection.memberIntent] || '', connection.error || ''].filter(Boolean).join(' · ');
    $('vipBoosterLinkingStatus').textContent = linking.ready ? 'VIEWER LINKING READY' : 'VIEWER LINKING UNAVAILABLE';
    $('vipBoosterLinkingStatus').className = `value ${linking.ready ? 'good' : 'warn'}`;
    $('vipBoosterLinkingDetail').textContent = `Twitch sign-in: ${linking.twitchReady ? 'ready' : 'not configured'} · Discord sign-in: ${linking.discordReady ? 'ready' : 'not configured'}. Viewers link their own accounts at /link-accounts.`;
    $('vipBoosterGlobalStatus').textContent = settings.enabled === true
      ? connection.ready ? 'Booster VIP synchronization is enabled. The status below reflects the latest checks. Unknown or failed checks do not prove a boost ended.' : 'Booster VIP synchronization is enabled but the Discord connection needs attention. Existing eligibility is not treated as ended merely because a check failed.'
      : 'Booster VIP synchronization is off. Booster benefits end after the removal grace period; other VIP benefits remain.';
    if (boosterState.lastError) $('vipBoosterGlobalStatus').textContent += ` ${boosterState.lastError}`;
    $('vipBoosterUpdatedAt').textContent = `Last sync: ${date(boosterState.lastSyncAt)}. Fallback check interval: ${settings.syncIntervalMinutes ?? 10} minutes. Refreshing this view does not send chat messages.`;
    renderBoosterSettings();
    renderBoosterMembers();
    applyControls();
  }

  async function refreshBoosters({ announce = false } = {}) {
    if (boosterLoading) return boosterLoading;
    if (announce) message('vipBoosterMessage', 'Refreshing Booster VIP status...');
    boosterLoading = (async () => {
      try {
        boosterState = await request('/vips/boosters');
        renderBoosters();
        if (announce) message('vipBoosterMessage', 'Booster VIP status refreshed.');
      } catch (err) { message('vipBoosterMessage', err.message, true); throw err; }
      finally { boosterLoading = null; applyControls(); }
    })();
    applyControls();
    return boosterLoading;
  }

  async function reloadBoostersAndVips() {
    if (boosterLoading) await boosterLoading.catch(() => {});
    if (loading) await loading.catch(() => {});
    const results = await Promise.allSettled([refreshBoosters(), refresh()]);
    const rejected = results.find((result) => result.status === 'rejected');
    if (rejected) throw rejected.reason;
  }

  function descriptionNotice() {
    const legacy = $('vipRewardPrompt').value.trim() === OLD_TEMPORARY_REWARD_PROMPT;
    $('vipRewardDescriptionNotice').hidden = !legacy;
    $('vipRewardDescriptionNotice').textContent = legacy
      ? 'This saved description still promises extra time for repeat redemptions. VIP rewards now require no active VIP. Update the description before saving; your saved text has been preserved.' : '';
  }

  function date(value) {
    const parsed = value ? new Date(value) : null;
    return parsed && Number.isFinite(parsed.getTime()) ? parsed.toLocaleString() : '—';
  }

  function duration(item) {
    if (item.vipType === 'permanent') return 'No expiry';
    if (item.vipType === 'stream_session') return 'Until this stream session ends';
    if (item.vipType === 'booster') return 'While eligible Discord boosting continues';
    const amount = Number(item.durationAmount);
    const unit = item.durationUnit;
    if (!DURATION_UNITS[unit] || !Number.isFinite(amount)) return 'Not configured';
    return `${amount.toLocaleString()} ${amount === 1 ? unit.slice(0, -1) : unit}`;
  }

  function vipType(item) {
    return Object.hasOwn(VIP_TYPES, item?.vipType) ? item.vipType : 'temporary';
  }

  function permanentMember(item) {
    return vipType(item) === 'permanent' || item.permanent === true;
  }
  function hasBoosterBenefit(item) { return vipType(item) === 'booster' || (Array.isArray(item.activeSources) && item.activeSources.some((source) => source.type === 'booster')); }
  function nonPointsRequest(item) { return Boolean(item?.source && item.source !== 'redemption'); }

  function entitlement(item) {
    return `${VIP_TYPES[vipType(item)]} · ${duration(item)}`;
  }

  function recoveryMarkup(item) {
    const recovery = item.recovery || {};
    const vipLabels = { present: 'Yes', absent: 'No', unknown: 'Unknown' };
    const redemptionLabels = { UNFULFILLED: 'Awaiting fulfillment', FULFILLED: 'Fulfilled', CANCELED: 'Canceled / Refunded', UNKNOWN: 'Unknown', NOT_APPLICABLE: 'Manual request — no points' };
    const stale = recovery.checkedAt && recovery.stale === true;
    const sessionLabels = { live: 'Live', grace: 'Reconnect grace', ended: 'Ended', offline: 'Offline', unknown: 'Unknown' };
    const sessionEvidence = vipType(item) === 'stream_session' ? `<div class="vip-recovery-session"><span>Stream session eligibility</span><strong>${recovery.sessionEligible === true ? 'Confirmed for this request' : recovery.sessionStatus ? 'Not confirmed for this request' : 'Not verified yet'}</strong>${recovery.sessionStatus ? `<div class="detail">Current stream session: ${esc(sessionLabels[recovery.sessionStatus] || 'Unknown')}</div>` : ''}${recovery.sessionError ? `<div class="detail bad">${esc(recovery.sessionError)}</div>` : ''}</div>` : '';
    return `<div class="vip-recovery-evidence"><div><span>${stale ? 'Last verified VIP status' : 'Currently VIP on Twitch'}</span><strong>${esc(vipLabels[recovery.vipStatus] || 'Unknown')}</strong>${recovery.vipError ? `<div class="detail bad">${esc(recovery.vipError)}</div>` : ''}</div><div><span>${stale ? 'Last verified Twitch request' : 'Current Twitch request'}</span><strong>${esc(redemptionLabels[recovery.redemptionStatus] || 'Unknown')}</strong>${recovery.redemptionError ? `<div class="detail bad">${esc(recovery.redemptionError)}</div>` : ''}</div>${sessionEvidence}<div class="vip-recovery-checked">${recovery.checkedAt ? `Checked ${esc(date(recovery.checkedAt))}${stale ? ' · Verification expired. Check again before resolving.' : ''}` : 'Not verified yet. Use Verify Status to check Twitch.'}</div></div>${item.recoveryReason ? `<div class="detail vip-recovery-next">${esc(item.recoveryReason)}</div>` : ''}`;
  }

  function chatNoticeMarkup(item) {
    const notices = Array.isArray(item.responseNotices) ? item.responseNotices : [];
    if (!notices.length) return '';
    const labels = { pending: 'Pending delivery', sending: 'Sending', sent: 'Sent', unknown: 'Delivery unconfirmed', unknown_expired: 'Unconfirmed · delivery window closed', expired: 'Expired without sending', superseded: 'Later result available' };
    const outcomes = Object.fromEntries(RESPONSE_FIELDS.map(([key, , label]) => [key, label]));
    const rows = notices.map((notice) => `<div class="vip-chat-notice-row"><strong>${esc(outcomes[notice.outcome] || 'VIP response')} · ${esc(labels[notice.status] || notice.status || 'Unknown')}</strong>${notice.sentAt ? `<div class="detail">${esc(date(notice.sentAt))}</div>` : ''}${notice.lastError ? `<div class="detail warn">${esc(notice.lastError)}</div>` : ''}</div>`).join('');
    return `<details class="vip-chat-notices"><summary>Chat response delivery</summary>${rows}<div class="detail">Chat delivery is separate from the VIP and refund result above.</div></details>`;
  }

  function remaining(value) {
    const end = new Date(value).getTime();
    if (!Number.isFinite(end)) return '';
    const minutes = Math.ceil((end - Date.now()) / 60000);
    if (minutes <= 0) return 'Expiry due';
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const rest = minutes % 60;
    return days ? `${days}d ${hours}h remaining` : hours ? `${hours}h ${rest}m remaining` : `${rest}m remaining`;
  }

  function badge(text, tone = '') {
    return `<span class="vip-badge${tone ? ` vip-badge-${tone}` : ''}">${esc(text)}</span>`;
  }

  function viewer(item) {
    const username = item.username || item.userId || 'Unknown viewer';
    const display = item.displayName || username;
    return `<strong>${esc(display)}</strong>${display.toLowerCase() !== username.toLowerCase() ? `<div class="detail">@${esc(username)}</div>` : ''}`;
  }

  function button(action, id, label, { danger = false, disabled = false } = {}) {
    return `<button type="button" class="${danger ? 'danger' : 'secondary'}" data-vip-action="${esc(action)}" data-vip-id="${esc(id)}" data-vip-write${disabled || busy ? ' disabled' : ''}>${esc(label)}</button>`;
  }

  async function request(url, { method = 'GET', body } = {}) {
    let response;
    try {
      response = await fetch(url, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000)
      });
    } catch (err) {
      throw new Error(method === 'GET'
        ? 'Could not refresh VIP Manager. Check the connection and try Refresh.'
        : 'The result could not be confirmed. Refresh VIP Manager before trying this action again.');
    }
    let data;
    try { data = await response.json(); }
    catch (_) { throw new Error(`VIP Manager returned HTTP ${response.status}. Refresh to check the result.`); }
    if (response.status === 401 && !data.reauthorizationRequired) {
      window.dispatchEvent(new CustomEvent('dashboard-auth-expired', { detail: data }));
    }
    if (!response.ok || !data.success) throw new Error(data.error || `VIP Manager returned HTTP ${response.status}.`);
    return data;
  }

  function applyControls() {
    const auth = state?.authorization || {};
    $('vipCreateRewardBtn').disabled = busy || !auth.canManageRewards;
    $('vipFirstPresetBtn').disabled = busy || !auth.canManageRewards;
    $('vipGrantBtn').disabled = busy || !auth.canManageVips;
    $('vipSaveRewardBtn').disabled = busy || !auth.canManageRewards;
    $('vipSaveDurationBtn').disabled = busy || !auth.canManageVips;
    $('vipRefreshBtn').disabled = busy || Boolean(loading);
    $('vipCancelRewardBtn').disabled = busy;
    $('vipCloseRewardBtn').disabled = busy;
    $('vipCancelDurationBtn').disabled = busy;
    $('vipCloseDurationBtn').disabled = busy;
    $('vipCancelConfirmBtn').disabled = busy;
    $('vipCloseConfirmBtn').disabled = busy;
    $('vipSaveSettingsBtn').disabled = busy || !state;
    $('vipResetSettingsBtn').disabled = busy || !settingsDirty;
    $('vipReconnectGraceMinutes').disabled = busy;
    $('vipSaveResponsesBtn').disabled = busy || !state || (responseEditorTarget !== 'shared' && (!selectedResponseReward() || selectedResponseReward().configured === false));
    $('vipResetResponsesBtn').disabled = busy || !responseSettingsDirty;
    $('vipResponseTarget').disabled = busy;
    $('vipSharedResponseMode').disabled = busy;
    $('vipBoosterSyncBtn').disabled = busy || Boolean(boosterLoading) || !boosterState;
    $('vipBoosterSaveSettingsBtn').disabled = busy || !boosterState;
    $('vipBoosterResetSettingsBtn').disabled = busy || !boosterSettingsDirty;
    $('vipBoosterManualLinkBtn').disabled = busy || !boosterState?.settings?.guildId || !$('vipBoosterManualVerified').checked;
    for (const id of ['vipBoosterEnabled', 'vipBoosterGuildId', 'vipBoosterRemovalGrace', 'vipBoosterSyncInterval', 'vipBoosterResponsesEnabled', 'vipBoosterResponseGranted', 'vipBoosterResponseRemoved', 'vipBoosterManualDiscordId', 'vipBoosterManualTwitchUsername', 'vipBoosterManualVerified']) $(id).disabled = busy || !boosterState;
    updateRewardResponseMode();
    updateResponseSettingsMode();
    const confirming = (state?.redemptions || []).find((item) => item.redemptionId === confirmingRedemptionId);
    const canConfirm = confirming?.canConfirm && confirming?.recovery?.verificationId === confirmingVerificationId;
    $('vipConfirmBtn').disabled = busy || !$('vipConfirmOwnership').checked || !canConfirm
      || !auth.canManageVips || (!nonPointsRequest(confirming) && !auth.canManageRewards);
    document.querySelectorAll('#vipPanel [data-vip-write]').forEach((el) => {
      const action = el.dataset.vipAction || '';
      const allowed = action.startsWith('booster-') ? Boolean(boosterState)
        : ['edit-reward', 'pause-reward', 'reject-redemption'].includes(action) ? auth.canManageRewards
        : ['retry-redemption', 'confirm-redemption'].includes(action) ? auth.canManageRewards && auth.canManageVips
          : ['verify-redemption', 'verify-manual'].includes(action) ? auth.authorized || auth.stored
          : auth.canManageVips;
      el.disabled = busy || !allowed;
    });
  }

  function renderAuthorization() {
    const auth = state?.authorization || {};
    const status = $('vipConnectionStatus');
    status.textContent = auth.ready ? 'READY' : auth.stored ? 'PERMISSIONS NEEDED' : 'CONNECT BROADCASTER';
    status.className = `value ${auth.ready ? 'good' : 'warn'}`;
    const parts = [];
    if (auth.username) parts.push(`Broadcaster: ${auth.username}`);
    if (auth.ready) parts.push('VIP assignments and channel point rewards are connected.');
    else parts.push(auth.error || 'Authorize the broadcaster in Diagnostics to manage VIPs and refund failed redemptions.');
    if (auth.missingScopes?.length) parts.push(`Missing permissions: ${auth.missingScopes.join(', ')}`);
    $('vipConnectionDetail').textContent = parts.join(' · ');
    const errors = Array.isArray(state?.errors) ? state.errors : [];
    $('vipStateErrors').hidden = !errors.length;
    $('vipStateErrors').textContent = errors.map((item) => typeof item === 'string' ? item : item?.message || item?.error || 'A VIP status check failed.').join(' ');
  }

  function renderSession() {
    const session = state?.session || {};
    const status = session.status || 'offline';
    const labels = { live: 'LIVE SESSION', grace: 'RECONNECT GRACE', ended: 'SESSION ENDED', offline: 'OFFLINE' };
    $('vipSessionStatus').textContent = labels[status] || 'STATUS UNKNOWN';
    $('vipSessionStatus').className = `value ${status === 'live' ? 'good' : status === 'grace' ? 'warn' : ''}`;
    $('vipSessionDetail').textContent = status === 'live'
      ? `Session started ${date(session.startedAt)}. Stream Session VIPs last until this session ends.`
      : status === 'grace' ? `Offline since ${date(session.offlineAt)}. A reconnect before ${date(session.graceEndsAt)} keeps the same session and VIP quota.`
        : status === 'ended' ? `Last session ended ${date(session.endedAt || session.graceEndsAt)}. Session VIP removals are processed automatically.`
          : status === 'offline' ? 'Stream Session rewards become available when the next live session is confirmed.' : 'The current stream session could not be verified. Check the connection and refresh.';
    const grace = Number(state?.settings?.reconnectGraceMinutes ?? 5);
    $('vipSessionGraceDetail').textContent = `Disconnect grace: ${grace} ${grace === 1 ? 'minute' : 'minutes'}. Configure it in Responses & Settings.`;
  }

  function sessionExpiry(item) {
    if (item.sessionStatus === 'grace') return `Reconnect grace ends ${date(item.sessionGraceEndsAt)}`;
    if (item.sessionStatus === 'ended') return 'Session ended · Removal due';
    if (item.sessionStatus === 'live') return 'When this stream session ends';
    return 'Stream session end · Status pending';
  }

  function renderMembers() {
    const people = Array.isArray(state?.vips) ? state.vips : [];
    const query = $('vipSearch').value.trim().toLowerCase();
    const filter = $('vipMemberFilter').value;
    const filtered = people.filter((item) => {
      const type = permanentMember(item) ? 'permanent' : vipType(item);
      if (filter === 'booster' ? !hasBoosterBenefit(item) : filter !== 'all' && filter !== type) return false;
      return !query || `${item.username || ''} ${item.displayName || ''}`.toLowerCase().includes(query);
    });
    const rows = filtered.map((item) => {
      const permanent = permanentMember(item);
      const session = vipType(item) === 'stream_session';
      const booster = vipType(item) === 'booster';
      const status = permanent ? badge('Permanent VIP', 'neutral')
        : badge(item.status === 'active' ? VIP_TYPES[vipType(item)] : String(item.status || 'Managed').replace(/_/g, ' '), item.lastError ? 'warn' : 'good');
      const actions = [];
      if (item.canExtend) actions.push(button('extend', item.userId, 'Extend'));
      if (item.canMakePermanent) actions.push(button('permanent', item.userId, 'Make Permanent'));
      if (item.canRevoke) actions.push(button('revoke', item.userId, 'Revoke', { danger: true }));
      const permanentDetail = permanent ? `<div class="detail">${esc(item.originDetail || (item.origin === 'external' || item.managed === false ? 'No QwertBot grant record. No automatic expiry.' : 'No automatic expiry. Can be removed manually.'))}</div>` : '';
      const pendingRemoval = ['revoking', 'revoke_pending'].includes(item.status) ? '<div class="detail warn">Removal pending</div>' : '';
      const sources = Array.isArray(item.activeSources) ? item.activeSources : [];
      const sourceLabels = sources.length ? `<div class="vip-source-labels">${sources.map((source) => badge(source.label || VIP_TYPES[source.type] || 'Existing VIP benefit', 'neutral')).join(' ')}</div>` : '';
      const overlap = sources.length > 1 && !permanent ? '<div class="detail">Other active VIP access can keep this badge.</div>' : '';
      return `<tr><td>${viewer(item)}</td><td>${status}${sourceLabels}${permanentDetail}${pendingRemoval}${item.lastError ? `<div class="detail bad">${esc(item.lastError)}</div>` : ''}</td><td>${permanent ? 'No expiry' : booster ? 'While eligible Discord boosting continues' : session ? esc(sessionExpiry(item)) : `${esc(date(item.expiresAt))}<div class="detail">${esc(remaining(item.expiresAt))}</div>`}${overlap}</td><td><div class="vip-row-actions">${actions.join('') || '<span class="detail">Read-only</span>'}</div></td></tr>`;
    });
    $('vipMembersBody').innerHTML = rows.join('') || `<tr><td colspan="4" class="vip-empty">${query || filter !== 'all' ? 'No VIPs match this filter.' : 'No VIPs to show yet. Create a reward or grant VIP above.'}</td></tr>`;
    $('vipManagedCount').textContent = people.filter((item) => !permanentMember(item) && vipType(item) === 'temporary').length;
    $('vipSessionCount').textContent = people.filter((item) => vipType(item) === 'stream_session').length;
    $('vipPermanentCount').textContent = people.filter(permanentMember).length;
    $('vipBoosterCount').textContent = people.filter(hasBoosterBenefit).length;
  }

  function renderRewards() {
    const rewards = Array.isArray(state?.rewards) ? state.rewards : [];
    $('vipRewardList').innerHTML = rewards.map((item) => {
      const configured = item.configured !== false;
      const session = vipType(item) === 'stream_session';
      const manuallyPaused = item.manualPaused ?? Boolean(item.paused && !item.autoPausedReason);
      const autoPaused = Boolean(item.autoPausedReason);
      const live = configured && item.enabled !== false && !manuallyPaused && !autoPaused;
      const status = !configured ? 'Needs configuration' : item.enabled === false ? 'Disabled' : manuallyPaused ? 'Manually paused' : autoPaused ? 'Automatically paused' : 'Enabled';
      const limits = [];
      if (Number(item.globalCooldownSeconds) > 0) limits.push(`${Number(item.globalCooldownSeconds).toLocaleString()}s cooldown`);
      if (Number(item.maxPerStream) > 0 && !session) limits.push(`${Number(item.maxPerStream).toLocaleString()} per stream`);
      if (Number(item.maxPerUserPerStream) > 0) limits.push(`${Number(item.maxPerUserPerStream).toLocaleString()} per viewer per Twitch stream`);
      const repeatHelp = vipType(item) === 'permanent'
        ? 'Redeem only without an active VIP. Existing VIPs are refunded. Permanent VIP has no automatic expiry and can still be removed manually.'
        : session ? 'Lasts until this stream session ends after disconnect grace. Viewers with an active VIP are refunded.'
          : 'Viewers must wait for their current VIP to expire before redeeming another VIP reward. Attempts while VIP is active are refunded.';
      const effective = item.effectiveResponses || (responseMode(item) === 'inherit' ? sharedResponses() : item.responses);
      const responsesOn = sharedResponses().enabled !== false && effective?.enabled === true;
      const responseCount = RESPONSE_FIELDS.filter(([key]) => String(effective?.[key] || '').trim()).length;
      const responseSummary = configured ? `<div class="detail">Chat responses: ${responseMode(item) === 'inherit' ? 'Shared' : 'Custom'} · ${responsesOn ? `${responseCount} of ${RESPONSE_FIELDS.length} outcomes enabled` : 'Off'}</div>` : '';
      const quota = session && configured ? `<div class="detail">This session: ${esc(Number(item.sessionSuccessful || 0).toLocaleString())}${Number(item.maxPerStream) > 0 ? ` of ${esc(Number(item.maxPerStream).toLocaleString())}` : ''} successful VIPs${Number(item.maxPerStream) > 0 ? '' : ' · No session limit'}${Number(item.sessionReserved) > 0 ? ` · ${esc(Number(item.sessionReserved).toLocaleString())} reserved while requests resolve` : ''}</div>` : '';
      const autoReason = ['offline', 'not_live'].includes(item.autoPausedReason) ? 'Automatically paused while the stream is offline. It can resume when a live session is confirmed.'
        : ['session_limit', 'quota', 'session_full'].includes(item.autoPausedReason) ? 'Automatically paused because this session’s VIP quota is full or reserved by a request that is still resolving.'
          : autoPaused ? 'Automatically paused while session eligibility is checked.' : '';
      return `<article class="vip-reward-card"><div class="vip-reward-top"><div><div class="vip-reward-title"><strong>${esc(item.title || 'Untitled reward')}</strong>${badge(status, live ? 'good' : 'warn')}</div><div class="vip-reward-meta">${esc(Number(item.cost || 0).toLocaleString())} points · ${esc(configured ? entitlement(item) : 'VIP type not configured')}</div></div><div class="vip-row-actions">${button('edit-reward', item.rewardId, configured ? 'Edit' : 'Configure VIP')}${configured ? button('pause-reward', item.rewardId, manuallyPaused ? 'Remove manual pause' : 'Pause manually') : ''}</div></div>${item.prompt ? `<p class="detail">${esc(item.prompt)}</p>` : ''}${limits.length ? `<div class="detail">${esc(limits.join(' · '))}</div>` : ''}${!configured ? '<p class="detail warn">This reward belongs to QwertBot but has no VIP settings saved. Configure it before enabling VIP automation.</p>' : `<div class="detail">${esc(repeatHelp)}</div>`}${quota}${autoReason ? `<div class="detail warn">${esc(autoReason)}${manuallyPaused ? ' A manual pause is also active.' : ''}</div>` : ''}${responseSummary}${item.lastError ? `<div class="detail bad">${esc(item.lastError)}</div>` : ''}</article>`;
    }).join('') || '<div class="vip-empty">No QwertBot rewards yet. Create a VIP reward, or use the First! preset to review its settings before creating it.</div>';
  }

  function renderRedemptions() {
    const redemptions = Array.isArray(state?.redemptions) ? state.redemptions : [];
    const needsAttention = (item) => item.sessionQuotaHeld === true || ['review', 'refund_pending', 'fulfill_pending', 'external_fulfilled'].includes(item.status)
      || (!['fulfilled', 'refunded', 'canceled', 'failed'].includes(item.status) && Boolean(item.lastError));
    $('vipAttentionCount').textContent = redemptions.filter(needsAttention).length;
    const filtered = $('vipRedemptionFilter').value === 'attention' ? redemptions.filter(needsAttention) : redemptions;
    $('vipRedemptionsBody').innerHTML = filtered.map((item) => {
      const tone = needsAttention(item) ? 'warn' : ['fulfilled', 'refunded'].includes(item.status) ? 'good' : 'neutral';
      const actions = [];
      const manual = nonPointsRequest(item);
      if (item.canVerify) actions.push(button(manual ? 'verify-manual' : 'verify-redemption', item.redemptionId, 'Verify Status'));
      if (item.canConfirm) actions.push(button(manual ? 'confirm-manual' : 'confirm-redemption', item.redemptionId, manual ? 'Confirm VIP' : 'Confirm & Fulfill'));
      if (item.canRetry) actions.push(button(manual ? 'retry-manual' : 'retry-redemption', item.redemptionId, 'Retry'));
      if (item.canReject) actions.push(button(manual ? 'close-manual' : 'reject-redemption', item.redemptionId, manual ? 'Close Request' : 'Reject & Refund', { danger: true }));
      const showEvidence = item.canVerify || item.recovery?.checkedAt || needsAttention(item);
      const confirmation = item.confirmation?.confirmedAt ? `<div class="detail vip-confirmation-audit">Confirmed through authenticated WebUI · ${esc(date(item.confirmation.confirmedAt))}<br>Shared moderator session; individual moderator identity is not recorded.</div>` : '';
      return `<tr><td>${viewer(item)}<div class="detail">${esc(date(item.redeemedAt))}</div></td><td>${esc(item.rewardTitle || (item.source === 'booster' ? 'Discord Booster' : manual ? 'Manual VIP' : 'VIP reward'))}<div class="detail">${esc(entitlement(item))}</div></td><td class="vip-recovery-result">${badge(REDEMPTION_LABELS[item.status] || String(item.status || 'Unknown').replace(/_/g, ' '), tone)}${item.sessionQuotaHeld ? ` ${badge('Session quota held', 'warn')}` : ''}${item.lastError ? `<div class="detail bad">${esc(item.lastError)}</div>` : ''}${item.expiresAt && vipType(item) !== 'permanent' ? `<div class="detail">VIP expiry: ${esc(date(item.expiresAt))}</div>` : ''}${showEvidence ? recoveryMarkup(item) : ''}${confirmation}${chatNoticeMarkup(item)}</td><td><div class="vip-row-actions">${actions.join('') || '<span class="detail">—</span>'}</div></td></tr>`;
    }).join('') || `<tr><td colspan="4" class="vip-empty">${$('vipRedemptionFilter').value === 'attention' ? 'No redemptions need attention.' : 'Reward requests will appear here when viewers redeem a configured VIP reward.'}</td></tr>`;
  }

  function render() {
    renderAuthorization();
    renderSession();
    renderMembers();
    renderRewards();
    renderRedemptions();
    renderSettings();
    renderBoosters();
    if ($('vipDurationDialog').open && !extendingUserId) updateTypeFields('grant');
    if ($('vipConfirmDialog').open && confirmingRedemptionId) {
      const current = (state?.redemptions || []).find((item) => item.redemptionId === confirmingRedemptionId);
      if (current) $('vipConfirmEvidence').innerHTML = recoveryMarkup(current);
      else $('vipConfirmEvidence').textContent = 'This request is no longer in the current history. Close this dialog and check the refreshed list.';
    }
    $('vipUpdatedAt').textContent = `Updated ${date(state?.updatedAt || new Date())}. Refreshes every 30 seconds while open.`;
    applyControls();
  }

  async function refresh({ announce = false } = {}) {
    if (loading) return loading;
    if (announce) message('vipMessage', 'Refreshing...');
    loading = (async () => {
      try {
        const data = await request('/vips/state');
        state = data.state;
        render();
        if (announce) message('vipMessage', 'VIP Manager refreshed.');
      } catch (err) {
        message('vipMessage', err.message, true);
        $('vipUpdatedAt').textContent = 'Refresh failed. The displayed information may be out of date.';
        throw err;
      } finally {
        loading = null;
        applyControls();
      }
    })();
    applyControls();
    return loading;
  }

  function openDialog(id) {
    const dialog = $(id);
    dialog.classList.add('open');
    if (typeof dialog.showModal === 'function') { if (!dialog.open) dialog.showModal(); }
    else dialog.setAttribute('open', '');
  }

  function closeDialog(id) {
    const dialog = $(id);
    dialog.classList.remove('open');
    if (typeof dialog.close === 'function') { if (dialog.open) dialog.close(); }
    else dialog.removeAttribute('open');
  }

  function durationPayload(prefix) {
    const durationAmount = Number($(`${prefix}Amount`).value);
    const durationUnit = $(`${prefix}Unit`).value;
    const seconds = durationAmount * DURATION_UNITS[durationUnit];
    if (!Number.isSafeInteger(durationAmount) || durationAmount < 1 || !Number.isFinite(seconds) || seconds < 60 || seconds > MAX_DURATION_SECONDS) {
      throw new Error('Choose a whole-number duration from 1 minute to 365 days. Use days for a full 365-day duration.');
    }
    return { durationAmount, durationUnit };
  }

  function entitlementPayload(typeId, prefix) {
    const type = $(typeId).value;
    if (!['temporary', 'stream_session', 'permanent'].includes(type)) throw new Error('Choose Temporary VIP, Stream Session VIP, or Permanent VIP.');
    return type === 'temporary' ? { vipType: type, ...durationPayload(prefix) } : { vipType: type };
  }

  function updateTypeFields(kind, { renameDefaults = false } = {}) {
    const reward = kind === 'reward';
    const typeId = reward ? 'vipRewardType' : 'vipGrantType';
    const prefix = reward ? 'vipRewardDuration' : 'vipGrantDuration';
    const type = ['temporary', 'stream_session', 'permanent'].includes($(typeId).value) ? $(typeId).value : 'temporary';
    const permanent = type === 'permanent';
    const session = type === 'stream_session';
    const timed = type === 'temporary';
    $(`${prefix}Fields`).hidden = !timed;
    $(`${prefix}Amount`).disabled = !timed;
    $(`${prefix}Unit`).disabled = !timed;
    $(`${prefix}Amount`).required = timed;
    $(`${prefix}Help`).textContent = permanent
      ? 'Permanent VIP has no automatic expiry. It can still be removed manually.'
      : session ? reward ? 'Lasts until this stream session ends after disconnect grace. Brief reconnects stay in the same session.'
        : 'QwertBot will check Twitch before granting Stream Session VIP. A confirmed live stream is required. VIP lasts until that session ends after disconnect grace.'
      : reward ? '1 minute to 365 days. Time starts when VIP is assigned. Viewers must wait for it to expire before redeeming another VIP reward.'
        : 'Choose from 1 minute to 365 days. A day is exactly 24 hours.';
    if (!reward) $('vipSaveDurationBtn').textContent = extendingUserId ? 'Extend VIP' : session ? 'Check stream & grant VIP' : 'Grant VIP';
    if (reward) {
      $('vipRewardSessionNotice').hidden = !session;
      $('vipRewardMaxPerStreamLabel').textContent = session ? 'Successful VIPs per session' : 'Maximum per stream';
      $('vipRewardLimitsHelp').textContent = session
        ? 'QwertBot counts successful VIP grants in the same stream session. Refunded attempts that never granted VIP do not use a place. A granted VIP still counts if removed later. Requests being resolved can reserve a place. Brief reconnects keep the quota. Use 0 for no limit.'
        : 'Use 0 for no limit. A cooldown of at least 60 seconds is shown in Twitch’s reward menu.';
      if (session && renameDefaults && !editingRewardId && !Number($('vipRewardMaxPerStream').value)) $('vipRewardMaxPerStream').value = 1;
    }
    if (reward && renameDefaults && !editingRewardId) {
      if (Object.values(DEFAULT_REWARD_TITLES).includes($('vipRewardTitle').value)) $('vipRewardTitle').value = DEFAULT_REWARD_TITLES[type];
      if (Object.values(DEFAULT_REWARD_PROMPTS).includes($('vipRewardPrompt').value)) $('vipRewardPrompt').value = DEFAULT_REWARD_PROMPTS[type];
    }
  }

  function updateDurationMax(prefix) {
    const unitSeconds = DURATION_UNITS[$(`${prefix}Unit`).value] || 86400;
    $(`${prefix}Amount`).max = Math.floor(MAX_DURATION_SECONDS / unitSeconds);
  }

  function openReward(rewardId = null, { first = false } = {}) {
    const reward = (state?.rewards || []).find((item) => item.rewardId === rewardId);
    const draft = reward || (first ? { title: 'First!', cost: 1, prompt: DEFAULT_REWARD_PROMPTS.stream_session, vipType: 'stream_session', maxPerStream: 1 } : null);
    editingRewardId = reward?.rewardId || null;
    $('vipRewardDialogTitle').textContent = reward ? reward.configured === false ? 'Configure VIP Reward' : 'Edit VIP Reward' : 'Create VIP Reward';
    $('vipRewardTitle').value = draft?.title || DEFAULT_REWARD_TITLES.temporary;
    $('vipRewardCost').value = draft?.cost ?? '';
    $('vipRewardPrompt').value = draft?.prompt ?? DEFAULT_REWARD_PROMPTS.temporary;
    $('vipRewardType').value = vipType(draft);
    $('vipRewardDurationAmount').value = reward?.durationAmount || 7;
    $('vipRewardDurationUnit').value = DURATION_UNITS[reward?.durationUnit] ? reward.durationUnit : 'days';
    $('vipRewardCooldown').value = Number(reward?.globalCooldownSeconds || 0);
    $('vipRewardMaxPerStream').value = Number(draft?.maxPerStream || 0);
    $('vipRewardMaxPerUser').value = Number(reward?.maxPerUserPerStream || 0);
    $('vipRewardEnabled').checked = reward ? reward.enabled !== false : true;
    $('vipRewardPaused').checked = reward?.manualPaused ?? Boolean(reward?.paused && !reward?.autoPausedReason);
    $('vipSaveRewardBtn').textContent = reward ? 'Save Reward' : 'Create on Twitch';
    message('vipRewardDialogMessage');
    updateDurationMax('vipRewardDuration');
    updateTypeFields('reward');
    loadResponses(reward);
    descriptionNotice();
    if (first) message('vipRewardDialogMessage', 'First! preset loaded. Review these settings, then choose Create on Twitch. No reward has been created yet.');
    openDialog('vipRewardDialog');
    $('vipRewardTitle').focus();
  }

  function openDuration(userId = null) {
    const person = (state?.vips || []).find((item) => item.userId === userId);
    extendingUserId = person?.userId || null;
    $('vipDurationDialogTitle').textContent = person ? `Extend ${person.displayName || person.username || 'VIP'}` : 'Grant VIP';
    $('vipGrantUsernameField').hidden = Boolean(person);
    $('vipGrantUsername').required = !person;
    $('vipGrantUsername').value = '';
    $('vipGrantDurationAmount').value = 7;
    $('vipGrantDurationUnit').value = 'days';
    $('vipGrantType').value = 'temporary';
    $('vipGrantType').disabled = Boolean(person);
    $('vipGrantTypeField').hidden = Boolean(person);
    $('vipDurationDescription').textContent = person
      ? `Adds time to the later of now or the current expiry (${date(person.expiresAt)}).`
      : 'Choose Temporary VIP, Stream Session VIP, or Permanent VIP. A Stream Session VIP requires a live session; Permanent VIP has no automatic expiry.';
    $('vipSaveDurationBtn').textContent = person ? 'Extend VIP' : 'Grant VIP';
    message('vipDurationDialogMessage');
    updateDurationMax('vipGrantDuration');
    updateTypeFields('grant');
    openDialog('vipDurationDialog');
    $(person ? 'vipGrantDurationAmount' : 'vipGrantUsername').focus();
  }

  function openConfirmation(redemptionId) {
    const item = (state?.redemptions || []).find((row) => row.redemptionId === redemptionId);
    if (!item?.canConfirm || !item.recovery?.verificationId) return;
    confirmingRedemptionId = redemptionId;
    confirmingVerificationId = item.recovery.verificationId;
    const manual = nonPointsRequest(item);
    $('vipConfirmDialogTitle').textContent = manual ? 'Confirm VIP' : 'Confirm & Fulfill';
    $('vipConfirmRequest').textContent = `${item.displayName || item.username || 'Viewer'} · ${item.rewardTitle || 'VIP request'} · ${entitlement(item)}`;
    $('vipConfirmEvidence').innerHTML = recoveryMarkup(item);
    $('vipConfirmEffect').textContent = vipType(item) === 'permanent'
      ? 'QwertBot will adopt the viewer’s current Twitch VIP badge for this request as Permanent VIP. There will be no automatic expiry; it can still be removed manually.'
      : vipType(item) === 'booster' ? 'QwertBot will adopt the viewer’s current Twitch VIP badge as Booster VIP while their linked Discord boost remains eligible. Other active VIP benefits remain in effect.'
      : vipType(item) === 'stream_session' ? 'QwertBot will adopt the viewer’s current Twitch VIP badge for this request’s stream session. It will be removed when that session ends after disconnect grace.'
      : `QwertBot will adopt the viewer’s current Twitch VIP badge for this request as Temporary VIP. Its ${duration(item)} expiry will start when you confirm.`;
    $('vipConfirmPointEffect').textContent = manual
      ? item.source === 'booster' ? 'This is an automatic Booster VIP request. No channel points are involved.' : 'This is a manual request. No channel points are involved.'
      : 'This reward request will be fulfilled. The viewer’s channel points will stay spent.';
    $('vipConfirmOwnership').checked = false;
    $('vipConfirmBtn').textContent = manual ? 'Confirm VIP' : 'Confirm & Fulfill';
    message('vipConfirmDialogMessage');
    applyControls();
    openDialog('vipConfirmDialog');
  }

  async function mutate(url, body, { method = 'POST', target = 'vipMessage', success = 'Saved.', close = null, pending = 'Applying...', afterSave, reload = refresh } = {}) {
    if (busy) return;
    busy = true;
    applyControls();
    message(target, pending);
    try {
      const data = await request(url, { method, body });
      afterSave?.(data);
      const resultMessage = data.grant?.message || data.reward?.message || data.redemption?.message || data.message;
      const outcome = typeof resultMessage === 'string' && resultMessage.trim() ? resultMessage : success;
      if (close) closeDialog(close);
      message(target, outcome);
      message('vipMessage', outcome);
      if (loading) await loading.catch(() => {});
      await reload();
      return data;
    } catch (err) {
      // A refused action can still reconcile Twitch status or replace recovery
      // evidence. Reload its flags immediately, while preserving the error and
      // keeping an open confirmation dialog available for explanation.
      const originalError = err.message;
      message(target, originalError, true);
      if (target !== 'vipMessage') message('vipMessage', originalError, true);
      if (loading) await loading.catch(() => {});
      await reload().catch(() => {});
      message(target, originalError, true);
      if (target !== 'vipMessage') message('vipMessage', originalError, true);
    } finally {
      busy = false;
      applyControls();
    }
  }

  $('vipRewardForm').addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy || !$('vipRewardForm').reportValidity()) return;
    try {
      const body = {
        title: $('vipRewardTitle').value.trim(),
        cost: Number($('vipRewardCost').value),
        prompt: $('vipRewardPrompt').value.trim(),
        ...entitlementPayload('vipRewardType', 'vipRewardDuration'),
        enabled: $('vipRewardEnabled').checked,
        paused: $('vipRewardPaused').checked,
        globalCooldownSeconds: Number($('vipRewardCooldown').value),
        maxPerStream: Number($('vipRewardMaxPerStream').value),
        maxPerUserPerStream: Number($('vipRewardMaxPerUser').value),
        responseMode: $('vipRewardResponseMode').value,
        ...($('vipRewardResponseMode').value === 'override' ? { responses: responsesPayload() } : {})
      };
      if (!body.title) throw new Error('Enter a reward title.');
      if (!Number.isSafeInteger(body.cost) || body.cost < 1 || body.cost > 1000000000) throw new Error('Channel point cost must be a whole number from 1 to 1,000,000,000.');
      for (const field of ['globalCooldownSeconds', 'maxPerStream', 'maxPerUserPerStream']) {
        if (!Number.isSafeInteger(body[field]) || body[field] < 0) throw new Error('Cooldown and limits must be whole numbers, with 0 to turn a limit off.');
      }
      void mutate(editingRewardId ? `/vips/rewards/${encodeURIComponent(editingRewardId)}` : '/vips/rewards', body, {
        method: editingRewardId ? 'PATCH' : 'POST', target: 'vipRewardDialogMessage',
        success: editingRewardId ? 'Reward updated.' : 'VIP reward created on Twitch.', close: 'vipRewardDialog'
      });
    } catch (err) { message('vipRewardDialogMessage', err.message, true); }
  });

  $('vipSettingsForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !$('vipSettingsForm').reportValidity()) return;
    const reconnectGraceMinutes = Number($('vipReconnectGraceMinutes').value);
    if (!Number.isSafeInteger(reconnectGraceMinutes) || reconnectGraceMinutes < 0 || reconnectGraceMinutes > 60) {
      message('vipSettingsMessage', 'Choose a whole-number disconnect grace from 0 to 60 minutes.', true);
      return;
    }
    await mutate('/vips/settings', { reconnectGraceMinutes }, {
      method: 'PATCH', target: 'vipSettingsMessage', success: 'Stream session settings saved.', afterSave: () => { settingsDirty = false; }
    });
  });

  $('vipResponseSettingsForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !$('vipResponseSettingsForm').reportValidity()) return;
    try {
      const shared = responseEditorTarget === 'shared';
      const mode = $('vipSharedResponseMode').value;
      const body = shared ? { responses: responsesPayload('shared') }
        : { responseMode: mode, ...(mode === 'override' ? { responses: responsesPayload('shared') } : {}) };
      if (!shared && !selectedResponseReward()) throw new Error('This reward is no longer available. Refresh and choose another response target.');
      if (!shared && selectedResponseReward().configured === false) throw new Error('Configure this reward’s VIP settings in Channel Point Rewards before saving its responses.');
      await mutate(shared ? '/vips/settings' : `/vips/rewards/${encodeURIComponent(responseEditorTarget)}`, body, {
        method: 'PATCH', target: 'vipResponseSettingsMessage', success: shared ? 'Shared responses saved.' : 'Reward responses saved.',
        afterSave: () => { responseSettingsDirty = false; }
      });
    } catch (err) { message('vipResponseSettingsMessage', err.message, true); }
  });

  $('vipBoosterSettingsForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !boosterState || !$('vipBoosterSettingsForm').reportValidity()) return;
    try {
      const enabled = $('vipBoosterEnabled').checked;
      const guildId = $('vipBoosterGuildId').value.trim();
      const removalGraceMinutes = Number($('vipBoosterRemovalGrace').value);
      const syncIntervalMinutes = Number($('vipBoosterSyncInterval').value);
      if ((enabled && !guildId) || (guildId && !/^\d{16,22}$/.test(guildId))) throw new Error('Enter a Discord server ID containing 16 to 22 digits before enabling Booster VIP.');
      if (!Number.isInteger(removalGraceMinutes) || removalGraceMinutes < 0 || removalGraceMinutes > 60) throw new Error('Removal grace must be a whole number from 0 to 60 minutes.');
      if (!Number.isInteger(syncIntervalMinutes) || syncIntervalMinutes < 1 || syncIntervalMinutes > 60) throw new Error('The fallback check interval must be a whole number from 1 to 60 minutes.');
      await mutate('/vips/boosters/settings', { enabled, guildId, removalGraceMinutes, syncIntervalMinutes, responses: boosterResponsesPayload() }, {
        method: 'PATCH', target: 'vipBoosterSettingsMessage', success: 'Booster settings saved.', reload: reloadBoostersAndVips,
        afterSave: () => { boosterSettingsDirty = false; }
      });
    } catch (err) { message('vipBoosterSettingsMessage', err.message, true); }
  });

  $('vipBoosterManualLinkForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !boosterState || !$('vipBoosterManualVerified').checked || !$('vipBoosterManualLinkForm').reportValidity()) return;
    try {
      const discordUserId = $('vipBoosterManualDiscordId').value.trim();
      const twitchUsername = $('vipBoosterManualTwitchUsername').value.trim().replace(/^@/, '').toLowerCase();
      if (!/^\d{16,22}$/.test(discordUserId)) throw new Error('Enter a Discord user ID containing 16 to 22 digits.');
      if (!/^[a-z0-9_]{1,25}$/.test(twitchUsername)) throw new Error('Enter a valid Twitch username.');
      await mutate('/vips/boosters/links', { discordUserId, twitchUsername }, {
        target: 'vipBoosterManualLinkMessage', success: 'Account link processed. Check the member’s status below.', reload: reloadBoostersAndVips,
        afterSave: () => { $('vipBoosterManualVerified').checked = false; $('vipBoosterManualDiscordId').value = ''; $('vipBoosterManualTwitchUsername').value = ''; }
      });
    } catch (err) { message('vipBoosterManualLinkMessage', err.message, true); }
  });

  $('vipDurationForm').addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy || !$('vipDurationForm').reportValidity()) return;
    try {
      const body = extendingUserId ? durationPayload('vipGrantDuration') : entitlementPayload('vipGrantType', 'vipGrantDuration');
      if (!extendingUserId) body.username = $('vipGrantUsername').value.trim().replace(/^@/, '').toLowerCase();
      void mutate(extendingUserId ? `/vips/grants/${encodeURIComponent(extendingUserId)}/extend` : '/vips/grants', body, {
        target: 'vipDurationDialogMessage', success: extendingUserId ? 'VIP extension processed. Check the updated status below.' : 'VIP request processed. Check the VIP list for its status.', close: 'vipDurationDialog'
      });
    } catch (err) { message('vipDurationDialogMessage', err.message, true); }
  });

  $('vipConfirmForm').addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy || !$('vipConfirmOwnership').checked) return;
    const item = (state?.redemptions || []).find((row) => row.redemptionId === confirmingRedemptionId);
    const checkedAt = new Date(item?.recovery?.checkedAt).getTime();
    if (!item?.canConfirm || item.recovery?.verificationId !== confirmingVerificationId || !Number.isFinite(checkedAt) || Date.now() - checkedAt > 5 * 60000) {
      message('vipConfirmDialogMessage', 'This verification has expired or changed. Close this dialog and use Verify Status again.', true);
      return;
    }
    void mutate(`/vips/redemptions/${encodeURIComponent(confirmingRedemptionId)}/confirm`, {
      confirmed: true, verificationId: confirmingVerificationId
    }, { target: 'vipConfirmDialogMessage', success: 'VIP confirmation processed. Check the updated request status.', close: 'vipConfirmDialog' });
  });

  $('vipPanel').addEventListener('click', (event) => {
    const target = event.target.closest('[data-vip-action]');
    if (!target || target.disabled || busy) return;
    const id = target.dataset.vipId;
    const action = target.dataset.vipAction;
    const encoded = encodeURIComponent(id);
    if (action === 'booster-prefill') {
      $('vipBoosterManualDiscordId').value = id; $('vipBoosterManualTwitchUsername').value = ''; $('vipBoosterManualVerified').checked = false;
      $('vipBoosterManualTwitchUsername').focus(); applyControls(); return;
    }
    if (action === 'booster-verify') return void mutate(`/vips/boosters/links/${encoded}/verify`, {}, { target: 'vipBoosterMessage', pending: 'Checking linked member status...', success: 'Member check completed. Review the updated status.', reload: reloadBoostersAndVips });
    if (action === 'booster-pause') {
      const member = (boosterState?.members || []).find((row) => String(row.twitchUserId) === id);
      if (!member) return;
      const paused = member.manualPaused ?? member.paused === true;
      return void mutate(`/vips/boosters/users/${encoded}`, { paused: !paused }, { method: 'PATCH', target: 'vipBoosterMessage', success: paused ? 'Booster auto-grants resumed for this viewer. Check the updated status.' : 'Booster auto-grants paused for this viewer. Their existing badge is preserved.', reload: reloadBoostersAndVips });
    }
    if (action === 'booster-unlink') {
      if (window.confirm('Unlink these Discord and Twitch accounts? Their Booster VIP benefit ends after removal grace. Other active VIP benefits remain.')) void mutate(`/vips/boosters/links/${encoded}`, {}, { method: 'DELETE', target: 'vipBoosterMessage', success: 'Account unlink processed. Check the member’s updated status.', reload: reloadBoostersAndVips });
      return;
    }
    const person = (state?.vips || []).find((item) => item.userId === id);
    const name = person?.displayName || person?.username || 'this viewer';
    if (action === 'edit-reward') return openReward(id);
    if (action === 'extend') return openDuration(id);
    if (action === 'confirm-redemption' || action === 'confirm-manual') return openConfirmation(id);
    if (action === 'pause-reward') {
      const reward = (state?.rewards || []).find((item) => item.rewardId === id);
      const manuallyPaused = reward?.manualPaused ?? Boolean(reward?.paused && !reward?.autoPausedReason);
      if (reward) void mutate(`/vips/rewards/${encoded}`, { paused: !manuallyPaused }, { method: 'PATCH', success: manuallyPaused ? 'Manual pause removed. Automatic session pauses still apply.' : 'Reward manually paused. Existing VIP expiries remain active.' });
    } else if (action === 'revoke') {
      const removalText = person && permanentMember(person)
        ? `Remove Permanent VIP from ${name} now?`
        : `Remove ${VIP_TYPES[vipType(person)]} from ${name} now and cancel their automatic expiry?`;
      if (window.confirm(`${removalText} Booster auto-grants for this viewer will also be paused.`)) void mutate(`/vips/grants/${encoded}/revoke`, {}, { success: 'VIP revocation processed. Check the status below.' });
    } else if (action === 'permanent') {
      if (window.confirm(`Give ${name} Permanent VIP? QwertBot will stop their automatic expiry. You can still remove VIP manually.`)) void mutate(`/vips/grants/${encoded}/permanent`, {}, { success: 'VIP changed to Permanent VIP. Automatic expiry is stopped.' });
    } else if (action === 'verify-redemption' || action === 'verify-manual') {
      void mutate(`/vips/redemptions/${encoded}/verify`, {}, { pending: 'Checking the current Twitch status...', success: 'Status checked. Review the evidence and available actions below.' });
    } else if (action === 'retry-redemption' || action === 'retry-manual') {
      void mutate(`/vips/redemptions/${encoded}/retry`, {}, { success: 'Redemption retry processed. Check the updated status below.' });
    } else if (action === 'close-manual') {
      if (window.confirm('Close this VIP request? Any unconfirmed existing VIP will be left untouched. No channel points are involved.')) void mutate(`/vips/redemptions/${encoded}/reject`, {}, { success: 'VIP request processed. Check its updated status below.' });
    } else if (action === 'reject-redemption') {
      if (window.confirm('Reject this unfulfilled reward request and refund its channel points?')) void mutate(`/vips/redemptions/${encoded}/reject`, {}, { success: 'Rejection processed. The status below confirms whether the refund is complete or still pending.' });
    }
  });

  function selectView(view) {
    activeView = view;
    for (const key of ['members', 'rewards', 'boosters', 'redemptions', 'settings']) {
      const selected = key === view;
      $(`vip${key[0].toUpperCase() + key.slice(1)}View`).hidden = !selected;
      $(`vip${key[0].toUpperCase() + key.slice(1)}Tab`).classList.toggle('active', selected);
      $(`vip${key[0].toUpperCase() + key.slice(1)}Tab`).setAttribute('aria-selected', String(selected));
    }
    if (view === 'boosters') void refreshBoosters().catch(() => {});
  }

  for (const key of ['members', 'rewards', 'boosters', 'redemptions', 'settings']) $(`vip${key[0].toUpperCase() + key.slice(1)}Tab`).onclick = () => selectView(key);
  $('vipCreateRewardBtn').onclick = () => openReward();
  $('vipFirstPresetBtn').onclick = () => openReward(null, { first: true });
  $('vipGrantBtn').onclick = () => openDuration();
  $('vipRefreshBtn').onclick = () => void (activeView === 'boosters' ? reloadBoostersAndVips() : refresh({ announce: true })).catch(() => {});
  $('vipConnectionsBtn').onclick = () => onOpenConnections?.();
  $('vipSearch').oninput = () => { renderMembers(); applyControls(); };
  $('vipMemberFilter').onchange = () => { renderMembers(); applyControls(); };
  $('vipRedemptionFilter').onchange = () => { renderRedemptions(); applyControls(); };
  $('vipRewardType').onchange = () => { updateTypeFields('reward', { renameDefaults: true }); renderResponsePreview(); descriptionNotice(); };
  $('vipGrantType').onchange = () => { updateTypeFields('grant'); applyControls(); };
  $('vipConfirmOwnership').onchange = applyControls;
  for (const prefix of ['vipRewardDuration', 'vipGrantDuration']) $(`${prefix}Unit`).onchange = () => { updateDurationMax(prefix); if (prefix === 'vipRewardDuration') renderResponsePreview(); };
  for (const [, id] of RESPONSE_FIELDS) $(id).addEventListener('input', () => renderResponsePreview());
  for (const id of ['vipRewardTitle', 'vipRewardCost', 'vipRewardDurationAmount']) $(id).addEventListener('input', () => renderResponsePreview());
  $('vipResponsesEnabled').onchange = () => renderResponsePreview();
  $('vipResponsePreviewType').onchange = () => renderResponsePreview();
  $('vipRewardResponseMode').onchange = () => { updateRewardResponseMode(); renderResponsePreview(); };
  $('vipReconnectGraceMinutes').addEventListener('input', () => { settingsDirty = true; $('vipSettingsUnsaved').textContent = 'Unsaved settings'; applyControls(); });
  $('vipResetSettingsBtn').onclick = () => { settingsDirty = false; renderSettings(); message('vipSettingsMessage'); applyControls(); };
  const markResponsesDirty = () => { responseSettingsDirty = true; $('vipResponsesUnsaved').textContent = 'Unsaved responses'; renderResponsePreview('shared'); applyControls(); };
  for (const [, id] of RESPONSE_FIELDS) responseField(id, 'shared').addEventListener('input', markResponsesDirty);
  $('vipSharedResponsesEnabled').onchange = markResponsesDirty;
  $('vipSharedResponsePreviewType').onchange = () => renderResponsePreview('shared');
  $('vipSharedResponseVipType').onchange = () => renderResponsePreview('shared');
  $('vipSharedResponseMode').onchange = () => {
    if (responseEditorTarget === 'shared') return;
    if (responseEditorMode === 'override') responseOverrideDraft = rawResponses('shared');
    responseEditorMode = $('vipSharedResponseMode').value;
    fillResponses(responseEditorMode === 'inherit' ? sharedResponses() : responseOverrideDraft, 'shared');
    markResponsesDirty();
  };
  $('vipResponseTarget').onchange = () => {
    const next = $('vipResponseTarget').value;
    if (next === responseEditorTarget) return;
    if (responseSettingsDirty && !window.confirm('Discard unsaved response edits and switch to another response target?')) { $('vipResponseTarget').value = responseEditorTarget; return; }
    responseEditorTarget = next;
    loadResponseSettings();
    message('vipResponseSettingsMessage');
    $('vipResponsesUnsaved').textContent = '';
    applyControls();
  };
  $('vipResetResponsesBtn').onclick = () => { loadResponseSettings(); $('vipResponsesUnsaved').textContent = ''; message('vipResponseSettingsMessage'); applyControls(); };
  const markBoosterDirty = () => { boosterSettingsDirty = true; renderBoosterSettings(); applyControls(); };
  for (const id of ['vipBoosterGuildId', 'vipBoosterRemovalGrace', 'vipBoosterSyncInterval', 'vipBoosterResponseGranted', 'vipBoosterResponseRemoved']) $(id).addEventListener('input', markBoosterDirty);
  $('vipBoosterEnabled').onchange = markBoosterDirty;
  $('vipBoosterResponsesEnabled').onchange = markBoosterDirty;
  $('vipBoosterResponsePreviewType').onchange = renderBoosterPreview;
  $('vipBoosterResetSettingsBtn').onclick = () => { boosterSettingsDirty = false; renderBoosterSettings(); message('vipBoosterSettingsMessage'); applyControls(); };
  $('vipBoosterManualVerified').onchange = applyControls;
  $('vipBoosterSearch').oninput = () => { renderBoosterMembers(); applyControls(); };
  $('vipBoosterMemberFilter').onchange = () => { renderBoosterMembers(); applyControls(); };
  $('vipBoosterSyncBtn').onclick = () => void mutate('/vips/boosters/sync', {}, { target: 'vipBoosterMessage', pending: 'Checking Discord boosts and VIP access...', success: 'Booster check requested. Review the last-check time and member statuses.', reload: reloadBoostersAndVips });
  $('vipRewardPrompt').addEventListener('input', descriptionNotice);
  for (const [buttonId, dialogId] of [['vipCancelRewardBtn', 'vipRewardDialog'], ['vipCloseRewardBtn', 'vipRewardDialog'], ['vipCancelDurationBtn', 'vipDurationDialog'], ['vipCloseDurationBtn', 'vipDurationDialog'], ['vipCancelConfirmBtn', 'vipConfirmDialog'], ['vipCloseConfirmBtn', 'vipConfirmDialog']]) {
    $(buttonId).onclick = () => { if (!busy) closeDialog(dialogId); };
  }
  for (const id of ['vipRewardDialog', 'vipDurationDialog', 'vipConfirmDialog']) {
    $(id).addEventListener('cancel', (event) => { if (busy) event.preventDefault(); else $(id).classList.remove('open'); });
  }
  $('vipTimeZone').textContent = `Expiry dates and activity times use ${timezone}. A day is 24 hours; a week is 7 days.`;
  selectView(activeView);
  applyControls();

  return {
    refresh,
    onVisibilityChange(open) {
      visible = Boolean(open);
      clearInterval(refreshTimer);
      refreshTimer = null;
      if (!visible) {
        closeDialog('vipRewardDialog');
        closeDialog('vipDurationDialog');
        closeDialog('vipConfirmDialog');
        return;
      }
      selectView(activeView);
      void refresh().catch(() => {});
      refreshTimer = setInterval(() => {
        if (visible && !document.hidden && !busy) {
          void refresh().catch(() => {});
          if (activeView === 'boosters') void refreshBoosters().catch(() => {});
        }
      }, 30000);
    }
  };
}
