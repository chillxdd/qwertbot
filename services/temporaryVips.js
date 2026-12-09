'use strict';
const { randomUUID } = require('node:crypto');
const context = require('./reliability/context');
const { withDistributedLock } = require('./reliability/distributedLock');
const { createVipStore } = require('./vipStore');

const DURATION_UNITS = Object.freeze({ minutes: 60, hours: 3600, days: 86400, weeks: 604800 });
const MAX_DURATION_SECONDS = 365 * 86400;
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
    ...normalizeDuration(merged), enabled: merged.enabled !== false, paused: merged.paused === true,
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
    : [{ effectiveAt: new Date(0), ...normalizeDuration(current || next) }];
  if (current && Number(current.durationSeconds) !== next.durationSeconds) history.push({ effectiveAt: new Date(effectiveAt),
    durationAmount: next.durationAmount, durationUnit: next.durationUnit, durationSeconds: next.durationSeconds });
  return history;
}
function durationAtRedemption(reward, redeemedAt) {
  const time = finiteTime(redeemedAt);
  const history = Array.isArray(reward.durationHistory) ? reward.durationHistory : [];
  let result = reward;
  for (const version of history) {
    if (finiteTime(version.effectiveAt) <= time) result = version;
  }
  return { durationAmount: result.durationAmount, durationUnit: result.durationUnit, durationSeconds: result.durationSeconds };
}

function createTemporaryVipManager({ channelName, getBroadcasterId, api, store: suppliedStore,
  now = () => Date.now(), withLock = withDistributedLock, operationContext = context,
  pollMs = 30000, scanMs = 60000, logger = console } = {}) {
  if (!channelName || typeof getBroadcasterId !== 'function' || !api) throw new Error('VIP manager requires channelName, getBroadcasterId, and api.');
  const scope = String(channelName).trim().replace(/^#/, '').toLowerCase();
  const store = suppliedStore || createVipStore({ scope, now });
  let started = false;
  let timer = null;
  let wake = null;
  let maintenance = null;
  let lastScanAt = 0;
  let lastError = '';
  const inFlight = new Set();

  function tracked(promise) {
    inFlight.add(promise);
    promise.finally(() => inFlight.delete(promise)).catch(() => {});
    return promise;
  }
  function locked(fn) {
    return tracked(operationContext.runOperation(() => withLock(`vips:${scope}`, async (lease) => {
      const guard = async () => { await operationContext.assertOperation(); await lease.assertOwned(); };
      await guard();
      return fn(guard);
    })));
  }
  async function write(kind, id, patch, guard) { await guard(); return store.set(kind, id, patch); }
  const opWrite = (op, patch, guard) => write('redemption', op.id, patch, guard);
  async function broadcasterId() {
    const result = String(await getBroadcasterId() || '');
    if (!/^\d+$/.test(result)) throw problem('Connect the configured broadcaster in Diagnostics before managing VIPs.', 403);
    return result;
  }
  function operationView(op) {
    const applied = op.applied === true || op.phase === 'applied';
    const terminal = TERMINAL_STATES.includes(op.status);
    return { redemptionId: op.id, source: op.source || 'redemption', rewardId: op.rewardId || '',
      rewardTitle: op.rewardTitle || 'Manual VIP', userId: op.userId, username: op.username,
      displayName: op.displayName || op.username, status: op.status, twitchStatus: op.twitchStatus || '',
      redeemedAt: op.redeemedAt || op.createdAt, expiresAt: op.plannedExpiresAt || null,
      lastError: op.lastError || '', canRetry: !terminal && ['pending', 'granting', 'review', 'refund_pending', 'fulfill_pending'].includes(op.status),
      canReject: !terminal && !applied && op.phase !== 'confirmed' && !['fulfill_pending'].includes(op.status) };
  }
  function rewardView(saved, remote) {
    return { rewardId: saved?.rewardId || remote?.id, title: remote?.title ?? saved?.title ?? '',
      prompt: remote?.prompt ?? saved?.prompt ?? '', cost: remote?.cost ?? saved?.cost ?? 0,
      configured: Boolean(saved), enabled: remote?.is_enabled ?? saved?.enabled ?? false,
      paused: remote?.is_paused ?? saved?.paused ?? false,
      durationAmount: saved?.durationAmount ?? 7, durationUnit: saved?.durationUnit ?? 'days',
      durationSeconds: saved?.durationSeconds ?? 604800,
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
      // Persist configuration before enabling an adopted disabled reward.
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
    const row = await store.insert('redemption', id, { source: 'redemption', rewardId,
      rewardTitle: String(event.reward.title || reward.title).slice(0, 45), broadcasterId: reward.broadcasterId,
      userId, username: String(event.user_login || '').toLowerCase(), displayName: String(event.user_name || event.user_login || '').slice(0, 100),
      ...durationAtRedemption(reward, event.redeemed_at || new Date(now())),
      status: twitchStatus === 'CANCELED' ? 'canceled' : twitchStatus === 'FULFILLED' ? 'external_fulfilled' : 'pending',
      twitchStatus, redeemedAt: new Date(finiteTime(event.redeemed_at) || now()),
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
  async function assignmentFailed(op, err, current, guard) {
    const updated = await opWrite(op, { status: op.source === 'manual' ? 'failed' : 'refund_pending',
      lastError: messageOf(err), availableAt: new Date(now()) }, guard);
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
    if (current?.lastOperationId !== op.id) {
      if (Number(current?.revision || 0) !== Number(op.baseRevision || 0)) return markReview(op, 'The VIP changed while this operation was pending. Review it before applying another duration.', guard);
      await write('grant', op.userId, { userId: op.userId, username: op.username, displayName: op.displayName,
        broadcasterId: op.broadcasterId, managed: true, status: 'active', expiresAt: op.plannedExpiresAt, grantedAt: op.grantedAt || new Date(now()),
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
    if (!grant?.managed || grant.lastOperationId !== op.id || !['active', 'revoking', 'revoke_pending'].includes(grant.status)) {
      return markReview(op, 'The redemption was canceled after VIP assignment, but the VIP has since changed. Review it manually; QwertBot left the current VIP untouched.', guard);
    }
    if (op.mode === 'extend' && op.previousExpiresAt) {
      await write('grant', op.userId, { expiresAt: op.previousExpiresAt, revision: grant.revision + 1,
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

  async function processOperation(input, guard) {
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
        return retryLater(op, 'A previous VIP removal is still pending. This request will wait until that removal is confirmed.', guard, 'pending');
      }
      const owned = Boolean(live && saved?.managed && saved.status === 'active' && saved.broadcasterId === owner);
      if (live && !owned) return assignmentFailed(op, 'The viewer already has VIP that QwertBot does not manage. Their existing VIP was protected.', current, guard);
      const base = owned ? Math.max(now(), finiteTime(saved.expiresAt)) : now();
      const expiry = base + op.durationSeconds * 1000;
      if (!Number.isFinite(expiry) || expiry > 8640000000000000) return assignmentFailed(op, 'The combined VIP duration is too large.', current, guard);
      op = await opWrite(op, { status: 'granting', phase: 'prepared', mode: owned ? 'extend' : 'add',
        plannedExpiresAt: new Date(expiry), previousExpiresAt: owned ? saved.expiresAt : null,
        baseRevision: Number(saved?.revision || 0), grantedAt: saved?.grantedAt || new Date(now()), lastError: '' }, guard);
    }
    if (op.mode === 'add') {
      // Recheck before the first dispatch, including after a prepared-stage
      // restart. A manually added VIP must never acquire an automatic expiry.
      let live;
      try { live = await api.getVip(op.userId); }
      catch (err) { return retryLater(op, err, guard); }
      if (live) return assignmentFailed(op, 'The viewer became a VIP before QwertBot assigned it. Existing VIP was protected.', current, guard);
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
      if (!saved?.managed || saved.status !== 'active' || Number(saved.revision || 0) !== Number(op.baseRevision || 0)) {
        return markReview(op, 'The temporary VIP changed before its extension was applied. Review the request before retrying.', guard);
      }
      try {
        if (!await api.getVip(op.userId)) return assignmentFailed(op, 'The viewer is no longer a VIP on Twitch. The extension was not applied.', current, guard);
      } catch (err) { return retryLater(op, err, guard); }
    }
    // A durable confirmed stage distinguishes a successful API result from a
    // dispatched request whose outcome is unknown after a restart.
    // A delayed/rate-limited assignment still receives its full duration. Once
    // this confirmed checkpoint exists, recovery retains this exact expiry.
    const confirmedAt = now();
    op = await opWrite(op, { phase: 'confirmed', plannedExpiresAt: new Date(
      (op.mode === 'extend' ? Math.max(confirmedAt, finiteTime(op.previousExpiresAt)) : confirmedAt) + op.durationSeconds * 1000),
      grantedAt: op.mode === 'add' ? new Date(confirmedAt) : op.grantedAt }, guard);
    op = await applyConfirmed(op, guard);
    return op.status === 'fulfill_pending' ? settleFulfillment(op, current, guard) : op;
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
      if (!current?.managed || current.status !== 'active' || current.broadcasterId !== owner || !await api.getVip(user.user_id)) throw problem('Only an active temporary VIP managed by QwertBot in this channel can be extended.', 409);
    }
    const op = await store.insert('redemption', `manual-${randomUUID()}`, { source: 'manual', rewardTitle: 'Manual VIP',
      userId: user.user_id, broadcasterId: owner, username: user.login || user.user_login, displayName: user.display_name || user.user_name,
      ...duration, status: 'pending', attempts: 0, availableAt: new Date(now()), redeemedAt: new Date(now()), lastError: '' });
    const result = await processOperation(op, guard);
    if (result.status === 'failed') throw problem(result.lastError, 409);
    return { operation: operationView(result), message: result.status === 'done' ? 'Temporary VIP saved.' : 'VIP operation saved. Check its status in Redemption History.' };
  }
  async function grant(input) {
    const duration = normalizeDuration(input);
    const username = String(input?.username || '').trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{1,25}$/.test(username)) throw problem('Enter a valid Twitch username.');
    return locked(async (guard) => {
      const user = await api.resolveUser(username);
      if (!user?.id && !user?.user_id) throw problem('Twitch user was not found.', 404);
      return manualOperation({ ...user, user_id: user.id || user.user_id }, duration, guard);
    });
  }
  async function extend(userId, input) {
    const duration = normalizeDuration(input);
    return locked(async (guard) => {
      const saved = await store.get('grant', userId);
      if (!saved) throw problem('Temporary VIP was not found.', 404);
      return manualOperation({ user_id: userId, login: saved.username, display_name: saved.displayName }, duration, guard, true);
    });
  }
  async function revokeGrant(grant, reason, guard) {
    if (!grant?.managed || !['active', 'revoking', 'revoke_pending'].includes(grant.status)) return grant;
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
      const grant = await store.get('grant', userId);
      if (!grant?.managed || !['active', 'revoking', 'revoke_pending'].includes(grant.status)) throw problem('This VIP is not a temporary VIP managed by QwertBot. It will not be removed automatically.', 409);
      const updated = await revokeGrant(grant, 'manual', guard);
      return { vip: updated, message: updated.status === 'revoke_pending' ? 'VIP removal is pending; QwertBot will retry.' : 'VIP removed.' };
    });
  }
  async function makePermanent(userId) {
    return locked(async (guard) => {
      await ensureUserReady(userId, guard);
      const grant = await store.get('grant', userId);
      if (!grant?.managed || grant.status !== 'active') throw problem('Only an active temporary VIP can be made permanent. A pending removal must be resolved first.', 409);
      if (grant.broadcasterId !== await broadcasterId()) throw problem('This saved VIP belongs to a different broadcaster.', 409);
      if (!await api.getVip(userId)) throw problem('This viewer is no longer a VIP on Twitch.', 409);
      const saved = await write('grant', userId, { managed: false, status: 'permanent', expiresAt: null,
        revision: Number(grant.revision || 0) + 1, lastError: '', availableAt: null }, guard);
      return { vip: saved, message: 'VIP made permanent. QwertBot will no longer revoke it on a timer.' };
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
          if (await api.getVip(op.userId)) throw problem('This viewer is currently a VIP, and the earlier assignment was not confirmed. QwertBot will not take ownership of an existing VIP. Reject to refund points and leave the VIP untouched, or resolve it on Twitch first.', 409);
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
        lastError: 'Rejected from QwertBot. Any unconfirmed existing VIP has been left untouched.' }, guard);
      let current;
      try { current = await liveRedemption(op); }
      catch (err) { const pending = await retryLater(op, err, guard, 'refund_pending'); return { operation: operationView(pending), message: 'Rejection saved; refund is pending Twitch confirmation.' }; }
      const result = await settleRefund(op, current, guard);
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
      displayName: remote.user_name, managed: false, permanent: true, protected: true, status: 'permanent',
      expiresAt: null, lastError: '', canExtend: false, canRevoke: false, canMakePermanent: false });
    for (const row of grants) {
      if (!row.managed && row.status !== 'permanent') continue;
      if (authorization.broadcasterId && row.broadcasterId !== authorization.broadcasterId) {
        errors.push('A saved VIP belongs to a different broadcaster and is protected from changes on this connection.');
        continue;
      }
      const live = vipMap.get(row.userId);
      if (!row.managed && !live && vipRead) continue;
      const missing = row.managed && vipRead && !live;
      const active = row.managed && row.status === 'active' && !missing;
      vipMap.set(row.userId, { userId: row.userId, username: live?.username || row.username, displayName: live?.displayName || row.displayName,
        managed: row.managed, permanent: row.status === 'permanent', protected: !row.managed,
        status: missing ? 'missing' : row.status, expiresAt: row.expiresAt || null,
        lastError: missing ? 'This viewer is no longer a VIP on Twitch.' : row.lastError || '',
        canExtend: active, canRevoke: row.managed, canMakePermanent: active });
    }
    for (const row of history.filter((item) => item.status === 'review' && !item.applied)) {
      const vip = vipMap.get(row.userId);
      if (vip && !vip.managed) { vip.status = 'review'; vip.lastError = row.lastError; }
    }
    return { authorization, rewards: [...rewardMap.values()].sort((a, b) => a.title.localeCompare(b.title)),
      vips: [...vipMap.values()].sort((a, b) => (a.username || '').localeCompare(b.username || '')),
      redemptions: history.map(operationView), errors: [...new Set(errors)], updatedAt: new Date(now()),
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
        if (row.status === 'active' && finiteTime(row.expiresAt) > now()) continue;
        if (!['active', 'revoking', 'revoke_pending'].includes(row.status)) continue;
        if (row.availableAt && finiteTime(row.availableAt) > now()) continue;
        // Queue settlement can fail independently of the VIP API. Its retry
        // must not prevent an otherwise confirmed temporary badge from expiring.
        if ((await pendingForUser(row.userId)).some((op) => !op.applied && op.phase !== 'applied')) continue;
        try { await revokeGrant(row, row.revokeReason || 'expired', guard); }
        catch (err) {
          if (err?.cancelled) throw err;
          await write('grant', row.userId, { lastError: messageOf(err), availableAt: new Date(now() + 60000) }, guard);
        }
      }
      return { processed: pending.length };
    }).catch((err) => { lastError = messageOf(err); throw err; }).finally(() => { maintenance = null; });
    return maintenance;
  }
  function schedule() {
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
  function quiesce() { started = false; clearInterval(timer); timer = null; if (wake) clearImmediate(wake); wake = null; }
  async function stop() { quiesce(); await Promise.allSettled([...inFlight]); }
  function status() { return { running: started, pending: Boolean(maintenance), lastError, lastQueueScanAt: lastScanAt ? new Date(lastScanAt) : null }; }
  return { start, quiesce, stop, status, acceptRedemption, handleRedemption, getState, createReward, updateReward,
    grant, extend, revoke, makePermanent, retryRedemption, rejectRedemption, runMaintenance };
}

module.exports = { createTemporaryVipManager, normalizeDuration, normalizeReward, rewardBody, durationAtRedemption, DURATION_UNITS, MAX_DURATION_SECONDS };
