const DURATION_UNITS = { minutes: 60, hours: 3600, days: 86400, weeks: 604800 };
const MAX_DURATION_SECONDS = 365 * 86400;
const DEFAULT_REWARD_TITLES = { temporary: '7 Day VIP', permanent: 'Permanent VIP' };
const DEFAULT_REWARD_PROMPTS = {
  temporary: 'Temporary VIP access. Wait for your current VIP to expire before redeeming again. Attempts while VIP is active are refunded.',
  permanent: 'Permanent VIP with no automatic expiry. Redeem only when you have no active VIP. Attempts while VIP is active are refunded.'
};
const OLD_TEMPORARY_REWARD_PROMPT = 'Temporary VIP access. Repeat redemptions extend your remaining VIP time.';
const DEFAULT_RESPONSES = {
  enabled: true,
  success: '@{user}, you now have {vip_type} ({duration})!',
  alreadyTemporary: '@{user}, you had active Temporary VIP when this request was checked ({remaining} remaining then). Please wait for it to expire before redeeming VIP again. Your points were refunded.',
  alreadyPermanent: '@{user}, you already had Permanent VIP when this request was checked. Your points were refunded.',
  failed: '@{user}, your VIP request could not be completed. Your points were refunded.',
  review: '@{user}, your VIP request needs moderator review. Its result has not been confirmed yet.',
  refundPending: '@{user}, your VIP request is awaiting refund confirmation. A moderator may need to review it.'
};
const RESPONSE_FIELDS = [
  ['success', 'vipResponseSuccess', 'VIP granted'],
  ['alreadyTemporary', 'vipResponseAlreadyTemporary', 'Already has Temporary VIP'],
  ['alreadyPermanent', 'vipResponseAlreadyPermanent', 'Already has Permanent VIP'],
  ['failed', 'vipResponseFailed', 'Other failure, refunded'],
  ['review', 'vipResponseReview', 'Needs review'],
  ['refundPending', 'vipResponseRefundPending', 'Refund pending']
];
const RESPONSE_TOKENS = new Set(['user', 'display_name', 'reward', 'vip_type', 'duration', 'remaining', 'expires_at', 'points', 'reason']);
const RESPONSE_MAX_LENGTH = 500;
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
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'your local time';

  function message(id, text = '', error = false) {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('bad', error);
  }

  function normalizeResponseTemplate(value, label) {
    const normalized = cleanResponseText(value);
    if (Array.from(normalized).length > RESPONSE_MAX_LENGTH) throw new Error(`${label} must contain at most 500 characters.`);
    if (responseStartsCommand(normalized)) throw new Error(`${label} cannot start with a slash or dot command.`);
    const text = normalized.replace(/\{([^{}]*)\}/gu, (match, token) => {
      if (!RESPONSE_TOKENS.has(token)) throw new Error(`${label} uses an unsupported token: ${match}`);
      return '';
    });
    if (/[{}]/.test(text)) throw new Error(`${label} contains an incomplete or unsupported token. Use the listed tokens in single braces.`);
    return normalized;
  }

  function responsesPayload() {
    const result = { enabled: $('vipResponsesEnabled').checked };
    for (const [key, id, label] of RESPONSE_FIELDS) result[key] = normalizeResponseTemplate($(id).value, label);
    return result;
  }

  function renderResponsePreview() {
    for (const [, id, label] of RESPONSE_FIELDS) {
      const count = Array.from(cleanResponseText($(id).value)).length;
      $(`${id}Count`).textContent = `${count}/500`;
      $(`${id}Count`).classList.toggle('bad', count > RESPONSE_MAX_LENGTH);
      let error = '';
      try { normalizeResponseTemplate($(id).value, label); } catch (err) { error = err.message; }
      $(id).setCustomValidity?.(error);
    }
    const [key, id, label] = RESPONSE_FIELDS.find(([key]) => key === $('vipResponsePreviewType').value) || RESPONSE_FIELDS[0];
    let template;
    try { template = normalizeResponseTemplate($(id).value, label); }
    catch (err) {
      $('vipResponsePreview').textContent = err.message;
      $('vipResponsePreview').classList.add('bad');
      $('vipResponsePreviewDetail').textContent = 'Fix this template before saving. No message is sent by this preview.';
      return;
    }
    $('vipResponsePreview').classList.remove('bad');
    if (!$('vipResponsesEnabled').checked || !template) {
      $('vipResponsePreview').textContent = !$('vipResponsesEnabled').checked
        ? 'Chat responses are off for this reward.' : 'This outcome is silent because its response is blank.';
      $('vipResponsePreviewDetail').textContent = 'No message would be sent. Existing response text is kept when the overall switch is off.';
      return;
    }
    const permanent = $('vipRewardType').value === 'permanent';
    const amount = Number($('vipRewardDurationAmount').value || 7);
    const unit = $('vipRewardDurationUnit').value || 'days';
    const sample = {
      user: 'exampleviewer', display_name: 'ExampleViewer', reward: cleanResponseText($('vipRewardTitle').value) || 'VIP reward',
      vip_type: permanent ? 'Permanent VIP' : 'Temporary VIP',
      duration: permanent ? 'no automatic expiry' : sampleDuration(amount * DURATION_UNITS[unit]),
      remaining: key === 'alreadyPermanent' || (permanent && key !== 'alreadyTemporary') ? 'time unavailable' : '2 days 3 hours',
      expires_at: key === 'alreadyPermanent' || (permanent && key !== 'alreadyTemporary') ? 'no automatic expiry' : '2030-01-08 20:00:00 UTC',
      points: (Number($('vipRewardCost').value) || 10000).toLocaleString('en-US'),
      reason: key === 'alreadyTemporary' ? 'You had active Temporary VIP when this request was checked.' : key === 'alreadyPermanent'
        ? 'You already had Permanent VIP when this request was checked.' : key === 'review' ? 'The VIP result could not be confirmed and needs moderator review.'
          : key === 'refundPending' ? 'The Channel Point refund has not been confirmed yet.' : key === 'success' ? 'VIP assignment was confirmed.' : 'VIP assignment could not be completed.'
    };
    const rendered = cleanResponseText(template.replace(/\{([^{}]*)\}/gu, (_, token) => sample[token]));
    if (!rendered || responseStartsCommand(rendered)) {
      $('vipResponsePreview').textContent = 'This sample would be silent because its rendered text is empty or starts with a command.';
      $('vipResponsePreviewDetail').textContent = 'Add ordinary message text before this token. No message is sent by this preview.';
      return;
    }
    const characters = Array.from(rendered);
    const preview = characters.length <= RESPONSE_MAX_LENGTH ? rendered : `${characters.slice(0, RESPONSE_MAX_LENGTH - 1).join('').trimEnd()}\u2026`;
    $('vipResponsePreview').textContent = preview;
    $('vipResponsePreviewDetail').textContent = `Sample only for @exampleviewer. No message is sent. ${Array.from(preview).length}/500 characters${characters.length > RESPONSE_MAX_LENGTH ? ' · Shortened to the chat limit.' : '.'} VIP type and duration describe the requested reward. Remaining time and expiry for an existing Temporary VIP use the eligibility check.`;
  }

  function loadResponses(reward) {
    const defaults = { ...DEFAULT_RESPONSES, ...(state?.responseDefaults || {}) };
    const saved = reward?.responses;
    $('vipResponsesEnabled').checked = saved ? saved.enabled !== false : !reward;
    for (const [key, id] of RESPONSE_FIELDS) {
      $(id).value = typeof saved?.[key] === 'string' ? saved[key] : defaults[key];
      $(id).placeholder = defaults[key];
    }
    $('vipResponsePreviewType').value = 'success';
    renderResponsePreview();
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
    const amount = Number(item.durationAmount);
    const unit = item.durationUnit;
    if (!DURATION_UNITS[unit] || !Number.isFinite(amount)) return 'Not configured';
    return `${amount.toLocaleString()} ${amount === 1 ? unit.slice(0, -1) : unit}`;
  }

  function vipType(item) {
    return item?.vipType === 'permanent' ? 'permanent' : 'temporary';
  }

  function permanentMember(item) {
    return vipType(item) === 'permanent' || item.permanent === true;
  }

  function entitlement(item) {
    return vipType(item) === 'permanent' ? 'Permanent VIP · No expiry' : `Temporary VIP · ${duration(item)}`;
  }

  function recoveryMarkup(item) {
    const recovery = item.recovery || {};
    const vipLabels = { present: 'Yes', absent: 'No', unknown: 'Unknown' };
    const redemptionLabels = { UNFULFILLED: 'Awaiting fulfillment', FULFILLED: 'Fulfilled', CANCELED: 'Canceled / Refunded', UNKNOWN: 'Unknown', NOT_APPLICABLE: 'Manual request — no points' };
    const stale = recovery.checkedAt && recovery.stale === true;
    return `<div class="vip-recovery-evidence"><div><span>${stale ? 'Last verified VIP status' : 'Currently VIP on Twitch'}</span><strong>${esc(vipLabels[recovery.vipStatus] || 'Unknown')}</strong>${recovery.vipError ? `<div class="detail bad">${esc(recovery.vipError)}</div>` : ''}</div><div><span>${stale ? 'Last verified Twitch request' : 'Current Twitch request'}</span><strong>${esc(redemptionLabels[recovery.redemptionStatus] || 'Unknown')}</strong>${recovery.redemptionError ? `<div class="detail bad">${esc(recovery.redemptionError)}</div>` : ''}</div><div class="vip-recovery-checked">${recovery.checkedAt ? `Checked ${esc(date(recovery.checkedAt))}${stale ? ' · Verification expired. Check again before resolving.' : ''}` : 'Not verified yet. Use Verify Status to check Twitch.'}</div></div>${item.recoveryReason ? `<div class="detail vip-recovery-next">${esc(item.recoveryReason)}</div>` : ''}`;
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
    const confirming = (state?.redemptions || []).find((item) => item.redemptionId === confirmingRedemptionId);
    const canConfirm = confirming?.canConfirm && confirming?.recovery?.verificationId === confirmingVerificationId;
    $('vipConfirmBtn').disabled = busy || !$('vipConfirmOwnership').checked || !canConfirm
      || !auth.canManageVips || (confirming?.source !== 'manual' && !auth.canManageRewards);
    document.querySelectorAll('#vipPanel [data-vip-write]').forEach((el) => {
      const action = el.dataset.vipAction || '';
      const allowed = ['edit-reward', 'pause-reward', 'reject-redemption'].includes(action) ? auth.canManageRewards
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

  function renderMembers() {
    const people = Array.isArray(state?.vips) ? state.vips : [];
    const query = $('vipSearch').value.trim().toLowerCase();
    const filter = $('vipMemberFilter').value;
    const filtered = people.filter((item) => {
      if (filter === 'temporary' && permanentMember(item)) return false;
      if (filter === 'permanent' && !permanentMember(item)) return false;
      return !query || `${item.username || ''} ${item.displayName || ''}`.toLowerCase().includes(query);
    });
    const rows = filtered.map((item) => {
      const permanent = permanentMember(item);
      const status = permanent ? badge('Permanent VIP', 'neutral')
        : badge(item.status === 'active' ? 'Temporary VIP' : String(item.status || 'Managed').replace(/_/g, ' '), item.lastError ? 'warn' : 'good');
      const actions = [];
      if (item.canExtend) actions.push(button('extend', item.userId, 'Extend'));
      if (item.canMakePermanent) actions.push(button('permanent', item.userId, 'Make Permanent'));
      if (item.canRevoke) actions.push(button('revoke', item.userId, 'Revoke', { danger: true }));
      const permanentDetail = permanent ? `<div class="detail">${esc(item.originDetail || (item.origin === 'external' || item.managed === false ? 'No QwertBot grant record. No automatic expiry.' : 'No automatic expiry. Can be removed manually.'))}</div>` : '';
      const pendingRemoval = ['revoking', 'revoke_pending'].includes(item.status) ? '<div class="detail warn">Removal pending</div>' : '';
      return `<tr><td>${viewer(item)}</td><td>${status}${permanentDetail}${pendingRemoval}${item.lastError ? `<div class="detail bad">${esc(item.lastError)}</div>` : ''}</td><td>${permanent ? 'No expiry' : `${esc(date(item.expiresAt))}<div class="detail">${esc(remaining(item.expiresAt))}</div>`}</td><td><div class="vip-row-actions">${actions.join('') || '<span class="detail">Read-only</span>'}</div></td></tr>`;
    });
    $('vipMembersBody').innerHTML = rows.join('') || `<tr><td colspan="4" class="vip-empty">${query || filter !== 'all' ? 'No VIPs match this filter.' : 'No VIPs to show yet. Create a reward or grant VIP above.'}</td></tr>`;
    $('vipManagedCount').textContent = people.filter((item) => !permanentMember(item)).length;
    $('vipPermanentCount').textContent = people.filter(permanentMember).length;
  }

  function renderRewards() {
    const rewards = Array.isArray(state?.rewards) ? state.rewards : [];
    $('vipRewardList').innerHTML = rewards.map((item) => {
      const configured = item.configured !== false;
      const live = configured && item.enabled !== false && !item.paused;
      const status = !configured ? 'Needs configuration' : item.paused ? 'Paused' : item.enabled === false ? 'Disabled' : 'Enabled';
      const limits = [];
      if (Number(item.globalCooldownSeconds) > 0) limits.push(`${Number(item.globalCooldownSeconds).toLocaleString()}s cooldown`);
      if (Number(item.maxPerStream) > 0) limits.push(`${Number(item.maxPerStream).toLocaleString()} per stream`);
      if (Number(item.maxPerUserPerStream) > 0) limits.push(`${Number(item.maxPerUserPerStream).toLocaleString()} per viewer per stream`);
      const repeatHelp = vipType(item) === 'permanent'
        ? 'Redeem only without an active VIP. Existing VIPs are refunded. Permanent VIP has no automatic expiry and can still be removed manually.'
        : 'Viewers must wait for their current VIP to expire before redeeming another VIP reward. Attempts while VIP is active are refunded.';
      const responsesOn = item.responses?.enabled === true;
      const responseCount = RESPONSE_FIELDS.filter(([key]) => String(item.responses?.[key] || '').trim()).length;
      const responseSummary = configured ? `<div class="detail">Chat responses: ${responsesOn ? `${responseCount} of 6 outcomes enabled` : 'Off'}</div>` : '';
      return `<article class="vip-reward-card"><div class="vip-reward-top"><div><div class="vip-reward-title"><strong>${esc(item.title || 'Untitled reward')}</strong>${badge(status, live ? 'good' : 'warn')}</div><div class="vip-reward-meta">${esc(Number(item.cost || 0).toLocaleString())} points · ${esc(configured ? entitlement(item) : 'VIP type not configured')}</div></div><div class="vip-row-actions">${button('edit-reward', item.rewardId, configured ? 'Edit' : 'Configure VIP')}${configured ? button('pause-reward', item.rewardId, item.paused ? 'Resume' : 'Pause') : ''}</div></div>${item.prompt ? `<p class="detail">${esc(item.prompt)}</p>` : ''}${limits.length ? `<div class="detail">${esc(limits.join(' · '))}</div>` : ''}${!configured ? '<p class="detail warn">This reward belongs to QwertBot but has no VIP settings saved. Configure it before enabling VIP automation.</p>' : `<div class="detail">${esc(repeatHelp)}</div>`}${responseSummary}${item.lastError ? `<div class="detail bad">${esc(item.lastError)}</div>` : ''}</article>`;
    }).join('') || '<div class="vip-empty">No QwertBot rewards yet. Create a VIP reward to add it to the channel’s reward menu.</div>';
  }

  function renderRedemptions() {
    const redemptions = Array.isArray(state?.redemptions) ? state.redemptions : [];
    const needsAttention = (item) => ['review', 'refund_pending', 'fulfill_pending', 'external_fulfilled'].includes(item.status)
      || (!['fulfilled', 'refunded', 'canceled', 'failed'].includes(item.status) && Boolean(item.lastError));
    $('vipAttentionCount').textContent = redemptions.filter(needsAttention).length;
    const filtered = $('vipRedemptionFilter').value === 'attention' ? redemptions.filter(needsAttention) : redemptions;
    $('vipRedemptionsBody').innerHTML = filtered.map((item) => {
      const tone = ['fulfilled', 'refunded'].includes(item.status) ? 'good' : needsAttention(item) ? 'warn' : 'neutral';
      const actions = [];
      const manual = item.source === 'manual';
      if (item.canVerify) actions.push(button(manual ? 'verify-manual' : 'verify-redemption', item.redemptionId, 'Verify Status'));
      if (item.canConfirm) actions.push(button(manual ? 'confirm-manual' : 'confirm-redemption', item.redemptionId, manual ? 'Confirm VIP' : 'Confirm & Fulfill'));
      if (item.canRetry) actions.push(button(manual ? 'retry-manual' : 'retry-redemption', item.redemptionId, 'Retry'));
      if (item.canReject) actions.push(button(manual ? 'close-manual' : 'reject-redemption', item.redemptionId, manual ? 'Close Request' : 'Reject & Refund', { danger: true }));
      const showEvidence = item.canVerify || item.recovery?.checkedAt || needsAttention(item);
      const confirmation = item.confirmation?.confirmedAt ? `<div class="detail vip-confirmation-audit">Confirmed through authenticated WebUI · ${esc(date(item.confirmation.confirmedAt))}<br>Shared moderator session; individual moderator identity is not recorded.</div>` : '';
      return `<tr><td>${viewer(item)}<div class="detail">${esc(date(item.redeemedAt))}</div></td><td>${esc(item.rewardTitle || (manual ? 'Manual VIP' : 'VIP reward'))}<div class="detail">${esc(entitlement(item))}</div></td><td class="vip-recovery-result">${badge(REDEMPTION_LABELS[item.status] || String(item.status || 'Unknown').replace(/_/g, ' '), tone)}${item.lastError ? `<div class="detail bad">${esc(item.lastError)}</div>` : ''}${item.expiresAt && vipType(item) !== 'permanent' ? `<div class="detail">VIP expiry: ${esc(date(item.expiresAt))}</div>` : ''}${showEvidence ? recoveryMarkup(item) : ''}${confirmation}${chatNoticeMarkup(item)}</td><td><div class="vip-row-actions">${actions.join('') || '<span class="detail">—</span>'}</div></td></tr>`;
    }).join('') || `<tr><td colspan="4" class="vip-empty">${$('vipRedemptionFilter').value === 'attention' ? 'No redemptions need attention.' : 'Reward requests will appear here when viewers redeem a configured VIP reward.'}</td></tr>`;
  }

  function render() {
    renderAuthorization();
    renderMembers();
    renderRewards();
    renderRedemptions();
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
    if (!['temporary', 'permanent'].includes(type)) throw new Error('Choose Temporary VIP or Permanent VIP.');
    return type === 'permanent' ? { vipType: 'permanent' } : { vipType: 'temporary', ...durationPayload(prefix) };
  }

  function updateTypeFields(kind, { renameDefaults = false } = {}) {
    const reward = kind === 'reward';
    const typeId = reward ? 'vipRewardType' : 'vipGrantType';
    const prefix = reward ? 'vipRewardDuration' : 'vipGrantDuration';
    const type = $(typeId).value === 'permanent' ? 'permanent' : 'temporary';
    const permanent = type === 'permanent';
    $(`${prefix}Fields`).hidden = permanent;
    $(`${prefix}Amount`).disabled = permanent;
    $(`${prefix}Unit`).disabled = permanent;
    $(`${prefix}Amount`).required = !permanent;
    $(`${prefix}Help`).textContent = permanent
      ? 'Permanent VIP has no automatic expiry. It can still be removed manually.'
      : reward ? '1 minute to 365 days. Time starts when VIP is assigned. Viewers must wait for it to expire before redeeming another VIP reward.'
        : 'Choose from 1 minute to 365 days. A day is exactly 24 hours.';
    if (reward && renameDefaults && !editingRewardId) {
      if (Object.values(DEFAULT_REWARD_TITLES).includes($('vipRewardTitle').value)) $('vipRewardTitle').value = DEFAULT_REWARD_TITLES[type];
      if (Object.values(DEFAULT_REWARD_PROMPTS).includes($('vipRewardPrompt').value)) $('vipRewardPrompt').value = DEFAULT_REWARD_PROMPTS[type];
    }
  }

  function updateDurationMax(prefix) {
    const unitSeconds = DURATION_UNITS[$(`${prefix}Unit`).value] || 86400;
    $(`${prefix}Amount`).max = Math.floor(MAX_DURATION_SECONDS / unitSeconds);
  }

  function openReward(rewardId = null) {
    const reward = (state?.rewards || []).find((item) => item.rewardId === rewardId);
    editingRewardId = reward?.rewardId || null;
    $('vipRewardDialogTitle').textContent = reward ? reward.configured === false ? 'Configure VIP Reward' : 'Edit VIP Reward' : 'Create VIP Reward';
    $('vipRewardTitle').value = reward?.title || DEFAULT_REWARD_TITLES.temporary;
    $('vipRewardCost').value = reward?.cost ?? '';
    $('vipRewardPrompt').value = reward?.prompt ?? DEFAULT_REWARD_PROMPTS.temporary;
    $('vipRewardType').value = vipType(reward);
    $('vipRewardDurationAmount').value = reward?.durationAmount || 7;
    $('vipRewardDurationUnit').value = DURATION_UNITS[reward?.durationUnit] ? reward.durationUnit : 'days';
    $('vipRewardCooldown').value = Number(reward?.globalCooldownSeconds || 0);
    $('vipRewardMaxPerStream').value = Number(reward?.maxPerStream || 0);
    $('vipRewardMaxPerUser').value = Number(reward?.maxPerUserPerStream || 0);
    $('vipRewardEnabled').checked = reward ? reward.enabled !== false : true;
    $('vipRewardPaused').checked = Boolean(reward?.paused);
    $('vipSaveRewardBtn').textContent = reward ? 'Save Reward' : 'Create on Twitch';
    message('vipRewardDialogMessage');
    updateDurationMax('vipRewardDuration');
    updateTypeFields('reward');
    loadResponses(reward);
    descriptionNotice();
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
      : 'Enter the Twitch username and choose Temporary VIP or Permanent VIP. Permanent VIP has no automatic expiry.';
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
    const manual = item.source === 'manual';
    $('vipConfirmDialogTitle').textContent = manual ? 'Confirm VIP' : 'Confirm & Fulfill';
    $('vipConfirmRequest').textContent = `${item.displayName || item.username || 'Viewer'} · ${item.rewardTitle || 'VIP request'} · ${entitlement(item)}`;
    $('vipConfirmEvidence').innerHTML = recoveryMarkup(item);
    $('vipConfirmEffect').textContent = vipType(item) === 'permanent'
      ? 'QwertBot will adopt the viewer’s current Twitch VIP badge for this request as Permanent VIP. There will be no automatic expiry; it can still be removed manually.'
      : `QwertBot will adopt the viewer’s current Twitch VIP badge for this request as Temporary VIP. Its ${duration(item)} expiry will start when you confirm.`;
    $('vipConfirmPointEffect').textContent = manual
      ? 'This is a manual request. No channel points are involved.'
      : 'This reward request will be fulfilled. The viewer’s channel points will stay spent.';
    $('vipConfirmOwnership').checked = false;
    $('vipConfirmBtn').textContent = manual ? 'Confirm VIP' : 'Confirm & Fulfill';
    message('vipConfirmDialogMessage');
    applyControls();
    openDialog('vipConfirmDialog');
  }

  async function mutate(url, body, { method = 'POST', target = 'vipMessage', success = 'Saved.', close = null, pending = 'Applying...' } = {}) {
    if (busy) return;
    busy = true;
    applyControls();
    message(target, pending);
    try {
      const data = await request(url, { method, body });
      const resultMessage = data.grant?.message || data.reward?.message || data.redemption?.message || data.message;
      const outcome = typeof resultMessage === 'string' && resultMessage.trim() ? resultMessage : success;
      if (close) closeDialog(close);
      message(target, outcome);
      message('vipMessage', outcome);
      if (loading) await loading.catch(() => {});
      await refresh();
    } catch (err) {
      // A refused action can still reconcile Twitch status or replace recovery
      // evidence. Reload its flags immediately, while preserving the error and
      // keeping an open confirmation dialog available for explanation.
      const originalError = err.message;
      message(target, originalError, true);
      if (target !== 'vipMessage') message('vipMessage', originalError, true);
      if (loading) await loading.catch(() => {});
      await refresh().catch(() => {});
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
        responses: responsesPayload()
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
    const person = (state?.vips || []).find((item) => item.userId === id);
    const name = person?.displayName || person?.username || 'this viewer';
    if (action === 'edit-reward') return openReward(id);
    if (action === 'extend') return openDuration(id);
    if (action === 'confirm-redemption' || action === 'confirm-manual') return openConfirmation(id);
    if (action === 'pause-reward') {
      const reward = (state?.rewards || []).find((item) => item.rewardId === id);
      if (reward) void mutate(`/vips/rewards/${encoded}`, { paused: !reward.paused }, { method: 'PATCH', success: reward.paused ? 'Reward resumed.' : 'Reward paused. Existing VIP expiry timers remain active.' });
    } else if (action === 'revoke') {
      const removalText = person && permanentMember(person)
        ? `Remove Permanent VIP from ${name} now?`
        : `Remove Temporary VIP from ${name} now and cancel their automatic expiry?`;
      if (window.confirm(removalText)) void mutate(`/vips/grants/${encoded}/revoke`, {}, { success: 'VIP revocation processed. Check the status below.' });
    } else if (action === 'permanent') {
      if (window.confirm(`Give ${name} Permanent VIP? QwertBot will stop their automatic expiry. You can still remove VIP manually.`)) void mutate(`/vips/grants/${encoded}/permanent`, {}, { success: 'VIP changed to Permanent VIP. Automatic expiry is stopped.' });
    } else if (action === 'verify-redemption' || action === 'verify-manual') {
      void mutate(`/vips/redemptions/${encoded}/verify`, {}, { pending: 'Checking the current Twitch status...', success: 'Status checked. Review the evidence and available actions below.' });
    } else if (action === 'retry-redemption' || action === 'retry-manual') {
      void mutate(`/vips/redemptions/${encoded}/retry`, {}, { success: 'Redemption retry processed. Check the updated status below.' });
    } else if (action === 'close-manual') {
      if (window.confirm('Close this manual VIP request? Any unconfirmed existing VIP will be left untouched.')) void mutate(`/vips/redemptions/${encoded}/reject`, {}, { success: 'Manual VIP request processed. Check its updated status below.' });
    } else if (action === 'reject-redemption') {
      if (window.confirm('Reject this unfulfilled reward request and refund its channel points?')) void mutate(`/vips/redemptions/${encoded}/reject`, {}, { success: 'Rejection processed. The status below confirms whether the refund is complete or still pending.' });
    }
  });

  function selectView(view) {
    activeView = view;
    for (const key of ['members', 'rewards', 'redemptions']) {
      const selected = key === view;
      $(`vip${key[0].toUpperCase() + key.slice(1)}View`).hidden = !selected;
      $(`vip${key[0].toUpperCase() + key.slice(1)}Tab`).classList.toggle('active', selected);
      $(`vip${key[0].toUpperCase() + key.slice(1)}Tab`).setAttribute('aria-selected', String(selected));
    }
  }

  for (const key of ['members', 'rewards', 'redemptions']) $(`vip${key[0].toUpperCase() + key.slice(1)}Tab`).onclick = () => selectView(key);
  $('vipCreateRewardBtn').onclick = () => openReward();
  $('vipGrantBtn').onclick = () => openDuration();
  $('vipRefreshBtn').onclick = () => void refresh({ announce: true }).catch(() => {});
  $('vipConnectionsBtn').onclick = () => onOpenConnections?.();
  $('vipSearch').oninput = () => { renderMembers(); applyControls(); };
  $('vipMemberFilter').onchange = () => { renderMembers(); applyControls(); };
  $('vipRedemptionFilter').onchange = () => { renderRedemptions(); applyControls(); };
  $('vipRewardType').onchange = () => { updateTypeFields('reward', { renameDefaults: true }); renderResponsePreview(); descriptionNotice(); };
  $('vipGrantType').onchange = () => updateTypeFields('grant');
  $('vipConfirmOwnership').onchange = applyControls;
  for (const prefix of ['vipRewardDuration', 'vipGrantDuration']) $(`${prefix}Unit`).onchange = () => { updateDurationMax(prefix); if (prefix === 'vipRewardDuration') renderResponsePreview(); };
  for (const [, id] of RESPONSE_FIELDS) $(id).addEventListener('input', renderResponsePreview);
  for (const id of ['vipRewardTitle', 'vipRewardCost', 'vipRewardDurationAmount']) $(id).addEventListener('input', renderResponsePreview);
  $('vipResponsesEnabled').onchange = renderResponsePreview;
  $('vipResponsePreviewType').onchange = renderResponsePreview;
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
        if (visible && !document.hidden && !busy) void refresh().catch(() => {});
      }, 30000);
    }
  };
}
