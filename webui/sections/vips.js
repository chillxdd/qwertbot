const DURATION_UNITS = { minutes: 60, hours: 3600, days: 86400, weeks: 604800 };
const MAX_DURATION_SECONDS = 365 * 86400;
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
  let activeView = 'members';
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'your local time';

  function message(id, text = '', error = false) {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('bad', error);
  }

  function date(value) {
    const parsed = value ? new Date(value) : null;
    return parsed && Number.isFinite(parsed.getTime()) ? parsed.toLocaleString() : '—';
  }

  function duration(item) {
    const amount = Number(item.durationAmount);
    const unit = item.durationUnit;
    if (!DURATION_UNITS[unit] || !Number.isFinite(amount)) return 'Not configured';
    return `${amount.toLocaleString()} ${amount === 1 ? unit.slice(0, -1) : unit}`;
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
    document.querySelectorAll('#vipPanel [data-vip-write]').forEach((el) => {
      const action = el.dataset.vipAction || '';
      const allowed = ['edit-reward', 'pause-reward', 'reject-redemption'].includes(action) ? auth.canManageRewards
        : action === 'retry-redemption' ? auth.canManageRewards && auth.canManageVips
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
      if (filter === 'temporary' && (!item.managed || item.permanent || item.protected)) return false;
      if (filter === 'protected' && !(item.permanent || item.protected)) return false;
      return !query || `${item.username || ''} ${item.displayName || ''}`.toLowerCase().includes(query);
    });
    const rows = filtered.map((item) => {
      const protectedVip = Boolean(item.protected || item.permanent);
      const status = protectedVip ? badge(item.permanent ? 'Permanent' : 'Existing VIP', 'neutral')
        : badge(item.status === 'active' ? 'Temporary VIP' : String(item.status || 'Managed').replace(/_/g, ' '), item.lastError ? 'warn' : 'good');
      const actions = [];
      if (item.canExtend) actions.push(button('extend', item.userId, 'Extend'));
      if (item.canMakePermanent) actions.push(button('permanent', item.userId, 'Make Permanent'));
      if (item.canRevoke) actions.push(button('revoke', item.userId, 'Revoke', { danger: true }));
      return `<tr><td>${viewer(item)}</td><td>${status}${protectedVip ? '<div class="detail">Protected from automatic expiry</div>' : ''}${item.lastError ? `<div class="detail bad">${esc(item.lastError)}</div>` : ''}</td><td>${protectedVip ? 'No expiry' : `${esc(date(item.expiresAt))}<div class="detail">${esc(remaining(item.expiresAt))}</div>`}</td><td><div class="vip-row-actions">${actions.join('') || '<span class="detail">Read-only</span>'}</div></td></tr>`;
    });
    $('vipMembersBody').innerHTML = rows.join('') || `<tr><td colspan="4" class="vip-empty">${query || filter !== 'all' ? 'No VIPs match this filter.' : 'No VIPs to show yet. Create a reward or grant temporary VIP above.'}</td></tr>`;
    $('vipManagedCount').textContent = people.filter((item) => item.managed && !item.permanent && !item.protected).length;
    $('vipProtectedCount').textContent = people.filter((item) => item.permanent || item.protected).length;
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
      return `<article class="vip-reward-card"><div class="vip-reward-top"><div><div class="vip-reward-title"><strong>${esc(item.title || 'Untitled reward')}</strong>${badge(status, live ? 'good' : 'warn')}</div><div class="vip-reward-meta">${esc(Number(item.cost || 0).toLocaleString())} points · ${esc(duration(item))}</div></div><div class="vip-row-actions">${button('edit-reward', item.rewardId, configured ? 'Edit' : 'Configure VIP')}${configured ? button('pause-reward', item.rewardId, item.paused ? 'Resume' : 'Pause') : ''}</div></div>${item.prompt ? `<p class="detail">${esc(item.prompt)}</p>` : ''}${limits.length ? `<div class="detail">${esc(limits.join(' · '))}</div>` : ''}${!configured ? '<p class="detail warn">This reward belongs to QwertBot but has no VIP duration saved. Configure it before enabling VIP automation.</p>' : '<div class="detail">Repeat redemptions extend the viewer’s remaining VIP time.</div>'}${item.lastError ? `<div class="detail bad">${esc(item.lastError)}</div>` : ''}</article>`;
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
      if (item.canRetry) actions.push(button(manual ? 'retry-manual' : 'retry-redemption', item.redemptionId, 'Retry'));
      if (item.canReject) actions.push(button(manual ? 'close-manual' : 'reject-redemption', item.redemptionId, manual ? 'Close Request' : 'Reject & Refund', { danger: true }));
      return `<tr><td>${viewer(item)}<div class="detail">${esc(date(item.redeemedAt))}</div></td><td>${esc(item.rewardTitle || 'VIP reward')}</td><td>${badge(REDEMPTION_LABELS[item.status] || String(item.status || 'Unknown').replace(/_/g, ' '), tone)}${item.lastError ? `<div class="detail bad">${esc(item.lastError)}</div>` : ''}${item.expiresAt ? `<div class="detail">VIP expiry: ${esc(date(item.expiresAt))}</div>` : ''}</td><td><div class="vip-row-actions">${actions.join('') || '<span class="detail">—</span>'}</div></td></tr>`;
    }).join('') || `<tr><td colspan="4" class="vip-empty">${$('vipRedemptionFilter').value === 'attention' ? 'No redemptions need attention.' : 'Reward requests will appear here when viewers redeem a configured VIP reward.'}</td></tr>`;
  }

  function render() {
    renderAuthorization();
    renderMembers();
    renderRewards();
    renderRedemptions();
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

  function updateDurationMax(prefix) {
    const unitSeconds = DURATION_UNITS[$(`${prefix}Unit`).value] || 86400;
    $(`${prefix}Amount`).max = Math.floor(MAX_DURATION_SECONDS / unitSeconds);
  }

  function openReward(rewardId = null) {
    const reward = (state?.rewards || []).find((item) => item.rewardId === rewardId);
    editingRewardId = reward?.rewardId || null;
    $('vipRewardDialogTitle').textContent = reward ? reward.configured === false ? 'Configure VIP Reward' : 'Edit VIP Reward' : 'Create VIP Reward';
    $('vipRewardTitle').value = reward?.title || '7 Day VIP';
    $('vipRewardCost').value = reward?.cost ?? '';
    $('vipRewardPrompt').value = reward?.prompt ?? 'Temporary VIP access. Repeat redemptions extend your remaining VIP time.';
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
    openDialog('vipRewardDialog');
    $('vipRewardTitle').focus();
  }

  function openDuration(userId = null) {
    const person = (state?.vips || []).find((item) => item.userId === userId);
    extendingUserId = person?.userId || null;
    $('vipDurationDialogTitle').textContent = person ? `Extend ${person.displayName || person.username || 'VIP'}` : 'Grant Temporary VIP';
    $('vipGrantUsernameField').hidden = Boolean(person);
    $('vipGrantUsername').required = !person;
    $('vipGrantUsername').value = '';
    $('vipGrantDurationAmount').value = 7;
    $('vipGrantDurationUnit').value = 'days';
    $('vipDurationDescription').textContent = person
      ? `Adds time to the later of now or the current expiry (${date(person.expiresAt)}).`
      : 'Enter the Twitch username to receive temporary VIP. Existing and permanent VIPs remain protected.';
    $('vipSaveDurationBtn').textContent = person ? 'Extend VIP' : 'Grant VIP';
    message('vipDurationDialogMessage');
    updateDurationMax('vipGrantDuration');
    openDialog('vipDurationDialog');
    $(person ? 'vipGrantDurationAmount' : 'vipGrantUsername').focus();
  }

  async function mutate(url, body, { method = 'POST', target = 'vipMessage', success = 'Saved.', close = null } = {}) {
    if (busy) return;
    busy = true;
    applyControls();
    message(target, 'Applying...');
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
      message(target, err.message, true);
      if (target !== 'vipMessage') message('vipMessage', err.message, true);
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
        ...durationPayload('vipRewardDuration'),
        enabled: $('vipRewardEnabled').checked,
        paused: $('vipRewardPaused').checked,
        globalCooldownSeconds: Number($('vipRewardCooldown').value),
        maxPerStream: Number($('vipRewardMaxPerStream').value),
        maxPerUserPerStream: Number($('vipRewardMaxPerUser').value)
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
      const body = durationPayload('vipGrantDuration');
      if (!extendingUserId) body.username = $('vipGrantUsername').value.trim().replace(/^@/, '').toLowerCase();
      void mutate(extendingUserId ? `/vips/grants/${encodeURIComponent(extendingUserId)}/extend` : '/vips/grants', body, {
        target: 'vipDurationDialogMessage', success: extendingUserId ? 'VIP extension processed. Check the updated status below.' : 'Temporary VIP request processed. Check the VIP list for its status.', close: 'vipDurationDialog'
      });
    } catch (err) { message('vipDurationDialogMessage', err.message, true); }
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
    if (action === 'pause-reward') {
      const reward = (state?.rewards || []).find((item) => item.rewardId === id);
      if (reward) void mutate(`/vips/rewards/${encoded}`, { paused: !reward.paused }, { method: 'PATCH', success: reward.paused ? 'Reward resumed.' : 'Reward paused. Existing VIP expiry timers remain active.' });
    } else if (action === 'revoke') {
      if (window.confirm(`Remove VIP from ${name} now and cancel their automatic expiry?`)) void mutate(`/vips/grants/${encoded}/revoke`, {}, { success: 'VIP revocation processed. Check the status below.' });
    } else if (action === 'permanent') {
      if (window.confirm(`Keep ${name} as a permanent VIP? QwertBot will stop their automatic expiry.`)) void mutate(`/vips/grants/${encoded}/permanent`, {}, { success: 'VIP marked permanent. Automatic expiry is stopped.' });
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
  for (const prefix of ['vipRewardDuration', 'vipGrantDuration']) $(`${prefix}Unit`).onchange = () => updateDurationMax(prefix);
  for (const [buttonId, dialogId] of [['vipCancelRewardBtn', 'vipRewardDialog'], ['vipCloseRewardBtn', 'vipRewardDialog'], ['vipCancelDurationBtn', 'vipDurationDialog'], ['vipCloseDurationBtn', 'vipDurationDialog']]) {
    $(buttonId).onclick = () => { if (!busy) closeDialog(dialogId); };
  }
  for (const id of ['vipRewardDialog', 'vipDurationDialog']) {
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
