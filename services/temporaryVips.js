'use strict';
const { randomUUID } = require('node:crypto');
const context = require('./reliability/context');
const { withDistributedLock } = require('./reliability/distributedLock');
const { createVipStore } = require('./vipStore');
const { DEFAULT_VIP_RESPONSES, normalizeVipResponses, renderVipResponse, selectVipResponseOutcome } = require('./vipResponses');

const DURATION_UNITS = Object.freeze({ minutes: 60, hours: 3600, days: 86400, weeks: 604800 });
const MAX_DURATION_SECONDS = 365 * 86400;
const VERIFICATION_MAX_AGE_MS = 5 * 60000;
const NOTICE_LIFETIME_MS = 15 * 60000;
const MAX_ELIGIBILITY_HISTORY = 256;
const LEGACY_RESPONSES = Object.freeze({ ...DEFAULT_VIP_RESPONSES, enabled: false });
const WORK_STATES = ['pending', 'granting', 'fulfill_pending', 'refund_pending'];
const BLOCKING_STATES = ['granting', 'review', 'fulfill_pending'];
const TERMINAL_STATES = ['fulfilled', 'refunded', 'canceled', 'external_fulfilled', 'done', 'failed'];
const finiteTime = (value) => Number.isFinite(new Date(value).getTime()) ? new Date(value).getTime() : 0;
const unknownOutcome = (err) => Boolean(err?.outcomeUnknown || err?.deliveryState === 'UNKNOWN');
const messageOf = (err) => String(err?.message || err || 'Twitch operation failed.').slice(0, 700);
function problem(message, status = 400) { return Object.assign(new Error(message), { status, deliveryState: 'NOT_SENT' }); }
function integer(value, label, min, max) {
  if (value === '' || value === null || typeof value === 'boolean') throw problem(`${label} must be a whole number.`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) throw problem(`${label} must be a whole number between ${min} and ${max}.`);
  return result;
}
function normalizeDuration(input = {}) {
  const durationUnit = String(input.durationUnit || '').toLowerCase();
  if (!Object.hasOwn(DURATION_UNITS, durationUnit)) throw problem('Choose minutes, hours, days, or weeks.');
  const durationAmount = integer(input.durationAmount, 'Duration', 1, MAX_DURATION_SECONDS);
  const durationSeconds = durationAmount * DURATION_UNITS[durationUnit];
  if (durationSeconds > MAX_DURATION_SECONDS) throw problem('Each VIP duration must be between 1 minute and 365 days.');
  return { durationAmount, durationUnit, durationSeconds };
}
function vipTypeOf(record) {
  // Old v37.2 rewards/receipts are temporary. Only an explicit permanent grant
  // is permanent; a revoked/expired record with no expiry is never upgraded.
  return record?.vipType === 'permanent' || record?.status === 'permanent' ? 'permanent' : 'temporary';
}
function normalizeEntitlement(input = {}) {
  const vipType = input.vipType === undefined ? 'temporary' : String(input.vipType).trim().toLowerCase();
  if (!['temporary', 'permanent'].includes(vipType)) throw problem('VIP type must be Temporary VIP or Permanent VIP.');
  return vipType === 'permanent'
    ? { vipType, durationAmount: null, durationUnit: null, durationSeconds: null }
    : { vipType, ...normalizeDuration(input) };
}
function normalizeReward(input = {}, current = {}) {
  const merged = { ...current, ...input };
  const title = String(merged.title || '').trim();
  const prompt = String(merged.prompt || '').trim();
  if (!title || title.length > 45) throw problem('Reward title must contain 1–45 characters.');
  if (prompt.length > 200) throw problem('Reward description must be at most 200 characters.');
  for (const field of ['enabled', 'paused']) {
    if (Object.hasOwn(input, field) && typeof input[field] !== 'boolean') throw problem(`${field} must be true or false.`);
  }
  return { title, prompt, cost: integer(merged.cost, 'Channel Point cost', 1, 1000000000),
    ...normalizeEntitlement(merged), enabled: merged.enabled !== false, paused: merged.paused === true,
    responses: normalizeVipResponses(input.responses === undefined ? {} : input.responses,
      current.responses || (Object.keys(current).length ? LEGACY_RESPONSES : DEFAULT_VIP_RESPONSES)),
    globalCooldownSeconds: integer(merged.globalCooldownSeconds ?? 0, 'Reward cooldown', 0, 604800),
    maxPerStream: integer(merged.maxPerStream ?? 0, 'Per-stream limit', 0, 1000000000),
    maxPerUserPerStream: integer(merged.maxPerUserPerStream ?? 0, 'Per-viewer limit', 0, 1000000000) };
}
function rewardBody(config) {
  return { title: config.title, prompt: config.prompt, cost: config.cost,
    is_enabled: config.enabled, is_paused: config.paused, is_user_input_required: false,
    // Never auto-fulfill at redemption: points must remain refundable until VIP
    // assignment and its durable expiry have both been confirmed.
    should_redemptions_skip_request_queue: false,
    is_global_cooldown_enabled: config.globalCooldownSeconds > 0,
    ...(config.globalCooldownSeconds > 0 ? { global_cooldown_seconds: config.globalCooldownSeconds } : {}),
    is_max_per_stream_enabled: config.maxPerStream > 0,
    ...(config.maxPerStream > 0 ? { max_per_stream: config.maxPerStream } : {}),
    is_max_per_user_per_stream_enabled: config.maxPerUserPerStream > 0,
    ...(config.maxPerUserPerStream > 0 ? { max_per_user_per_stream: config.maxPerUserPerStream } : {}) };
}
function durationHistory(current, next, effectiveAt) {
  const history = Array.isArray(current?.durationHistory) && current.durationHistory.length
    ? [...current.durationHistory]
    : [{ effectiveAt: new Date(0), ...normalizeEntitlement(current || next) }];
  if (current && (vipTypeOf(current) !== next.vipType || Number(current.durationSeconds) !== Number(next.durationSeconds))) {
    history.push({ effectiveAt: new Date(effectiveAt), ...normalizeEntitlement(next) });
  }
  return history;
}
function durationAtRedemption(reward, redeemedAt) {
  const time = finiteTime(redeemedAt);
  const history = Array.isArray(reward.durationHistory) ? reward.durationHistory : [];
  let result = reward;
  for (const version of history) {
    if (finiteTime(version.effectiveAt) <= time) result = version;
  }
  return normalizeEntitlement(result);
}
function grantPeriod(grant, cutoff = null) {
  const start = finiteTime(grant?.grantedAt);
  if (!start || grant?.origin === 'external') return null;
  const vipType = vipTypeOf(grant);
  const expiry = vipType === 'temporary' ? finiteTime(grant.expiresAt) : 0;
  if (vipType === 'temporary' && !expiry) return null;
  let end = finiteTime(grant.revokedAt) || (vipType === 'temporary' ? expiry : 0);
  if (expiry && end) end = Math.min(expiry, end);
  if (cutoff && (!end || end > cutoff)) end = cutoff;
  if (!end && !['active', 'permanent', 'revoking', 'revoke_pending'].includes(grant.status)) return null;
  return { vipType, startedAt: new Date(start), endedAt: end ? new Date(end) : null,
    expiresAt: expiry ? new Date(expiry) : null, operationId: grant.lastOperationId || '' };
}
function closedGrantHistory(grant, cutoff) {
  const rows = [...(Array.isArray(grant?.eligibilityHistory) ? grant.eligibilityHistory : [])];
  const current = grantPeriod(grant, cutoff);
  if (current && (!current.endedAt || finiteTime(current.endedAt) > finiteTime(current.startedAt))) rows.push(current);
  let floor = finiteTime(grant?.eligibilityHistoryFloor);
  if (rows.length > MAX_ELIGIBILITY_HISTORY) {
    const dropped = rows.splice(0, rows.length - MAX_ELIGIBILITY_HISTORY);
    floor = Math.max(floor, ...dropped.map((row) => finiteTime(row.endedAt) || finiteTime(row.startedAt)));
  }
  return { eligibilityHistory: rows, eligibilityHistoryFloor: floor ? new Date(floor) : null };
}
function eligibilityFromStoredGrant(grant, at) {
  if (!grant || !at) return null;
  const periods = [...(Array.isArray(grant.eligibilityHistory) ? grant.eligibilityHistory : []), grantPeriod(grant)].filter(Boolean);
  const period = periods.reverse().find((row) => at >= finiteTime(row.startedAt) && (!row.endedAt || at < finiteTime(row.endedAt)));
  if (!period) return null;
  return { blocked: true, vipType: period.vipType, checkedAt: new Date(at), basis: 'saved_interval',
    expiresAt: period.expiresAt || null, remainingSeconds: period.vipType === 'temporary' ? Math.max(0, Math.ceil((finiteTime(period.expiresAt) - at) / 1000)) : null,
    grantOperationId: period.operationId || '' };
}

function createTemporaryVipManager({ channelName, getBroadcasterId, api, store: suppliedStore,
  now = () => Date.now(), withLock = withDistributedLock, operationContext = context,
  pollMs = 30000, scanMs = 60000, logger = console, sendResponseNotice = null, getResponseNoticeStatus = null } = {}) {
  if (!channelName || typeof getBroadcasterId !== 'function' || !api) throw new Error('VIP manager requires channelName, getBroadcasterId, and api.');
  const scope = String(channelName).trim().replace(/^#/, '').toLowerCase();
  const store = suppliedStore || createVipStore({ scope, now });
  let started = false;
  let timer = null;
  let wake = null;
  let maintenance = null;
  let lastScanAt = 0;
  let lastError = '';
  let noticeWake = null;
  let noticeWork = null;
  const inFlight = new Set();

  function tracked(promise) {
    inFlight.add(promise);
    promise.finally(() => inFlight.delete(promise)).catch(() => {});
    return promise;
  }
  function locked(fn, namespace = 'vips') {
    return tracked(operationContext.runOperation(() => withLock(`${namespace}:${scope}`, async (lease) => {
      const guard = async () => { await operationContext.assertOperation(); await lease.assertOwned(); };
      await guard();
      return fn(guard);
    })));
  }
  async function write(kind, id, patch, guard) { await guard(); return store.set(kind, id, patch); }
  const opWrite = (op, patch, guard) => {
    const changed = ['status', 'phase', 'applied', 'plannedExpiresAt', 'mode', 'baseRevision'].some((key) => Object.hasOwn(patch, key));
    if (changed && !Object.hasOwn(patch, 'recovery')) patch = { ...patch, recoveryGuard: null,
      ...(op.recovery ? { recovery: { ...op.recovery, verificationId: '', stale: true } } : {}) };
    if (Object.hasOwn(patch, 'status') && op.source !== 'manual' && op.responseSnapshot) patch = { ...patch, responseCheckPending: true,
      ...((patch.status !== op.status || !op.responseOutcomeAt) ? { responseOutcomeAt: new Date(now()) } : {}) };
    return write('redemption', op.id, patch, guard);
  };
  async function broadcasterId() {
    const result = String(await getBroadcasterId() || '');
    if (!/^\d+$/.test(result)) throw problem('Connect the configured broadcaster in Diagnostics before managing VIPs.', 403);
    return result;
  }
  function operationView(op, notices = []) {
    const applied = op.applied === true || op.phase === 'applied';
    const terminal = TERMINAL_STATES.includes(op.status);
    const vipType = vipTypeOf(op);
    const recovery = op.recovery || { verificationId: '', checkedAt: null, vipStatus: 'unknown', redemptionStatus: 'UNKNOWN', vipError: '', redemptionError: '' };
    const fresh = Boolean(recovery.verificationId && !recovery.stale && finiteTime(recovery.checkedAt) > 0 && now() - finiteTime(recovery.checkedAt) <= VERIFICATION_MAX_AGE_MS);
    const uncertain = !applied && op.phase === 'dispatched' && op.mode === 'add' && ['review', 'granting'].includes(op.status);
    const queueOpen = recovery.redemptionStatus === 'UNFULFILLED' || (op.source === 'manual' && recovery.redemptionStatus === 'NOT_APPLICABLE');
    const canConfirm = uncertain && fresh && queueOpen && recovery.vipStatus === 'present' && recovery.confirmationEligible === true;
    const canRetry = !terminal && ['pending', 'granting', 'review', 'refund_pending', 'fulfill_pending'].includes(op.status) &&
      (!uncertain || (fresh && queueOpen && recovery.vipStatus === 'absent')) && !(op.status === 'review' && applied);
    let recoveryReason = '';
    if (terminal) {
      if (op.status === 'canceled' || op.status === 'refunded') recoveryReason = 'Twitch canceled this redemption and returned its points. Any unconfirmed existing VIP was left unchanged.';
      else if (op.status === 'external_fulfilled') recoveryReason = 'Twitch already fulfilled this redemption. It cannot be refunded through the reward queue; check any unconfirmed VIP manually.';
    } else if (uncertain) {
      if (!fresh) recoveryReason = 'Verify Twitch status before choosing how to resolve the unconfirmed assignment.';
      else if (recovery.vipStatus === 'unknown' || !queueOpen) recoveryReason = 'Current Twitch status could not be confirmed. Verify again before confirming or retrying VIP assignment.';
      else if (recovery.vipStatus === 'absent') recoveryReason = 'The viewer is currently not a VIP. Retry can attempt this request again.';
      else if (canConfirm) recoveryReason = 'Twitch shows the viewer as a VIP, but membership alone does not prove who assigned it. Confirm only if this badge belongs to this request.';
      else recoveryReason = 'The saved VIP changed after this request. Confirming it would overwrite another grant, so review it manually.';
    } else if (op.status === 'review' && applied) recoveryReason = 'VIP was already assigned, but its saved state conflicts with recovery. Review it manually; QwertBot will not apply it again.';
    return { redemptionId: op.id, source: op.source || 'redemption', rewardId: op.rewardId || '',
      rewardTitle: op.rewardTitle || 'Manual VIP', userId: op.userId, username: op.username,
      displayName: op.displayName || op.username, status: op.status, twitchStatus: op.twitchStatus || '',
      vipType, durationAmount: op.durationAmount ?? null, durationUnit: op.durationUnit ?? null, durationSeconds: op.durationSeconds ?? null,
      redeemedAt: op.redeemedAt || op.createdAt, expiresAt: applied || op.phase === 'confirmed' ? op.plannedExpiresAt || null : null,
      lastError: op.lastError || '', recovery: { ...recovery, stale: !fresh }, recoveryReason,
      confirmation: op.confirmation ? { confirmedAt: op.confirmation.confirmedAt, actor: op.confirmation.actor,
        verificationId: op.confirmation.verificationId } : null,
      failureReason: op.failureReason || '', responseNotices: notices.map((row) => ({ outcome: row.outcome, status: row.status,
        lastError: row.lastError || '', sentAt: row.sentAt || null, availableAt: row.availableAt || null, createdAt: row.createdAt })),
      canVerify: !terminal || op.status === 'external_fulfilled', canConfirm, canRetry,
      canReject: !terminal && !applied && op.phase !== 'confirmed' && !['fulfill_pending'].includes(op.status) &&
        !['CANCELED', 'FULFILLED'].includes(recovery.redemptionStatus) };
  }
  function rewardView(saved, remote) {
    return { rewardId: saved?.rewardId || remote?.id, title: remote?.title ?? saved?.title ?? '',
      prompt: remote?.prompt ?? saved?.prompt ?? '', cost: remote?.cost ?? saved?.cost ?? 0,
      configured: Boolean(saved), enabled: remote?.is_enabled ?? saved?.enabled ?? false,
      paused: remote?.is_paused ?? saved?.paused ?? false,
      vipType: vipTypeOf(saved), durationAmount: vipTypeOf(saved) === 'permanent' ? null : saved?.durationAmount ?? 7,
      durationUnit: vipTypeOf(saved) === 'permanent' ? null : saved?.durationUnit ?? 'days',
      durationSeconds: vipTypeOf(saved) === 'permanent' ? null : saved?.durationSeconds ?? 604800,
      responses: normalizeVipResponses(saved?.responses || {}, saved ? LEGACY_RESPONSES : DEFAULT_VIP_RESPONSES),
      globalCooldownSeconds: remote ? (remote.global_cooldown_setting?.is_enabled ? remote.global_cooldown_setting.global_cooldown_seconds : 0) : saved?.globalCooldownSeconds || 0,
      maxPerStream: remote ? (remote.max_per_stream_setting?.is_enabled ? remote.max_per_stream_setting.max_per_stream : 0) : saved?.maxPerStream || 0,
      maxPerUserPerStream: remote ? (remote.max_per_user_per_stream_setting?.is_enabled ? remote.max_per_user_per_stream_setting.max_per_user_per_stream : 0) : saved?.maxPerUserPerStream || 0,
      lastError: remote?.should_redemptions_skip_request_queue ? 'This reward skips the request queue on Twitch. Save it here to restore refundable redemptions.' : saved?.lastError || '' };
  }

  async function createReward(input) {
    const config = normalizeReward(input);
    return locked(async (guard) => {
      const owner = await broadcasterId();
      await guard();
      // Create disabled first. A crash before the mapping is saved can only
      // leave a disabled, app-owned reward, which Configure can safely recover.
      const body = rewardBody({ ...config, enabled: false });
      delete body.is_paused; // Create Custom Reward does not accept is_paused.
      let remote;
      try { remote = await api.createReward(body); }
      catch (err) {
        if (unknownOutcome(err)) throw problem('Twitch may have created a disabled reward. Refresh VIP Rewards and configure the matching reward before creating another one.', 409);
        throw err;
      }
      const rewardId = String(remote?.id || '');
      if (!rewardId) throw problem('Twitch did not return a reward ID. Refresh rewards before trying again.', 502);
      let saved;
      try {
        saved = await write('reward', rewardId, { ...config, rewardId, broadcasterId: owner, enabled: false,
          configuredAt: new Date(now()), durationHistory: durationHistory(null, config, now()), lastError: '' }, guard);
      } catch (err) {
        throw problem('The disabled Twitch reward was created, but its VIP settings could not be saved. Refresh and configure that reward; do not create a duplicate.', 503);
      }
      try {
        await guard();
        remote = await api.updateReward(rewardId, rewardBody(config));
        saved = await write('reward', rewardId, { ...config, lastError: '' }, guard);
      } catch (err) {
        await write('reward', rewardId, { lastError: messageOf(err) }, guard);
        throw problem(`Reward saved, but Twitch settings need another attempt: ${messageOf(err)} Refresh and edit this reward.`, err.status || 502);
      }
      schedule();
      return { reward: rewardView(saved, remote), message: 'VIP reward created.' };
    });
  }
  async function updateReward(rewardId, input) {
    return locked(async (guard) => {
      const owner = await broadcasterId();
      const saved = await store.get('reward', rewardId);
      const remotes = await api.listRewards({ onlyManageable: true });
      const remote = remotes.find((item) => item.id === rewardId);
      if (!remote) throw problem('Only rewards created by this QwertBot Twitch application can be configured here.', 404);
      const config = normalizeReward(input, { ...rewardView(saved, remote), ...(saved || {}) });
      if (saved && saved.broadcasterId !== owner) throw problem('The reward belongs to a different broadcaster.', 409);
      const changingEntitlement = !saved || vipTypeOf(saved) !== config.vipType || Number(saved.durationSeconds) !== Number(config.durationSeconds);
      if (changingEntitlement && remote.is_enabled !== false && remote.is_paused !== true) {
        // Hold new purchases while the visible reward and durable entitlement
        // move together. A failed/ambiguous pause must never install a downgrade
        // behind a still-redeemable Permanent VIP title or description.
        let paused;
        try { await guard(); paused = await api.updateReward(rewardId, { is_paused: true }); }
        catch (err) { throw problem(`VIP settings were not changed because Twitch did not confirm the reward pause. Refresh and retry: ${messageOf(err)}`, err.status || 502); }
        if (paused?.is_paused !== true) throw problem('VIP settings were not changed because Twitch did not confirm the reward pause. Refresh and retry.', 502);
      }
      // Once paused, save the new mapping before publishing matching Twitch
      // fields and resuming. A database failure leaves the reward paused.
      await write('reward', rewardId, { ...config, rewardId, broadcasterId: owner,
        configuredAt: saved?.configuredAt || new Date(now()), durationHistory: durationHistory(saved, config, now()), lastError: '' }, guard);
      let updated;
      try { await guard(); updated = await api.updateReward(rewardId, rewardBody(config)); }
      catch (err) { await write('reward', rewardId, { lastError: messageOf(err) }, guard); throw err; }
      schedule();
      return { reward: rewardView(await store.get('reward', rewardId), updated), message: 'VIP reward updated.' };
    });
  }

  async function acceptRedemption(event) {
    const rewardId = String(event?.reward?.id || '');
    const id = String(event?.id || '');
    const userId = String(event?.user_id || '');
    if (!rewardId || !id || !/^\d+$/.test(userId) || id.length > 200 || rewardId.length > 200) return { ignored: true };
    const reward = await store.get('reward', rewardId);
    if (!reward || String(event.broadcaster_user_id || event.broadcaster_id || '') !== String(reward.broadcasterId)) return { ignored: true };
    const twitchStatus = String(event.status || '').toUpperCase();
    if (!['UNFULFILLED', 'FULFILLED', 'CANCELED'].includes(twitchStatus)) return { ignored: true };
    // This method is intentionally DB-only and valid on a standby instance.
    // Twitch is acknowledged only after a majority-written receipt exists.
    const existing = await store.get('redemption', id);
    if (existing && (existing.rewardId !== rewardId || existing.userId !== userId)) throw problem('Redemption identity changed.', 409);
    const redeemedAt = finiteTime(event.redeemed_at) || now();
    const savedGrant = existing ? null : await store.get('grant', userId);
    const matchingGrant = savedGrant?.broadcasterId === reward.broadcasterId ? savedGrant : null;
    const eligibilityAtRedemption = eligibilityFromStoredGrant(matchingGrant, redeemedAt) ||
      (matchingGrant?.eligibilityHistoryFloor && redeemedAt < finiteTime(matchingGrant.eligibilityHistoryFloor)
        ? { blocked: true, basis: 'history_unavailable', checkedAt: new Date(redeemedAt) } : null);
    const row = await store.insert('redemption', id, { source: 'redemption', rewardId,
      rewardTitle: String(event.reward.title || reward.title).slice(0, 45), broadcasterId: reward.broadcasterId,
      rewardCost: Number.isSafeInteger(event.reward.cost) ? event.reward.cost : Number(reward.cost || 0),
      userId, username: String(event.user_login || '').toLowerCase(), displayName: String(event.user_name || event.user_login || '').slice(0, 100),
      ...durationAtRedemption(reward, event.redeemed_at || new Date(now())),
      eligibilityAtRedemption, responseSnapshot: normalizeVipResponses(reward.responses || {}, LEGACY_RESPONSES), responseCheckPending: true,
      status: twitchStatus === 'CANCELED' ? 'canceled' : twitchStatus === 'FULFILLED' ? 'external_fulfilled' : 'pending',
      twitchStatus, redeemedAt: new Date(redeemedAt),
      attempts: 0, availableAt: new Date(now()), lastError: '' });
    // Do not overwrite durable lifecycle states with out-of-order notifications.
    // Settlement always reads Twitch's current status before mutating anything.
    if (row && !TERMINAL_STATES.includes(row.status) && twitchStatus !== 'UNFULFILLED') {
      await store.set('redemption', id, { observedTwitchStatus: twitchStatus, availableAt: new Date(now()) });
    }
    schedule();
    return { accepted: true, duplicate: Boolean(existing), redemptionId: id };
  }

  async function retryLater(op, err, guard, status = op.status) {
    const attempts = Number(op.attempts || 0) + 1;
    const delay = Math.max(Number(err?.retryAfterMs || 0), Math.min(900000, 5000 * 2 ** Math.min(attempts, 7)));
    return opWrite(op, { status, attempts, availableAt: new Date(now() + delay), lastError: messageOf(err) }, guard);
  }
  async function markReview(op, reason, guard) {
    return opWrite(op, { status: 'review', lastError: messageOf(reason), availableAt: null }, guard);
  }
  async function liveRedemption(op) {
    if (op.source === 'manual') return { status: 'UNFULFILLED' };
    const current = await api.getRedemption(op.rewardId, op.id);
    if (String(current.user_id || '') !== String(op.userId) ||
      String(current.broadcaster_id || '') !== String(op.broadcasterId)) {
      throw problem('Twitch redemption identity does not match its saved VIP request. No VIP action was taken.', 409);
    }
    return current;
  }
  async function finishStatus(op, target, guard) {
    try {
      await guard();
      await api.updateRedemption(op.rewardId, op.id, target);
      return true;
    } catch (err) {
      // Setting the same terminal status is safe to reconcile through GET after
      // a lost response; a refund is never reported before it is confirmed.
      try { const current = await liveRedemption(op); if (String(current.status).toUpperCase() === target) return true; }
      catch (_) { /* Keep the original error and retry the persisted obligation. */ }
      throw err;
    }
  }
  async function settleRefund(op, current, guard) {
    if (op.source === 'manual') return opWrite(op, { status: 'failed', availableAt: null }, guard);
    const state = String(current.status).toUpperCase();
    if (state === 'FULFILLED') return markReview(op, `${op.lastError || 'VIP assignment failed.'} Twitch already fulfilled this redemption; its points cannot now be refunded by the API.`, guard);
    if (state !== 'CANCELED') {
      try { await finishStatus(op, 'CANCELED', guard); }
      catch (err) { return retryLater(op, err, guard, 'refund_pending'); }
    }
    return opWrite(op, { status: 'refunded', twitchStatus: 'CANCELED', availableAt: null, completedAt: new Date(now()) }, guard);
  }
  async function assignmentFailed(op, err, current, guard, failureReason = op.failureReason || 'assignmentFailed') {
    const updated = await opWrite(op, { status: op.source === 'manual' ? 'failed' : 'refund_pending',
      failureReason, lastError: messageOf(err), availableAt: new Date(now()) }, guard);
    return op.source === 'manual' ? updated : settleRefund(updated, current, guard);
  }

  async function pendingForUser(userId, excludingId = '') {
    const rows = await store.list('redemption', { userId, status: { $in: BLOCKING_STATES } }, { limit: 100 });
    return rows.filter((row) => row.id !== excludingId);
  }
  async function ensureUserReady(userId, guard, excludingId = '') {
    for (const row of await pendingForUser(userId, excludingId)) {
      if (row.status !== 'review') await processOperation(row, guard);
      const current = await store.get('redemption', row.id);
      if (BLOCKING_STATES.includes(current?.status)) throw problem('This viewer has an unresolved VIP operation. Resolve it in Redemption History before changing their VIP.', 409);
    }
  }
  async function applyConfirmed(op, guard) {
    const current = await store.get('grant', op.userId);
    const vipType = vipTypeOf(op);
    if (current?.lastOperationId !== op.id) {
      if (Number(current?.revision || 0) !== Number(op.baseRevision || 0)) return markReview(op, 'The VIP changed while this operation was pending. Review it before applying another duration.', guard);
      const startsAt = op.mode === 'upgrade' ? finiteTime(op.confirmedAt) || now() : finiteTime(op.grantedAt) || now();
      const history = ['add', 'upgrade'].includes(op.mode) ? closedGrantHistory(current, startsAt) : {};
      await write('grant', op.userId, { userId: op.userId, username: op.username, displayName: op.displayName,
        broadcasterId: op.broadcasterId, managed: true, vipType, origin: 'qwertbot',
        status: vipType === 'permanent' ? 'permanent' : 'active', expiresAt: vipType === 'permanent' ? null : op.plannedExpiresAt,
        grantedAt: new Date(startsAt), revokedAt: null, ...history,
        revision: Number(op.baseRevision || 0) + 1, lastOperationId: op.id, lastError: '',
        revokeReason: '', availableAt: null, lastRewardTitle: op.rewardTitle || 'Manual VIP' }, guard);
    }
    return opWrite(op, { status: op.source === 'manual' ? 'done' : 'fulfill_pending', phase: 'applied', applied: true,
      availableAt: op.source === 'manual' ? null : new Date(now()), lastError: '',
      ...(op.source === 'manual' ? { completedAt: new Date(now()) } : {}) }, guard);
  }
  async function rollbackCanceled(op, guard) {
    const grant = await store.get('grant', op.userId);
    const complete = () => opWrite(op, { status: 'refunded', twitchStatus: 'CANCELED', availableAt: null,
      completedAt: new Date(now()), lastError: 'The redemption was canceled. Its VIP assignment or extension was reversed.' }, guard);
    if (grant?.lastOperationId === `${op.id}:rollback` || (grant?.lastOperationId === op.id &&
      !grant.managed && ['expired', 'revoked'].includes(grant.status))) return complete();
    if (!grant?.managed || grant.lastOperationId !== op.id || !['active', 'permanent', 'revoking', 'revoke_pending'].includes(grant.status)) {
      return markReview(op, 'The redemption was canceled after VIP assignment, but the VIP has since changed. Review it manually; QwertBot left the current VIP untouched.', guard);
    }
    if (['extend', 'upgrade'].includes(op.mode) && op.previousExpiresAt) {
      await write('grant', op.userId, { vipType: 'temporary', managed: true, status: 'active', expiresAt: op.previousExpiresAt, revision: grant.revision + 1,
        lastOperationId: `${op.id}:rollback`, lastError: '' }, guard);
    } else {
      const removed = await revokeGrant(grant, 'canceled_redemption', guard);
      if (removed.status === 'revoke_pending') return retryLater(op, 'The points were refunded; VIP removal is pending. QwertBot will retry removal.', guard, 'fulfill_pending');
    }
    return complete();
  }
  async function settleFulfillment(op, current, guard) {
    const state = String(current.status).toUpperCase();
    if (state === 'CANCELED') return rollbackCanceled(op, guard);
    if (state !== 'FULFILLED') {
      try { await finishStatus(op, 'FULFILLED', guard); }
      catch (err) { return retryLater(op, err, guard, 'fulfill_pending'); }
    }
    return opWrite(op, { status: 'fulfilled', twitchStatus: 'FULFILLED', completedAt: new Date(now()), availableAt: null, lastError: '' }, guard);
  }

  async function rejectIneligible(op, eligibility, current, guard) {
    op = await opWrite(op, { eligibilityAtRedemption: eligibility }, guard);
    if (eligibility.basis === 'history_unavailable') return assignmentFailed(op,
      'This old request predates retained VIP eligibility history. It was refunded rather than queued as a new VIP.', current, guard);
    if (eligibility.basis === 'removal_pending') return assignmentFailed(op,
      'A previous VIP removal is still pending. Wait for it to finish before redeeming again.', current, guard);
    const type = eligibility.vipType === 'temporary' ? 'Temporary' : 'Permanent';
    return assignmentFailed(op, `${type} VIP was already active for this request. Existing VIP time and status were left unchanged.`,
      current, guard, type === 'Temporary' ? 'alreadyTemporary' : 'alreadyPermanent');
  }
  function membershipEligibility(saved, owner) {
    const matching = saved?.broadcasterId === owner ? saved : null;
    const vipType = matching && vipTypeOf(matching) === 'temporary' && matching.managed &&
      ['active', 'revoking', 'revoke_pending'].includes(matching.status) ? 'temporary' : 'permanent';
    return { blocked: true, vipType, basis: 'current_membership', checkedAt: new Date(now()),
      expiresAt: vipType === 'temporary' ? matching.expiresAt : null,
      remainingSeconds: vipType === 'temporary' ? Math.max(0, Math.ceil((finiteTime(matching.expiresAt) - now()) / 1000)) : null,
      grantOperationId: matching?.lastOperationId || '' };
  }
  async function rewardEligibility(op, owner) {
    if (op.eligibilityAtRedemption?.blocked) return op.eligibilityAtRedemption;
    const saved = await store.get('grant', op.userId);
    const matching = saved?.broadcasterId === owner ? saved : null;
    const at = finiteTime(op.redeemedAt) || now();
    const historical = eligibilityFromStoredGrant(matching, at);
    if (historical) return historical;
    if (matching?.eligibilityHistoryFloor && at < finiteTime(matching.eligibilityHistoryFloor)) return { blocked: true, basis: 'history_unavailable', checkedAt: new Date(at) };
    // An old prepared extension/upgrade proved there was a Temporary VIP when
    // it was planned. The new reward policy refunds unapplied plans instead.
    if (['extend', 'upgrade'].includes(op.mode)) return { blocked: true, vipType: 'temporary', basis: 'old_extension_plan',
      checkedAt: op.createdAt || new Date(at), expiresAt: op.previousExpiresAt || null,
      remainingSeconds: Math.max(0, Math.ceil((finiteTime(op.previousExpiresAt) - at) / 1000)) };
    const live = await api.getVip(op.userId);
    if (live) return membershipEligibility(matching, owner);
    if (matching?.managed && ['revoking', 'revoke_pending'].includes(matching.status)) {
      return { blocked: true, basis: 'removal_pending', checkedAt: new Date(now()) };
    }
    return null;
  }
  async function processOperationState(input, guard) {
    let op = await store.get('redemption', input.id);
    if (!op || TERMINAL_STATES.includes(op.status) || op.status === 'review') return op;
    let owner;
    try { owner = await broadcasterId(); }
    catch (err) { return retryLater(op, err, guard); }
    if (op.broadcasterId !== owner) return markReview(op, 'The saved VIP request belongs to a different broadcaster. No action was taken on the connected channel.', guard);
    let current;
    try { current = await liveRedemption(op); }
    catch (err) { return retryLater(op, err, guard); }
    const twitchStatus = String(current.status).toUpperCase();
    if (op.status === 'refund_pending') return settleRefund(op, current, guard);
    if (op.status === 'fulfill_pending') return settleFulfillment(op, current, guard);
    const grant = await store.get('grant', op.userId);
    if (grant?.lastOperationId === op.id) {
      op = await applyConfirmed(op, guard);
      return op.status === 'fulfill_pending' ? settleFulfillment(op, current, guard) : op;
    }
    if (op.phase === 'confirmed') {
      op = await applyConfirmed(op, guard);
      return op.status === 'fulfill_pending' ? settleFulfillment(op, current, guard) : op;
    }
    if (op.phase === 'dispatched') {
      // A crashed/lost Add VIP response does not prove this application owns a
      // now-visible badge. Never schedule its removal or blindly add it again.
      return markReview(op, 'VIP assignment may have reached Twitch, but confirmation was lost. Check the viewer in Twitch. Retry only if they are not a VIP; Reject refunds points and leaves any existing VIP untouched.', guard);
    }
    if (twitchStatus !== 'UNFULFILLED') return opWrite(op, { status: twitchStatus === 'CANCELED' ? 'canceled' : 'external_fulfilled', twitchStatus,
      availableAt: null, lastError: twitchStatus === 'FULFILLED' ? 'Someone fulfilled this request outside QwertBot before VIP assignment. Check the viewer manually.' : '' }, guard);
    if (op.source !== 'manual') {
      let eligibility;
      try { eligibility = await rewardEligibility(op, owner); }
      catch (err) {
        if ([401, 403, 404].includes(Number(err.status))) return assignmentFailed(op, err, current, guard);
        return retryLater(op, err, guard, op.status);
      }
      if (eligibility) return rejectIneligible(op, eligibility, current, guard);
    }
    try { await ensureUserReady(op.userId, guard, op.id); }
    catch (err) { return retryLater(op, err, guard, 'pending'); }
    if (!op.phase) {
      let live;
      try { live = await api.getVip(op.userId); }
      catch (err) {
        if ([401, 403, 404].includes(Number(err.status))) return assignmentFailed(op, err, current, guard);
        return retryLater(op, err, guard, 'pending');
      }
      const saved = await store.get('grant', op.userId);
      if (saved?.managed && ['revoking', 'revoke_pending'].includes(saved.status)) {
        if (op.source !== 'manual') return rejectIneligible(op, { blocked: true, basis: 'removal_pending', checkedAt: new Date(now()) }, current, guard);
        return retryLater(op, 'A previous VIP removal is still pending. This request will wait until that removal is confirmed.', guard, 'pending');
      }
      const owned = Boolean(op.source === 'manual' && live && saved?.managed && saved.status === 'active' && vipTypeOf(saved) === 'temporary' && saved.broadcasterId === owner);
      if (live && op.source !== 'manual') return rejectIneligible(op, membershipEligibility(saved, owner), current, guard);
      if (live && !owned) return assignmentFailed(op, 'The viewer already has Permanent VIP or a VIP added outside this request. Their current badge was left unchanged.', current, guard);
      const base = owned ? Math.max(now(), finiteTime(saved.expiresAt)) : now();
      const permanent = vipTypeOf(op) === 'permanent';
      const expiry = permanent ? null : base + op.durationSeconds * 1000;
      if (!permanent && (!Number.isFinite(expiry) || expiry > 8640000000000000)) return assignmentFailed(op, 'The combined VIP duration is too large.', current, guard);
      op = await opWrite(op, { status: 'granting', phase: 'prepared', mode: owned ? (permanent ? 'upgrade' : 'extend') : 'add',
        vipType: vipTypeOf(op), plannedExpiresAt: permanent ? null : new Date(expiry), previousExpiresAt: owned ? saved.expiresAt : null,
        previousVipType: owned ? 'temporary' : null, baseRevision: Number(saved?.revision || 0),
        baseGrantLastOperationId: saved?.lastOperationId || '', grantedAt: saved?.grantedAt || new Date(now()), lastError: '' }, guard);
    }
    if (op.mode === 'add') {
      // Recheck before the first dispatch, including after a prepared-stage
      // restart. A manually added VIP must never acquire an automatic expiry.
      let live;
      try { live = await api.getVip(op.userId); }
      catch (err) { return retryLater(op, err, guard); }
      if (live && op.source !== 'manual') return rejectIneligible(op, membershipEligibility(await store.get('grant', op.userId), owner), current, guard);
      if (live) return assignmentFailed(op, 'The viewer became a VIP before QwertBot assigned it. Their current badge was left unchanged.', current, guard);
      op = await opWrite(op, { phase: 'dispatched', attemptedAt: new Date(now()) }, guard);
      try { await guard(); await api.addVip(op.userId); }
      catch (err) {
        if (unknownOutcome(err)) return markReview(op, 'VIP assignment may have reached Twitch, but confirmation was lost. Retry only after checking that the viewer is not a VIP. Reject refunds points without removing any existing VIP.', guard);
        if (err?.cancelled) throw err;
        if (err?.retryable || Number(err.status) === 429) return retryLater(await opWrite(op, { phase: 'prepared' }, guard), err, guard, 'granting');
        return assignmentFailed(op, err, current, guard);
      }
    } else {
      const saved = await store.get('grant', op.userId);
      if (!saved?.managed || saved.status !== 'active' || vipTypeOf(saved) !== 'temporary' || Number(saved.revision || 0) !== Number(op.baseRevision || 0)) {
        return markReview(op, 'The Temporary VIP changed before this request was applied. Review the request before retrying.', guard);
      }
      try {
        if (!await api.getVip(op.userId)) return assignmentFailed(op, 'The viewer is no longer a VIP on Twitch. The requested change was not applied.', current, guard);
      } catch (err) { return retryLater(op, err, guard); }
    }
    // A durable confirmed stage distinguishes a successful API result from a
    // dispatched request whose outcome is unknown after a restart.
    // A delayed/rate-limited assignment still receives its full duration. Once
    // this confirmed checkpoint exists, recovery retains this exact expiry.
    const confirmedAt = now();
    op = await opWrite(op, { phase: 'confirmed', confirmedAt: new Date(confirmedAt), plannedExpiresAt: vipTypeOf(op) === 'permanent' ? null : new Date(
      (op.mode === 'extend' ? Math.max(confirmedAt, finiteTime(op.previousExpiresAt)) : confirmedAt) + op.durationSeconds * 1000),
      grantedAt: op.mode === 'add' ? new Date(confirmedAt) : op.grantedAt }, guard);
    op = await applyConfirmed(op, guard);
    return op.status === 'fulfill_pending' ? settleFulfillment(op, current, guard) : op;
  }
  async function processOperation(input, guard) {
    const result = await processOperationState(input, guard);
    await stageResponseNoticeSafely(result, guard);
    return result;
  }

  async function stageResponseNoticeSafely(op, guard) {
    if (!op || op.source === 'manual' || !op.responseSnapshot || !op.responseCheckPending) return;
    try {
      const outcome = selectVipResponseOutcome(op);
      const text = outcome ? renderVipResponse(op.responseSnapshot, outcome, {
        user: op.username, display_name: op.displayName, reward: op.rewardTitle, vip_type: vipTypeOf(op),
        duration: op.durationSeconds, remaining: op.eligibilityAtRedemption?.remainingSeconds,
        expires_at: outcome === 'alreadyTemporary' ? op.eligibilityAtRedemption?.expiresAt : op.plannedExpiresAt,
        points: op.rewardCost, reason: op.failureReason
      }) : '';
      if (text) {
        const outcomeAt = finiteTime(op.completedAt) || finiteTime(op.responseOutcomeAt) || finiteTime(op.updatedAt) || finiteTime(op.createdAt) || now();
        const expiresAt = outcomeAt + NOTICE_LIFETIME_MS;
        const expired = expiresAt <= now();
        await guard();
        await store.insert('notice', `${op.id}:${outcome}`, { redemptionId: op.id, broadcasterId: op.broadcasterId,
          rewardId: op.rewardId, channelName: scope, outcome, text,
          key: `vip-response:${scope}:${op.broadcasterId}:${op.id}:${outcome}`, status: expired ? 'expired' : 'pending', attempts: 0,
          availableAt: expired ? null : new Date(now()), expiresAt: new Date(expiresAt),
          lastError: expired ? 'This unsent chat response passed its 15-minute delivery window.' : '' });
      }
      await write('redemption', op.id, { responseCheckPending: false }, guard);
      if (text) scheduleResponseNotices();
    } catch (err) {
      // The receipt already contains its durable VIP/refund result and a flag
      // to retry notice staging. A chat bookkeeping error cannot undo either.
      if (!err?.cancelled) logger.warn('[VIP Response] Notice staging pending:', messageOf(err));
    }
  }
  async function noticeStillRelevant(notice, verifyMembership = false) {
    if (finiteTime(notice.expiresAt) <= now()) return false;
    const [op, reward] = await Promise.all([store.get('redemption', notice.redemptionId), store.get('reward', notice.rewardId)]);
    if (!op?.responseSnapshot || op.responseSnapshot.enabled !== true || op.source === 'manual' ||
      selectVipResponseOutcome(op) !== notice.outcome || op.broadcasterId !== notice.broadcasterId) return false;
    // Disabling responses (or silencing this outcome) stops unsent notices
    // immediately. Other template edits apply only to new receipt snapshots.
    if (reward?.responses?.enabled !== true || typeof reward.responses[notice.outcome] !== 'string' || !reward.responses[notice.outcome].trim()) return false;
    if (notice.outcome === 'success') {
      const grant = await store.get('grant', op.userId);
      if (!grant?.managed || grant.lastOperationId !== op.id || grant.broadcasterId !== op.broadcasterId || vipTypeOf(grant) !== vipTypeOf(op)) return false;
      const active = vipTypeOf(op) === 'permanent' ? grant.status === 'permanent' : grant.status === 'active' && finiteTime(grant.expiresAt) > now();
      if (!active) return false;
      // A moderator may remove a badge directly on Twitch while chat is
      // unavailable. Verify only immediately before a new success message;
      // membership lookup failure defers chat without affecting the receipt.
      if (verifyMembership) {
        if (!await api.getVip(op.userId)) return false;
        // VIP administration uses a separate lock from chat. Recheck the
        // durable state after the network read in case it changed meanwhile.
        return noticeStillRelevant(notice, false);
      }
    }
    return true;
  }
  async function responseLedger(notice) {
    if (typeof getResponseNoticeStatus !== 'function') return null;
    return getResponseNoticeStatus(notice.key);
  }
  async function flushResponseNotices() {
    if (noticeWork) return noticeWork;
    noticeWork = locked(async (guard) => {
      const deadline = new Date(now());
      const [expired, pending, uncertain] = await Promise.all([
        store.list('notice', { status: { $in: ['pending', 'sending', 'unknown'] }, expiresAt: { $lte: deadline } }, { limit: 100 }),
        store.list('notice', { status: 'pending', expiresAt: { $gt: deadline },
          $or: [{ availableAt: null }, { availableAt: { $lte: deadline } }] }, { limit: 100, sort: { availableAt: 1, createdAt: 1 } }),
        store.list('notice', { status: { $in: ['sending', 'unknown'] }, expiresAt: { $gt: deadline },
          $or: [{ availableAt: null }, { availableAt: { $lte: deadline } }] }, { limit: 100, sort: { availableAt: 1, createdAt: 1 } })
      ]);
      for (const notice of expired) {
        const unknown = notice.status !== 'pending';
        let ledger = null;
        if (unknown) {
          // Reconcile one last durable result before retiring this receipt.
          // A saved sent checkpoint still proves delivery after its deadline.
          try { ledger = await responseLedger(notice); } catch (_) { /* Retain uncertainty; never resend. */ }
        }
        if (ledger?.state === 'sent') {
          await write('notice', notice.id, { status: 'sent', sentAt: ledger.sentAt || null, availableAt: null, lastError: '' }, guard);
        } else if (ledger?.recoveryClosed) {
          await write('notice', notice.id, { status: 'superseded', availableAt: null,
            lastError: 'This chat delivery was closed in Diagnostics and will not be retried.' }, guard);
        } else {
          const unconfirmed = unknown && !['prepared', 'not_sent'].includes(ledger?.state);
          await write('notice', notice.id, { status: unconfirmed ? 'unknown_expired' : 'expired', availableAt: null,
            lastError: unconfirmed ? 'Chat delivery remains unconfirmed after its 15-minute window. It will not be resent.' :
              'This unsent chat response passed its 15-minute delivery window.' }, guard);
        }
      }
      // Separate budgets let due responses proceed even when old uncertain
      // deliveries await Diagnostics review or another response is backed off.
      const rows = [...pending, ...uncertain];
      for (let notice of rows) {
        await guard();
        if (['sending', 'unknown'].includes(notice.status)) {
          // A process may have stopped after chat accepted the send. Only a
          // durable ledger result (including deliberate Diagnostics review)
          // can establish that it was sent or definitely never sent.
          let ledger;
          try { ledger = await responseLedger(notice); }
          catch (err) {
            await write('notice', notice.id, { status: 'unknown', availableAt: new Date(now() + pollMs),
              lastError: `Delivery status could not be verified: ${messageOf(err)}` }, guard);
            continue;
          }
          if (ledger?.state === 'sent') {
            await write('notice', notice.id, { status: 'sent', sentAt: ledger.sentAt || new Date(now()), availableAt: null, lastError: '' }, guard);
            continue;
          }
          if (ledger?.recoveryClosed) {
            await write('notice', notice.id, { status: 'superseded', availableAt: null, lastError: 'This chat delivery was closed in Diagnostics and will not be retried.' }, guard);
            continue;
          }
          if (!ledger || !['prepared', 'not_sent'].includes(ledger.state)) {
            await write('notice', notice.id, { status: 'unknown', availableAt: new Date(now() + pollMs),
              lastError: 'Chat may already have received this response. No automatic resend without a confirmed unsent delivery.' }, guard);
            continue;
          }
          notice = await write('notice', notice.id, { status: 'pending', availableAt: new Date(now()), lastError: '' }, guard);
        }
        if (finiteTime(notice.expiresAt) <= now()) {
          await write('notice', notice.id, { status: 'expired', availableAt: null, lastError: 'This unsent chat response passed its 15-minute delivery window.' }, guard);
          continue;
        }
        if (finiteTime(notice.availableAt) > now()) continue;
        if (!await noticeStillRelevant(notice)) {
          await write('notice', notice.id, { status: 'superseded', availableAt: null, lastError: '' }, guard);
          continue;
        }
        if (typeof sendResponseNotice !== 'function') {
          await write('notice', notice.id, { status: 'pending', availableAt: new Date(now() + 30000),
            lastError: 'Chat response delivery is not available. VIP and refund processing are unaffected.' }, guard);
          continue;
        }
        const attempts = Number(notice.attempts || 0) + 1;
        notice = await write('notice', notice.id, { status: 'sending', attempts, attemptedAt: new Date(now()) }, guard);
        try {
          await guard();
          await sendResponseNotice({ key: notice.key, text: notice.text, channelName: notice.channelName,
            broadcasterId: notice.broadcasterId, redemptionId: notice.redemptionId, outcome: notice.outcome,
            beforeSend: async () => {
              try { return await noticeStillRelevant(notice, true); }
              catch (err) { err.deliveryState = 'NOT_SENT'; throw err; }
            } });
          await write('notice', notice.id, { status: 'sent', sentAt: new Date(now()), availableAt: null, lastError: '' }, guard);
        } catch (err) {
          if (err?.noticeObsolete) {
            await write('notice', notice.id, { status: 'superseded', availableAt: null, lastError: '' }, guard);
          } else if (err?.deliveryState === 'NOT_SENT') {
            await write('notice', notice.id, { status: 'pending',
              availableAt: new Date(now() + Math.max(Number(err.retryAfterMs || 0), Math.min(60000, 1000 * 2 ** Math.min(attempts, 6)))),
              lastError: messageOf(err) }, guard);
          } else {
            await write('notice', notice.id, { status: 'unknown', availableAt: new Date(now() + pollMs),
              lastError: `Chat delivery is unconfirmed; it will not be blindly resent. ${messageOf(err)}` }, guard);
          }
        }
      }
    }, 'vip-responses').finally(() => { noticeWork = null; });
    return noticeWork;
  }
  function scheduleResponseNotices() {
    if (!started || noticeWake || noticeWork) return;
    noticeWake = operationContext.detached(() => setImmediate(() => {
      noticeWake = null;
      if (started) flushResponseNotices().catch((err) => { if (!err?.cancelled) logger.warn('[VIP Response]', messageOf(err)); });
    }));
  }

  async function handleRedemption(event) {
    const accepted = await acceptRedemption(event);
    if (accepted.ignored) return accepted;
    return locked(async (guard) => operationView(await processOperation(await store.get('redemption', accepted.redemptionId), guard)));
  }
  async function manualOperation(user, duration, guard, forceExtend = false) {
    const owner = await broadcasterId();
    await ensureUserReady(user.user_id, guard);
    if (forceExtend) {
      const current = await store.get('grant', user.user_id);
      if (!current?.managed || current.status !== 'active' || vipTypeOf(current) !== 'temporary' || current.broadcasterId !== owner || !await api.getVip(user.user_id)) throw problem('Only an active Temporary VIP managed by QwertBot in this channel can be extended.', 409);
    }
    const op = await store.insert('redemption', `manual-${randomUUID()}`, { source: 'manual', rewardTitle: 'Manual VIP',
      userId: user.user_id, broadcasterId: owner, username: user.login || user.user_login, displayName: user.display_name || user.user_name,
      ...duration, status: 'pending', attempts: 0, availableAt: new Date(now()), redeemedAt: new Date(now()), lastError: '' });
    const result = await processOperation(op, guard);
    if (result.status === 'failed') throw problem(result.lastError, 409);
    return { operation: operationView(result), message: result.status === 'done' ? `${vipTypeOf(result) === 'permanent' ? 'Permanent' : 'Temporary'} VIP saved.` : 'VIP operation saved. Check its status in Redemption History.' };
  }
  async function grant(input) {
    const duration = normalizeEntitlement(input);
    const username = String(input?.username || '').trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{1,25}$/.test(username)) throw problem('Enter a valid Twitch username.');
    return locked(async (guard) => {
      const user = await api.resolveUser(username);
      if (!user?.id && !user?.user_id) throw problem('Twitch user was not found.', 404);
      return manualOperation({ ...user, user_id: user.id || user.user_id }, duration, guard);
    });
  }
  async function extend(userId, input) {
    const duration = { vipType: 'temporary', ...normalizeDuration(input) };
    return locked(async (guard) => {
      const saved = await store.get('grant', userId);
      if (!saved) throw problem('Temporary VIP was not found.', 404);
      return manualOperation({ user_id: userId, login: saved.username, display_name: saved.displayName }, duration, guard, true);
    });
  }
  async function revokeGrant(grant, reason, guard) {
    if (!grant?.managed || !['active', 'permanent', 'revoking', 'revoke_pending'].includes(grant.status)) return grant;
    if (reason === 'expired' && vipTypeOf(grant) === 'permanent') return grant;
    if (grant.broadcasterId !== await broadcasterId()) throw problem('This saved VIP belongs to a different broadcaster. QwertBot will not remove a VIP from the connected channel.', 409);
    grant = await write('grant', grant.userId, { status: 'revoking', revokeReason: reason, lastError: '' }, guard);
    try {
      if (await api.getVip(grant.userId)) { await guard(); await api.removeVip(grant.userId); }
    } catch (err) {
      let absent = false;
      try { absent = !await api.getVip(grant.userId); } catch (_) {}
      if (!absent) return write('grant', grant.userId, { status: 'revoke_pending', lastError: messageOf(err),
        availableAt: new Date(now() + Math.max(30000, Number(err.retryAfterMs || 0))) }, guard);
    }
    return write('grant', grant.userId, { managed: false, status: reason === 'expired' ? 'expired' : 'revoked',
      revokedAt: new Date(now()), availableAt: null, lastError: '', revision: Number(grant.revision || 0) + 1 }, guard);
  }
  async function revoke(userId) {
    return locked(async (guard) => {
      await ensureUserReady(userId, guard);
      const owner = await broadcasterId();
      let grant = await store.get('grant', userId);
      if (grant?.broadcasterId && grant.broadcasterId !== owner) throw problem('This saved VIP belongs to a different broadcaster.', 409);
      if (!grant?.managed || !['active', 'permanent', 'revoking', 'revoke_pending'].includes(grant.status)) {
        const live = await api.getVip(userId);
        if (!live) throw problem('This viewer is not currently a VIP on Twitch.', 409);
        // The moderator explicitly requested removal. Save that intent before
        // touching an outside/legacy Permanent VIP; it never acquires an expiry.
        grant = await write('grant', userId, { userId, broadcasterId: owner, username: live.user_login,
          displayName: live.user_name, vipType: 'permanent', managed: true, status: 'revoking', expiresAt: null,
          origin: grant?.status === 'permanent' ? 'qwertbot' : 'external',
          revision: Number(grant?.revision || 0) + 1, manualRevokeRequestedAt: new Date(now()),
          revokeReason: 'manual', availableAt: null, lastError: '' }, guard);
      }
      const updated = await revokeGrant(grant, 'manual', guard);
      return { vip: updated, message: updated.status === 'revoke_pending' ? 'VIP removal is pending; QwertBot will retry.' : 'VIP removed.' };
    });
  }
  async function makePermanent(userId) {
    return locked(async (guard) => {
      await ensureUserReady(userId, guard);
      const grant = await store.get('grant', userId);
      if (!grant?.managed || grant.status !== 'active' || vipTypeOf(grant) !== 'temporary') throw problem('Only an active Temporary VIP can be made permanent. A pending removal must be resolved first.', 409);
      if (grant.broadcasterId !== await broadcasterId()) throw problem('This saved VIP belongs to a different broadcaster.', 409);
      if (!await api.getVip(userId)) throw problem('This viewer is no longer a VIP on Twitch.', 409);
      const saved = await write('grant', userId, { managed: true, vipType: 'permanent', origin: 'qwertbot', status: 'permanent', expiresAt: null,
        ...closedGrantHistory(grant, now()), grantedAt: new Date(now()),
        revision: Number(grant.revision || 0) + 1, lastError: '', availableAt: null }, guard);
      return { vip: saved, message: 'Permanent VIP saved. It has no automatic expiry and can still be revoked from this UI.' };
    });
  }
  function uncertainAdd(op) {
    return op && !op.applied && op.phase === 'dispatched' && op.mode === 'add' && ['review', 'granting'].includes(op.status);
  }
  function grantSnapshot(grant) {
    return { grantRevision: Number(grant?.revision || 0), grantLastOperationId: grant?.lastOperationId || '',
      grantBroadcasterId: grant?.broadcasterId || '', grantStatus: grant?.status || '',
      grantManaged: Boolean(grant?.managed), grantVipType: grant ? vipTypeOf(grant) : '' };
  }
  function baselineMatches(op, grant) {
    if (Number(grant?.revision || 0) !== Number(op.baseRevision || 0)) return false;
    if (grant?.broadcasterId && grant.broadcasterId !== op.broadcasterId) return false;
    if (Object.hasOwn(op, 'baseGrantLastOperationId') && (grant?.lastOperationId || '') !== op.baseGrantLastOperationId) return false;
    return grant?.lastOperationId !== op.id;
  }
  async function recoveryEvidence(op) {
    let ownerError;
    try { if (await broadcasterId() !== op.broadcasterId) throw problem('The saved request belongs to a different broadcaster.', 409); }
    catch (err) { ownerError = err; }
    const results = ownerError ? [{ status: 'rejected', reason: ownerError }, { status: 'rejected', reason: ownerError }]
      : await Promise.allSettled([api.getVip(op.userId), liveRedemption(op)]);
    const grant = await store.get('grant', op.userId);
    const evidence = { verificationId: randomUUID(), checkedAt: new Date(now()), stale: false,
      vipStatus: 'unknown', redemptionStatus: 'UNKNOWN', vipError: '', redemptionError: '', confirmationEligible: false };
    if (results[0].status === 'fulfilled') {
      const vip = results[0].value;
      if (vip && String(vip.user_id || '') !== op.userId) evidence.vipError = 'Twitch returned a different viewer. Current VIP status is unknown.';
      else evidence.vipStatus = vip ? 'present' : 'absent';
    } else evidence.vipError = messageOf(results[0].reason);
    let current = null;
    if (results[1].status === 'fulfilled') {
      current = results[1].value;
      const status = String(current.status || '').toUpperCase();
      if (op.source === 'manual') evidence.redemptionStatus = 'NOT_APPLICABLE';
      else if (['UNFULFILLED', 'FULFILLED', 'CANCELED'].includes(status)) evidence.redemptionStatus = status;
      else evidence.redemptionError = 'Twitch returned an unknown redemption status.';
    } else evidence.redemptionError = messageOf(results[1].reason);
    evidence.confirmationEligible = Boolean(uncertainAdd(op) && evidence.vipStatus === 'present' &&
      ['UNFULFILLED', 'NOT_APPLICABLE'].includes(evidence.redemptionStatus) && baselineMatches(op, grant));
    return { evidence, grant, current, guard: { phase: op.phase || '', status: op.status, ...grantSnapshot(grant) } };
  }
  async function saveVerification(op, read, guard) {
    const { evidence, grant } = read;
    const patch = { recovery: evidence, recoveryGuard: read.guard,
      ...(['UNFULFILLED', 'FULFILLED', 'CANCELED'].includes(evidence.redemptionStatus) ? { twitchStatus: evidence.redemptionStatus } : {}) };
    // Observing a terminal request is enough to close an unapplied receipt, but
    // never enough to claim ownership of a badge. This also releases its user
    // lock so a moderator can explicitly manage any remaining Permanent VIP.
    const replacedAppliedGrant = Boolean(op.applied && grant && grant.lastOperationId !== op.id && grant.lastOperationId !== `${op.id}:rollback`);
    if ((!op.applied && (op.phase !== 'confirmed' || !baselineMatches(op, grant)) || replacedAppliedGrant) &&
      grant?.lastOperationId !== op.id &&
      ['CANCELED', 'FULFILLED'].includes(evidence.redemptionStatus)) {
      patch.status = evidence.redemptionStatus === 'CANCELED' ? 'canceled' : op.applied ? 'fulfilled' : 'external_fulfilled';
      patch.availableAt = null;
      patch.completedAt = new Date(now());
      patch.lastError = evidence.redemptionStatus === 'CANCELED'
        ? 'Twitch already canceled this request and returned its points. Any unconfirmed VIP was left unchanged.'
        : 'Twitch already fulfilled this request. QwertBot has not confirmed who assigned any existing VIP, and the points can no longer be refunded through the queue.';
      if (replacedAppliedGrant) patch.lastError = `Twitch already ${evidence.redemptionStatus === 'CANCELED' ? 'canceled this request and returned its points' : 'fulfilled this request'}. The current VIP belongs to another saved grant and was left unchanged.`;
      patch.recoveryGuard = null;
      patch.recovery = { ...evidence, verificationId: '', stale: true, confirmationEligible: false };
    }
    return opWrite(op, patch, guard);
  }
  async function verifyRedemption(id) {
    return locked(async (guard) => {
      let op = await store.get('redemption', id);
      if (!op) throw problem('VIP operation was not found.', 404);
      const read = await recoveryEvidence(op);
      op = await saveVerification(op, read, guard);
      await stageResponseNoticeSafely(op, guard);
      const unknown = read.evidence.vipStatus === 'unknown' || read.evidence.redemptionStatus === 'UNKNOWN';
      return { operation: operationView(op), message: unknown
        ? 'Verification is incomplete. Unknown status is shown separately; no Twitch changes were made.'
        : 'Current Twitch status verified. No Twitch changes were made.' };
    });
  }
  async function confirmRedemption(id, input = {}, { actor = 'authenticated_webui' } = {}) {
    if (input.confirmed !== true) throw problem('Explicitly confirm that this viewer’s current VIP belongs to this request.');
    const verificationId = typeof input.verificationId === 'string' ? input.verificationId : '';
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(verificationId)) throw problem('Verify this request before confirming its VIP.');
    return locked(async (guard) => {
      let op = await store.get('redemption', id);
      if (!op) throw problem('VIP operation was not found.', 404);
      // Retried HTTP submissions after a successful confirmation cannot restart
      // the timer, apply another extension, or take ownership a second time.
      if (op.confirmation && (op.applied || op.phase === 'confirmed' || TERMINAL_STATES.includes(op.status))) {
        if (!TERMINAL_STATES.includes(op.status) && op.status !== 'review') op = await processOperation(op, guard);
        return { operation: operationView(op), message: 'This VIP confirmation was already recorded. Its entitlement was not applied again.' };
      }
      const evidence = op.recovery;
      if (!uncertainAdd(op) || !evidence || evidence.verificationId !== verificationId || evidence.stale ||
        now() - finiteTime(evidence.checkedAt) > VERIFICATION_MAX_AGE_MS ||
        !evidence.confirmationEligible || evidence.vipStatus !== 'present' ||
        !['UNFULFILLED', 'NOT_APPLICABLE'].includes(evidence.redemptionStatus)) {
        throw problem('This request does not have a current eligible verification. Verify it again before confirming.', 409);
      }
      const grant = await store.get('grant', op.userId);
      const expectedGuard = { phase: op.phase || '', status: op.status, ...grantSnapshot(grant) };
      if (JSON.stringify(op.recoveryGuard) !== JSON.stringify(expectedGuard) || !baselineMatches(op, grant)) {
        await opWrite(op, { recovery: { ...evidence, verificationId: '', stale: true, confirmationEligible: false }, recoveryGuard: null }, guard);
        throw problem('The saved VIP changed after verification. This request cannot overwrite another grant. Verify and review it again.', 409);
      }
      // A verification token is evidence of the reviewed request, never a
      // substitute for checking Twitch again immediately before adopting it.
      const read = await recoveryEvidence(op);
      if (!read.evidence.confirmationEligible) {
        op = await saveVerification(op, read, guard);
        await stageResponseNoticeSafely(op, guard);
        const reason = read.evidence.vipStatus === 'absent'
          ? 'The viewer is no longer a VIP. Retry the request if Twitch still shows it as unfulfilled.'
          : read.evidence.vipStatus === 'unknown' || read.evidence.redemptionStatus === 'UNKNOWN'
            ? 'Twitch status could not be confirmed. No VIP was adopted.'
            : ['CANCELED', 'FULFILLED'].includes(read.evidence.redemptionStatus)
              ? 'Twitch already resolved this request. No VIP was adopted.'
              : 'The current VIP no longer matches the saved request. No VIP was adopted.';
        throw problem(reason, 409);
      }
      const entitlement = normalizeEntitlement(op);
      const confirmedAt = new Date(now());
      op = await opWrite(op, { ...entitlement, status: 'granting', phase: 'confirmed', grantedAt: confirmedAt,
        plannedExpiresAt: entitlement.vipType === 'permanent' ? null : new Date(now() + entitlement.durationSeconds * 1000),
        confirmation: { actor: String(actor || 'authenticated_webui').slice(0, 100), confirmedAt, verificationId,
          verificationCheckedAt: evidence.checkedAt, recheckedAt: read.evidence.checkedAt,
          vipStatus: read.evidence.vipStatus, redemptionStatus: read.evidence.redemptionStatus,
          statement: 'The moderator explicitly confirmed that the current VIP belongs to this request.' },
        recovery: { ...read.evidence, verificationId: '', stale: true, confirmationEligible: false }, recoveryGuard: null,
        availableAt: new Date(now()), lastError: '' }, guard);
      op = await applyConfirmed(op, guard);
      if (op.status === 'fulfill_pending') op = await settleFulfillment(op, read.current, guard);
      await stageResponseNoticeSafely(op, guard);
      return { operation: operationView(op), message: op.status === 'fulfilled' || op.status === 'done'
        ? `${entitlement.vipType === 'permanent' ? 'Permanent' : 'Temporary'} VIP confirmed${op.source === 'manual' ? '.' : ' and redemption fulfilled.'}`
        : 'VIP confirmation saved. Request settlement is still pending; check its status.' };
    });
  }
  async function retryRedemption(id) {
    return locked(async (guard) => {
      let op = await store.get('redemption', id);
      if (!op) throw problem('VIP operation was not found.', 404);
      if (TERMINAL_STATES.includes(op.status)) return { operation: operationView(op), message: 'This VIP operation is already complete.' };
      if (op.status === 'review') {
        if (op.applied) throw problem('This operation already assigned VIP and needs manual review. Its duration will not be applied twice.', 409);
        if (op.phase === 'dispatched') {
          const read = await recoveryEvidence(op);
          op = await saveVerification(op, read, guard);
          if (TERMINAL_STATES.includes(op.status)) return { operation: operationView(op), message: 'Twitch already resolved this request. Its saved status was reconciled without changing any VIP.' };
          if (read.evidence.vipStatus === 'unknown' || read.evidence.redemptionStatus === 'UNKNOWN') throw problem('Current Twitch status is unknown. Verify again before retrying; no VIP assignment was attempted.', 409);
          if (read.evidence.vipStatus === 'present') throw problem('This viewer is currently a VIP, and the earlier assignment was not confirmed. Use Confirm & Fulfill only if that badge belongs to this request, or Reject to refund points and leave it unchanged.', 409);
          op = await opWrite(op, { phase: 'prepared', status: 'granting' }, guard);
        } else op = await opWrite(op, { status: 'pending' }, guard);
      }
      op = await opWrite(op, { availableAt: new Date(now()) }, guard);
      const result = await processOperation(op, guard);
      return { operation: operationView(result), message: 'VIP operation checked again.' };
    });
  }
  async function rejectRedemption(id) {
    return locked(async (guard) => {
      let op = await store.get('redemption', id);
      if (!op) throw problem('VIP operation was not found.', 404);
      if (TERMINAL_STATES.includes(op.status)) return { operation: operationView(op), message: 'This VIP operation is already complete.' };
      const grant = await store.get('grant', op.userId);
      if (op.applied || grant?.lastOperationId === op.id || op.phase === 'confirmed') throw problem('VIP has already been assigned. QwertBot will finish the request; use the VIP controls to manage the badge.', 409);
      op = await opWrite(op, { status: 'refund_pending', availableAt: new Date(now()),
        failureReason: 'rejected',
        lastError: 'Rejected from QwertBot. Any unconfirmed existing VIP has been left untouched.' }, guard);
      let current;
      try { current = await liveRedemption(op); }
      catch (err) { const pending = await retryLater(op, err, guard, 'refund_pending'); await stageResponseNoticeSafely(pending, guard); return { operation: operationView(pending), message: 'Rejection saved; refund is pending Twitch confirmation.' }; }
      const result = await settleRefund(op, current, guard);
      await stageResponseNoticeSafely(result, guard);
      return { operation: operationView(result), message: result.status === 'refunded' ? 'Redemption rejected and points refunded.' : result.status === 'failed' ? 'Manual VIP operation closed.' : 'Rejection saved; check the refund status.' };
    });
  }

  async function getState() {
    const [rewards, grants, recent, unresolved] = await Promise.all([
      store.list('reward', {}, { limit: 100 }), store.list('grant', {}, { limit: 5000 }),
      store.list('redemption', {}, { limit: 200, sort: { createdAt: -1 } }),
      store.list('redemption', { status: { $in: [...WORK_STATES, 'review'] } }, { limit: 5000, sort: { createdAt: 1 } })
    ]);
    const history = [...new Map([...unresolved, ...recent].map((row) => [row.id, row])).values()];
    const notices = await store.list('notice', { redemptionId: { $in: history.map((row) => row.id) } }, { limit: 10000 });
    const errors = lastError ? [lastError] : [];
    let authorization = { ready: false, authorized: false, stored: false, missingScopes: [], error: '' };
    let remoteVips = [], remoteRewards = [];
    let vipRead = false;
    try { authorization = await api.getAuthorizationStatus(); }
    catch (err) { authorization.error = messageOf(err); errors.push(authorization.error); }
    const results = await Promise.allSettled([api.listVips(), api.listRewards({ onlyManageable: true })]);
    if (results[0].status === 'fulfilled') { remoteVips = results[0].value; vipRead = true; }
    else errors.push(messageOf(results[0].reason));
    if (results[1].status === 'fulfilled') remoteRewards = results[1].value;
    else errors.push(messageOf(results[1].reason));
    for (const [index, permission] of [[0, 'canManageVips'], [1, 'canManageRewards']]) {
      const result = results[index];
      if (result.status === 'rejected' && (result.reason?.reauthorizationRequired || Number(result.reason?.status) === 401)) {
        authorization = { ...authorization, ready: false, [permission]: false, error: messageOf(result.reason) };
      }
    }
    const rewardMap = new Map(rewards.map((row) => [row.rewardId, rewardView(row)]));
    for (const row of remoteRewards) rewardMap.set(row.id, rewardView(rewards.find((saved) => saved.rewardId === row.id), row));
    const vipMap = new Map();
    for (const remote of remoteVips) vipMap.set(remote.user_id, { userId: remote.user_id, username: remote.user_login,
      displayName: remote.user_name, managed: false, vipType: 'permanent', permanent: true, status: 'permanent',
      origin: 'external', originDetail: 'No QwertBot grant record. No automatic expiry.',
      expiresAt: null, lastError: '', canExtend: false, canRevoke: true, canMakePermanent: false });
    for (const row of grants) {
      if (!row.managed && row.status !== 'permanent') continue;
      if (authorization.broadcasterId && row.broadcasterId !== authorization.broadcasterId) {
        errors.push('A saved VIP belongs to a different broadcaster and cannot be changed through this connection.');
        continue;
      }
      const live = vipMap.get(row.userId);
      if (!row.managed && !live && vipRead) continue;
      const missing = row.managed && vipRead && !live;
      const vipType = vipTypeOf(row);
      const active = row.managed && row.status === 'active' && vipType === 'temporary' && !missing;
      vipMap.set(row.userId, { userId: row.userId, username: live?.username || row.username, displayName: live?.displayName || row.displayName,
        managed: row.managed, vipType, permanent: vipType === 'permanent', origin: row.origin || 'qwertbot',
        originDetail: row.origin === 'external' ? 'Removal explicitly requested through QwertBot.'
          : vipType === 'permanent' ? 'Permanent VIP saved by QwertBot. No automatic expiry.' : 'Temporary VIP managed by QwertBot.',
        status: missing ? 'missing' : row.status, expiresAt: row.expiresAt || null,
        lastError: missing ? 'This viewer is no longer a VIP on Twitch.' : row.lastError || '',
        canExtend: active, canRevoke: Boolean(row.managed || row.status === 'permanent'), canMakePermanent: active });
    }
    for (const row of history.filter((item) => item.status === 'review' && !item.applied)) {
      const vip = vipMap.get(row.userId);
      if (vip && !vip.managed) {
        vip.status = 'review'; vip.lastError = row.lastError; vip.origin = 'unconfirmed';
        vip.originDetail = 'Current VIP; assignment needs review. No expiry is tracked yet.';
        vip.canRevoke = false;
      }
    }
    return { authorization, rewards: [...rewardMap.values()].sort((a, b) => a.title.localeCompare(b.title)),
      vips: [...vipMap.values()].sort((a, b) => (a.username || '').localeCompare(b.username || '')),
      redemptions: history.map((row) => operationView(row, notices.filter((notice) => notice.redemptionId === row.id))),
      responseDefaults: { ...DEFAULT_VIP_RESPONSES }, errors: [...new Set(errors)], updatedAt: new Date(now()),
      durationUnits: Object.keys(DURATION_UNITS), minimumDurationSeconds: 60, maximumDurationSeconds: MAX_DURATION_SECONDS };
  }
  async function runMaintenance({ scan = true } = {}) {
    if (maintenance) return maintenance;
    maintenance = locked(async (guard) => {
      lastError = '';
      // Read the Twitch queue periodically as well as consuming EventSub. This
      // recovers rewards redeemed during a deployment or webhook interruption.
      if (scan && (lastScanAt === 0 || now() - lastScanAt >= scanMs)) {
        lastScanAt = now();
        for (const reward of await store.list('reward', {}, { limit: 100 })) {
          try {
            for (const event of await api.listRedemptions(reward.rewardId, { status: 'UNFULFILLED' })) {
              await acceptRedemption({ ...event, broadcaster_user_id: event.broadcaster_id || reward.broadcasterId });
            }
          } catch (err) { lastError = `Reward queue recovery: ${messageOf(err)}`; }
        }
      }
      const pending = await store.list('redemption', { status: { $in: WORK_STATES }, availableAt: { $lte: new Date(now()) } }, { limit: 100 });
      for (const row of pending) { await guard(); await processOperation(row, guard); }
      const grants = await store.list('grant', { managed: true }, { limit: 5000 });
      for (const row of grants) {
        if (vipTypeOf(row) === 'permanent' && !['revoking', 'revoke_pending'].includes(row.status)) continue;
        if (row.status === 'active' && finiteTime(row.expiresAt) > now()) continue;
        if (!['active', 'revoking', 'revoke_pending'].includes(row.status)) continue;
        if (row.availableAt && finiteTime(row.availableAt) > now()) continue;
        // Queue settlement can fail independently of the VIP API. Its retry
        // must not prevent an otherwise confirmed temporary badge from expiring.
        if ((await pendingForUser(row.userId)).some((op) => !op.applied && op.phase !== 'applied' &&
          (op.phase === 'confirmed' || (!op.eligibilityAtRedemption?.blocked &&
            !['alreadyTemporary', 'alreadyPermanent', 'assignmentFailed'].includes(op.failureReason))))) continue;
        try { await revokeGrant(row, row.revokeReason || 'expired', guard); }
        catch (err) {
          if (err?.cancelled) throw err;
          await write('grant', row.userId, { lastError: messageOf(err), availableAt: new Date(now() + 60000) }, guard);
        }
      }
      for (const op of await store.list('redemption', { responseCheckPending: true }, { limit: 200 })) {
        await stageResponseNoticeSafely(op, guard);
      }
      return { processed: pending.length };
    }).catch((err) => { lastError = messageOf(err); throw err; }).finally(() => { maintenance = null; });
    return maintenance;
  }
  function schedule() {
    scheduleResponseNotices();
    if (!started || wake || maintenance) return;
    wake = operationContext.detached(() => setImmediate(() => {
      wake = null;
      if (started) runMaintenance().catch((err) => { if (!err?.cancelled) logger.warn('[VIP Manager]', messageOf(err)); });
    }));
  }
  async function start() {
    if (started) return;
    await store.initialize();
    started = true;
    timer = operationContext.detached(() => setInterval(schedule, Math.max(1000, pollMs)));
    timer.unref?.();
    schedule();
  }
  function quiesce() { started = false; clearInterval(timer); timer = null; if (wake) clearImmediate(wake); wake = null;
    if (noticeWake) clearImmediate(noticeWake); noticeWake = null; }
  async function stop() { quiesce(); await Promise.allSettled([...inFlight]); }
  function status() { return { running: started, pending: Boolean(maintenance), lastError, lastQueueScanAt: lastScanAt ? new Date(lastScanAt) : null }; }
  return { start, quiesce, stop, status, acceptRedemption, handleRedemption, getState, createReward, updateReward,
    grant, extend, revoke, makePermanent, verifyRedemption, confirmRedemption, retryRedemption, rejectRedemption, runMaintenance, flushResponseNotices };
}

module.exports = { createTemporaryVipManager, normalizeDuration, normalizeEntitlement, normalizeReward, rewardBody, durationAtRedemption,
  DURATION_UNITS, MAX_DURATION_SECONDS, VERIFICATION_MAX_AGE_MS, NOTICE_LIFETIME_MS, MAX_ELIGIBILITY_HISTORY };
