'use strict';
const { randomUUID } = require('node:crypto');
const context = require('./reliability/context');
const { withDistributedLock } = require('./reliability/distributedLock');
const { createVipStore } = require('./vipStore');
const { DEFAULT_VIP_RESPONSES, renderVipResponse, selectVipResponseOutcome } = require('./vipResponses');
const { reconcileVipSession, sessionContainsRedemption } = require('./vipSessions');
const { normalizeBoosterObservation, applyBoosterObservation, boosterSourceActive, boosterSourceFreshForGrant } = require('./vipEntitlements');

const { DURATION_UNITS, MAX_DURATION_SECONDS, VERIFICATION_MAX_AGE_MS, NOTICE_LIFETIME_MS, FIRST_COLLECTION_MS,
  WORK_STATES, BLOCKING_STATES, TERMINAL_STATES, finiteTime, isPointsRedemption, problem, vipTypeOf, vipLabel,
  normalizeDuration, normalizeEntitlement, normalizeReward, normalizeSettings, effectiveRewardResponses, rewardBody, durationHistory, durationAtRedemption } = require('./vipPolicy');
const { MAX_ELIGIBILITY_HISTORY, closedGrantHistory, eligibilityFromStoredGrant, membershipEligibility: projectMembershipEligibility,
  uncertainAdd, grantSnapshot, baselineMatches } = require('./vipEligibility');
const { redemptionOrderKey, firstCandidateQuery } = require('./vipRedemptionOrder');
const { operationView: projectOperation, rewardView } = require('./vipViews');
const { createVipInfoReader } = require('./vipInfoReader');

const unknownOutcome = (err) => Boolean(err?.outcomeUnknown || err?.deliveryState === 'UNKNOWN');
const messageOf = (err) => String(err?.message || err || 'Twitch operation failed.').slice(0, 700);

function createTemporaryVipManager({ channelName, getBroadcasterId, api, store: suppliedStore,
  now = () => Date.now(), withLock = withDistributedLock, operationContext = context,
  pollMs = 30000, scanMs = 60000, logger = console, sendResponseNotice = null, getResponseNoticeStatus = null,
  canRemoveBoosterVip = null, canGrantBoosterVip = null,
  setCollectionTimeout = setTimeout, clearCollectionTimeout = clearTimeout } = {}) {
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
  let collectionWake = null;
  let collectionWakeAt = 0;
  let collectionWakeGeneration = 0;
  let scheduleRequested = false;
  const firstSelections = new Map();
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
  const opWrite = async (op, patch, guard) => {
    const changed = ['status', 'phase', 'applied', 'plannedExpiresAt', 'mode', 'baseRevision'].some((key) => Object.hasOwn(patch, key));
    if (changed && !Object.hasOwn(patch, 'recovery')) patch = { ...patch, recoveryGuard: null,
      ...(op.recovery ? { recovery: { ...op.recovery, verificationId: '', stale: true } } : {}) };
    if (Object.hasOwn(patch, 'status') && isPointsRedemption(op) && op.responseSnapshot) patch = { ...patch, responseCheckPending: true,
      ...((patch.status !== op.status || !op.responseOutcomeAt) ? { responseOutcomeAt: new Date(now()) } : {}) };
    const saved = await write('redemption', op.id, patch, guard);
    if (TERMINAL_STATES.includes(saved.status)) {
      await updateQuota(saved, 'release', guard);
      if (vipTypeOf(saved) === 'stream_session') return store.get('redemption', saved.id);
    }
    return saved;
  };
  async function broadcasterId() {
    const result = String(await getBroadcasterId() || '');
    if (!/^\d+$/.test(result)) throw problem('Connect the configured broadcaster in Diagnostics before managing VIPs.', 403);
    return result;
  }
  async function getSettings() { return normalizeSettings({}, await store.get('settings', 'vip') || {}); }
  async function updateSettings(input = {}) {
    return locked(async (guard) => {
      const settings = normalizeSettings(input, await getSettings());
      await write('settings', 'vip', settings, guard);
      schedule();
      return settings;
    });
  }
  async function acceptStreamEvent({ type, event, timestamp, messageId, graceMinutes } = {}) {
    if (!['stream.online', 'stream.offline'].includes(type)) return { ignored: true };
    const owner = String(event?.broadcaster_user_id || event?.broadcaster_id || '');
    if (!/^\d+$/.test(owner) || owner !== String(await getBroadcasterId() || '')) return { ignored: true };
    const eventAt = finiteTime(timestamp) || now();
    const id = String(messageId || `${type}:${owner}:${event?.id || ''}:${eventAt}`);
    if (id.length > 250) return { ignored: true };
    // Verified ingress only persists a wake hint. Reconciliation always reads
    // Twitch before changing a session or any badge, including after a restart.
    const storedEvent = await store.insert('stream_event', id, { broadcasterId: owner, type, timestamp: new Date(eventAt),
      streamId: String(event?.id || ''), processed: false,
      ...(Number.isInteger(graceMinutes) && graceMinutes >= 0 && graceMinutes <= 60 ? { graceMinutes } : {}) });
    schedule();
    return { accepted: true, ...(Number.isInteger(storedEvent?.graceMinutes) ? { graceMinutes: storedEvent.graceMinutes } : {}) };
  }
  async function savedSession(sessionId) {
    const current = await store.get('session', 'current');
    const archived = await store.get('session_archive', sessionId);
    return archived?.status === 'ended' ? archived : current?.sessionId === sessionId ? current : archived;
  }
  async function refreshSession(guard, { force = false } = {}) {
    let previous = await store.get('session', 'current');
    if (previous?.sessionId) {
      const closed = await store.get('session_archive', previous.sessionId);
      if (closed?.status === 'ended') previous = closed;
    }
    const monitor = await store.get('session_monitor', 'current');
    if (finiteTime(monitor?.retryAt) > now()) return { current: previous, verified: false,
      error: monitor.lastError || 'Twitch stream checks are waiting for their retry window.', retryAfterMs: finiteTime(monitor.retryAt) - now() };
    const signals = await store.list('stream_event', { processed: false }, { limit: 100, sort: { timestamp: 1 } });
    const graceDue = previous?.status === 'grace' && finiteTime(previous.graceEndsAt) <= now();
    if (!force && !graceDue && !signals.length && monitor && now() - finiteTime(monitor.lastAttemptAt) < scanMs) {
      return { current: previous, verified: monitor.verified === true, error: monitor.lastError || '' };
    }
    let stream, owner;
    try {
      owner = await broadcasterId();
      if (previous?.broadcasterId && previous.broadcasterId !== owner) throw problem('The saved stream session belongs to a different broadcaster.', 409);
      stream = await api.getStream();
    } catch (err) {
      const retryAfterMs = streamRetryDelay(err);
      await write('session_monitor', 'current', { verified: false, lastAttemptAt: new Date(now()), retryAt: new Date(now() + retryAfterMs), lastError: messageOf(err) }, guard);
      return { current: previous, verified: false, error: messageOf(err), retryAfterMs };
    }
    const settings = await getSettings();
    const offlineSignals = signals.filter((row) => row.broadcasterId === owner && row.type === 'stream.offline' &&
      finiteTime(row.timestamp) >= finiteTime(previous?.segments?.at(-1)?.startedAt) && finiteTime(row.timestamp) <= now());
    const offlineHint = offlineSignals[0];
    const offlineAt = finiteTime(offlineHint?.timestamp);
    let result;
    try { result = reconcileVipSession(previous, { stream, observedAt: new Date(now()),
      graceSeconds: (offlineHint?.graceMinutes ?? settings.reconnectGraceMinutes) * 60, offlineHintAt: offlineAt ? new Date(offlineAt) : null }); }
    catch (err) {
      const retryAfterMs = streamRetryDelay(err);
      await write('session_monitor', 'current', { verified: false, lastAttemptAt: new Date(now()), retryAt: new Date(now() + retryAfterMs), lastError: messageOf(err) }, guard);
      return { current: previous, verified: false, error: messageOf(err), retryAfterMs };
    }
    // Archive first: after a crash, old grants must still have evidence of the
    // session that ended, never silently bind themselves to the next stream.
    if (result.closed) await write('session_archive', result.closed.sessionId, { ...result.closed, broadcasterId: owner }, guard);
    if (result.current) await write('session', 'current', { ...result.current, broadcasterId: owner }, guard);
    await write('session_monitor', 'current', { verified: true, lastAttemptAt: new Date(now()), lastSuccessAt: new Date(now()), retryAt: null, lastError: '' }, guard);
    for (const signal of signals) await write('stream_event', signal.id, { processed: true }, guard);
    return { current: result.current || null, verified: true, error: '' };
  }
  function streamRetryDelay(err) {
    const requested = Number(err?.retryAfterMs);
    return Number.isFinite(requested) && requested > 0 ? Math.max(1000, requested) : 30000;
  }
  function sessionUnavailable(observed) {
    return Object.assign(problem(`Stream status could not be verified: ${observed.error}`, 503), { retryAfterMs: observed.retryAfterMs || 30000 });
  }
  async function uncertainQuotaCanRelease(op) {
    if (op.quotaReleased || op.phase !== 'dispatched' || op.mode !== 'add' || op.applied) return true;
    try {
      if (await broadcasterId() !== op.broadcasterId) return false;
      return !await api.getVip(op.userId);
    } catch (_) { return false; }
  }
  async function usesStreamSessions() {
    return (await store.list('reward', { vipType: 'stream_session' }, { limit: 1 })).length > 0 ||
      (await store.list('grant', { vipType: 'stream_session', managed: true }, { limit: 1 })).length > 0;
  }
  function quotaId(sessionId, rewardId) { return `${sessionId}:${rewardId}`; }
  async function sessionQuota(sessionId, rewardId, guard = null) {
    if (!sessionId || !rewardId) return { entries: [], successful: 0, reserved: 0 };
    const id = quotaId(sessionId, rewardId);
    const row = await store.get('session_quota', id);
    let entries = Array.isArray(row?.entries) ? row.entries : [];
    if (guard && entries.some((entry) => entry.status === 'reserved')) {
      const repaired = [];
      const released = [];
      let changed = false;
      for (const entry of entries) {
        if (entry.status !== 'reserved') { repaired.push(entry); continue; }
        const receipt = await store.get('redemption', entry.redemptionId);
        const grant = receipt ? await store.get('grant', receipt.userId) : null;
        if (receipt && (receipt.applied || receipt.phase === 'confirmed' || grant?.lastOperationId === receipt.id)) {
          repaired.push({ ...entry, status: 'successful', confirmedAt: grant?.grantedAt || receipt.confirmedAt || new Date(now()) }); changed = true;
        } else if (receipt && (TERMINAL_STATES.includes(receipt.status) || receipt.quotaReleased === true) && await uncertainQuotaCanRelease(receipt)) {
          changed = true; if (receipt.sessionQuotaHeld) released.push(receipt.id);
        }
        else repaired.push(entry);
      }
      if (changed) {
        entries = repaired; await write('session_quota', id, { sessionId, rewardId, entries }, guard);
        for (const receiptId of released) await write('redemption', receiptId, { sessionQuotaHeld: false }, guard);
      }
    }
    return { id, entries, successful: entries.filter((entry) => entry.status === 'successful').length,
      reserved: entries.filter((entry) => entry.status === 'reserved').length };
  }
  async function updateQuota(op, state, guard) {
    if (!isPointsRedemption(op) || vipTypeOf(op) !== 'stream_session' || !op.sessionId || !op.rewardId) return;
    const quota = await sessionQuota(op.sessionId, op.rewardId);
    const existing = quota.entries.find((entry) => entry.redemptionId === op.id);
    if (!existing || existing.status === 'successful') return;
    if (state === 'release' && !await uncertainQuotaCanRelease(op)) {
      await write('redemption', op.id, { sessionQuotaHeld: true }, guard);
      return;
    }
    const entries = state === 'successful' ? quota.entries.map((entry) => entry.redemptionId === op.id
      ? { ...entry, status: 'successful', confirmedAt: new Date(now()) } : entry)
      : quota.entries.filter((entry) => entry.redemptionId !== op.id);
    await write('session_quota', quota.id, { sessionId: op.sessionId, rewardId: op.rewardId, entries }, guard);
    if (op.sessionQuotaHeld) await write('redemption', op.id, { sessionQuotaHeld: false }, guard);
  }
  async function firstCandidate(session, rewardId, guard, { arrival = false, extra = {} } = {}) {
    const sort = arrival ? { createdAt: 1, id: 1 } : { redeemedAt: 1, redeemedAtOrder: 1, id: 1 };
    for (;;) {
      await guard();
      const row = (await store.list('redemption', firstCandidateQuery(session, rewardId, extra), { limit: 1, sort }))[0];
      if (!row || arrival || row.redeemedAtOrder) return row || null;
      // Date-only receipts from older releases remain valid. Missing sort keys
      // sort first, so fill them before choosing among equal-millisecond rows.
      await write('redemption', row.id, { redeemedAtOrder: redemptionOrderKey(row.redeemedAtRaw, row.redeemedAt) }, guard);
    }
  }
  function armCollectionWake(at) {
    if (!started || !Number.isFinite(at)) return;
    if (at <= now()) { schedule(); return; }
    if (collectionWake !== null && collectionWakeAt <= at) return;
    if (collectionWake !== null) clearCollectionTimeout(collectionWake);
    const generation = ++collectionWakeGeneration;
    collectionWakeAt = at;
    collectionWake = operationContext.detached(() => setCollectionTimeout(() => {
      if (!started || generation !== collectionWakeGeneration) return;
      collectionWake = null;
      collectionWakeAt = 0;
      schedule();
    }, Math.max(1, at - now())));
    collectionWake?.unref?.();
  }
  async function restoreCollectionWake(guard) {
    await guard();
    const next = (await store.list('redemption', { status: { $in: ['pending', 'granting'] },
      firstCollectionEndsAt: { $gt: new Date(0) }, availableAt: { $gt: new Date(now()) } },
    { limit: 1, sort: { availableAt: 1, id: 1 } }))[0];
    if (next) armCollectionWake(finiteTime(next.availableAt));
  }
  async function waitForFirst(op, collection, guard, { until = finiteTime(collection.collectionEndsAt), waitingFor = '', yieldPrepared = false } = {}) {
    op = await store.get('redemption', op.id);
    if (!op || !['pending', 'granting'].includes(op.status) || ['dispatched', 'confirmed', 'applied'].includes(op.phase)) return op;
    const at = Math.max(until, finiteTime(op.availableAt));
    const otherRequest = waitingFor && waitingFor !== op.id ? waitingFor : '';
    const saved = await opWrite(op, { firstCollectionId: collection.collectionId,
      firstCollectionEndsAt: collection.collectionEndsAt, firstWaitingFor: otherRequest,
      // An un-dispatched legacy prepared operation must not prevent the chosen
      // earlier operation for that same viewer from passing ensureUserReady.
      status: yieldPrepared ? 'pending' : op.status, availableAt: new Date(at),
      lastError: finiteTime(collection.collectionEndsAt) > now() && !waitingFor ? 'Collecting First redemptions for two seconds before choosing the earliest eligible request.'
        : otherRequest ? 'Waiting for an earlier First redemption to be resolved.' : op.lastError || '' }, guard);
    if (at > now()) armCollectionWake(at);
    return saved;
  }
  async function processFirstOperation(input, guard) {
    let op = await store.get('redemption', input.id);
    if (!op || !isPointsRedemption(op) || vipTypeOf(op) !== 'stream_session' ||
      !['pending', 'granting'].includes(op.status) || op.applied || ['dispatched', 'confirmed', 'applied'].includes(op.phase)) {
      return processOperationState(input, guard);
    }
    const reward = await store.get('reward', op.rewardId);
    const limit = vipTypeOf(reward) === 'stream_session' ? Number(reward?.maxPerStream ?? 1) : Number(op.sessionQuotaLimit ?? 1);
    if (limit !== 1) return processOperationState(op, guard);
    const observed = await refreshSession(guard, { force: true });
    const session = observed.current;
    if (!observed.verified || session?.status !== 'live' || !sessionContainsRedemption(session, op.redeemedAt) ||
      (op.sessionId && op.sessionId !== session.sessionId)) return processOperationState(op, guard, observed);
    let quota = await sessionQuota(session.sessionId, op.rewardId, guard);
    // Existing reservations, including v37.8 entries with no collection fields,
    // are authoritative. A late earlier timestamp can never replace a winner.
    if (quota.entries.length) return processOperationState(op, guard, null, session.sessionId);
    let collection = await store.get('session_quota', quota.id);
    if (firstSelections.has(quota.id)) {
      return waitForFirst(op, collection, guard, { until: now() + Math.max(1000, pollMs),
        waitingFor: firstSelections.get(quota.id), yieldPrepared: true });
    }
    const activeOld = collection?.collectionId && !collection.collectionClosedAt && await firstCandidate(session, op.rewardId, guard, { arrival: true,
      extra: { $and: [{ $or: [{ firstCollectionId: collection.collectionId },
        { createdAt: { $lte: collection.collectionEndsAt } }] }] } });
    if (!collection?.collectionId || !activeOld) {
      const firstArrival = await firstCandidate(session, op.rewardId, guard, { arrival: true });
      if (!firstArrival) return processOperationState(op, guard, observed);
      const openedAt = finiteTime(firstArrival.createdAt) || now();
      collection = await write('session_quota', quota.id, { sessionId: session.sessionId, rewardId: op.rewardId,
        entries: quota.entries, collectionId: firstArrival.id, collectionOpenedAt: new Date(openedAt),
        collectionEndsAt: new Date(openedAt + FIRST_COLLECTION_MS), collectionClosedAt: null }, guard);
    }
    op = await waitForFirst(op, collection, guard);
    if (finiteTime(collection.collectionEndsAt) > now()) return op;
    for (;;) {
      await guard();
      const head = await firstCandidate(session, op.rewardId, guard);
      if (!head) {
        await write('session_quota', quota.id, { collectionClosedAt: new Date(now()) }, guard);
        return store.get('redemption', op.id);
      }
      if (head.status === 'review' || finiteTime(head.availableAt) > now()) {
        if (finiteTime(head.availableAt) > now()) armCollectionWake(finiteTime(head.availableAt));
        return waitForFirst(op, collection, guard, { until: Math.max(finiteTime(head.availableAt), now() + (head.status === 'review' ? Math.max(1000, pollMs) : 0)), waitingFor: head.id });
      }
      const selected = await opWrite(head, { firstCollectionId: collection.collectionId,
        firstCollectionEndsAt: collection.collectionEndsAt, firstWaitingFor: '' }, guard);
      firstSelections.set(quota.id, head.id);
      let result;
      try { result = await processOperationState(selected, guard, null, session.sessionId); }
      finally { firstSelections.delete(quota.id); }
      if (head.id !== op.id) await finishOperation(result, guard);
      quota = await sessionQuota(session.sessionId, op.rewardId, guard);
      if (quota.entries.length) {
        const requested = await store.get('redemption', op.id);
        return head.id === op.id || TERMINAL_STATES.includes(requested.status) ? requested
          : processOperationState(requested, guard, null, session.sessionId);
      }
      if (['pending', 'granting', 'review'].includes(result.status)) {
        if (finiteTime(result.availableAt) > now()) armCollectionWake(finiteTime(result.availableAt));
        return waitForFirst(op, collection, guard, { until: finiteTime(result.availableAt) > now()
          ? finiteTime(result.availableAt) : now() + Math.max(1000, pollMs), waitingFor: head.id });
      }
      // Definitive rejection or failure may yield to the next contender even
      // while its independent refund obligation awaits Twitch confirmation.
    }
  }
  async function bindStreamSession(op, currentRedemption, guard, observation = null) {
    const observed = observation || await refreshSession(guard, { force: true });
    if (!observed.verified) return { operation: await retryLater(op, sessionUnavailable(observed), guard) };
    const current = observed.current;
    const bound = op.sessionId ? await savedSession(op.sessionId) : current;
    if (!bound || bound.status === 'ended' || (op.sessionId && current?.sessionId !== op.sessionId)) {
      const wasBound = Boolean(op.sessionId || bound && sessionContainsRedemption(bound, op.redeemedAt));
      return { operation: await assignmentFailed(op, wasBound ? 'This stream session has ended. The reward cannot transfer to a later stream.'
        : 'This reward was redeemed outside a verified live stream session.', currentRedemption, guard, wasBound ? 'sessionEnded' : 'sessionOffline') };
    }
    if (!sessionContainsRedemption(bound, op.redeemedAt)) {
      return { operation: await assignmentFailed(op, 'This reward was redeemed outside a verified live segment of the current stream session.', currentRedemption, guard, 'sessionOffline') };
    }
    if (current?.status !== 'live') {
      return { operation: await retryLater(op, 'The stream disconnected. This request is waiting for the same session to reconnect within its grace period.', guard) };
    }
    if (!op.sessionId) op = await opWrite(op, { sessionId: current.sessionId, sessionStartedAt: current.startedAt,
      sessionStreamId: current.streamId, sessionQuotaLimit: op.sessionQuotaLimit ?? null }, guard);
    if (isPointsRedemption(op)) {
      const reward = await store.get('reward', op.rewardId);
      const limit = vipTypeOf(reward) === 'stream_session' ? Number(reward?.maxPerStream ?? 1) : Number(op.sessionQuotaLimit ?? 1);
      const quota = await sessionQuota(op.sessionId, op.rewardId, guard);
      const own = quota.entries.find((entry) => entry.redemptionId === op.id);
      if (!own) {
        if (limit > 0 && quota.successful + quota.reserved >= limit) {
          return { operation: await assignmentFailed(op, 'This reward has reached its successful-grant limit for the current stream session.', currentRedemption, guard, 'sessionLimit') };
        }
        await write('session_quota', quota.id, { sessionId: op.sessionId, rewardId: op.rewardId,
          entries: [...quota.entries, { redemptionId: op.id, userId: op.userId, status: 'reserved', reservedAt: new Date(now()) }] }, guard);
      }
      op = await opWrite(op, { sessionQuotaLimit: limit, quotaReleased: false }, guard);
    }
    return { operation: null, op, session: current };
  }
  // The durable receipt is unique per Twitch redemption. Count it independently
  // of badge expiry, stream boundaries and the size of the dashboard history.
  async function lifetimeQuota(reward) {
    const match = { rewardId: reward.rewardId, source: { $in: ['redemption', null] } };
    const [successful, reserved] = await Promise.all([
      store.count('redemption', { ...match, $or: [{ applied: true }, { phase: 'confirmed' }] }),
      store.count('redemption', { ...match, phase: 'dispatched', quotaReleased: { $in: [false, null] },
        status: { $in: [...WORK_STATES, 'review'] } })
    ]);
    return { successful, reserved, full: successful + reserved >= reward.maxRedemptions };
  }
  async function rewardPauseState(reward, observed, guard = null) {
    if (reward.maxRedemptionsEnabled && (await lifetimeQuota(reward)).full) {
      return { autoPausedReason: 'lifetime_limit', paused: true };
    }
    if (vipTypeOf(reward) !== 'stream_session') return { autoPausedReason: '', paused: reward.paused === true, successful: 0, reserved: 0 };
    const quota = await sessionQuota(observed?.current?.sessionId, reward.rewardId, guard);
    const limit = Number(reward.maxPerStream || 0);
    const reason = !observed?.verified ? 'unknown' : observed.current?.status !== 'live' ? 'offline'
      : limit > 0 && quota.successful + quota.reserved >= limit ? 'session_limit' : '';
    return { autoPausedReason: reason, paused: reward.paused === true || Boolean(reason), successful: quota.successful, reserved: quota.reserved };
  }
  async function reconcileRewards(observed, guard, onlyReward = null) {
    const filter = observed ? { $or: [{ vipType: 'stream_session' }, { maxRedemptionsEnabled: true }] }
      : { maxRedemptionsEnabled: true };
    for (const reward of onlyReward ? [onlyReward] : await store.list('reward', filter, { limit: 100 })) {
      if (!observed && vipTypeOf(reward) === 'stream_session') continue;
      const state = await rewardPauseState(reward, observed, guard);
      if (reward.autoPausedReason === state.autoPausedReason && reward.lastAppliedPaused === state.paused && !reward.autoPausePending) continue;
      await write('reward', reward.rewardId, { autoPausedReason: state.autoPausedReason, autoPausePending: true }, guard);
      try {
        await guard();
        const updated = await api.updateReward(reward.rewardId, { is_paused: state.paused,
          ...(vipTypeOf(reward) === 'stream_session' ? { is_max_per_stream_enabled: false } : {}) });
        if (updated?.is_paused !== state.paused) throw problem('Twitch did not confirm the reward pause state.', 502);
        await write('reward', reward.rewardId, { lastAppliedPaused: state.paused, autoPausePending: false, autoPauseError: '' }, guard);
      } catch (err) {
        if (err?.cancelled) throw err;
        await write('reward', reward.rewardId, { autoPauseError: messageOf(err) }, guard);
      }
    }
  }
  function blocksExpiry(op) {
    return !op.applied && op.phase !== 'applied' && (op.phase === 'confirmed' ||
      (!op.eligibilityAtRedemption?.blocked && !['alreadyTemporary', 'alreadyPermanent', 'alreadySession', 'assignmentFailed',
        'sessionOffline', 'sessionEnded', 'sessionLimit', 'lifetimeLimit', 'alreadyBooster'].includes(op.failureReason)));
  }
  async function expireEndedSessionGrants(guard, userId = null) {
    const rows = await store.list('grant', { vipType: 'stream_session', managed: true, ...(userId ? { userId } : {}) }, { limit: 5000 });
    for (let grant of rows) {
      if (grant.status !== 'active' || !grant.sessionId) continue;
      if (grant.availableAt && finiteTime(grant.availableAt) > now()) continue;
      const session = await savedSession(grant.sessionId);
      if (!session || session.status !== 'ended' || session.broadcasterId !== grant.broadcasterId) continue;
      if ((await pendingForUser(grant.userId)).some(blocksExpiry)) continue;
      grant = await write('grant', grant.userId, { sessionEndedAt: session.endedAt }, guard);
      try { await revokeGrant(grant, 'session_ended', guard); }
      catch (err) {
        if (err?.cancelled) throw err;
        await write('grant', grant.userId, { lastError: messageOf(err), availableAt: new Date(now() + 60000) }, guard);
      }
    }
  }
  async function boosterSources(userId) { return store.list('booster_source', userId ? { twitchUserId: String(userId) } : {}, { limit: 10000, sort: { observedAt: 1 } }); }
  async function baseBenefitActive(grant) {
    if (!grant?.managed || grant.baseEntitlementEnded || !['active', 'permanent'].includes(grant.status)) return false;
    const type = vipTypeOf(grant);
    if (type === 'permanent') return true;
    if (type === 'temporary') return finiteTime(grant.expiresAt) > now();
    if (type === 'stream_session') {
      const session = grant.sessionId ? await savedSession(grant.sessionId) : null;
      // Missing session evidence is unknown, never permission to remove.
      return !session || session.status !== 'ended';
    }
    return false;
  }
  async function publicBoosterSource(source) {
    const [control, grant] = await Promise.all([store.get('booster_control', source.twitchUserId), store.get('grant', source.twitchUserId)]);
    return { sourceId: source.sourceId, guildId: source.guildId, discordUserId: source.discordUserId,
      twitchUserId: source.twitchUserId, username: source.username, displayName: source.displayName,
      eligible: source.eligible === true, active: boosterSourceActive(source, now()), observedAt: source.observedAt,
      removalAt: source.removalAt || null, retired: source.retired === true, paused: control?.paused === true,
      state: !boosterSourceActive(source, now()) && !['unknown', 'removal_pending'].includes(control?.state) ? 'inactive' : control?.state || 'pending',
      lastError: control?.lastError || '', operationId: control?.pendingOperationId || '',
      ownsVip: grant?.managed === true, vipType: grant?.retainedByBoosters ? 'booster' : grant ? vipTypeOf(grant) : null };
  }
  async function getBoosterEntitlements() { return Promise.all((await boosterSources()).map(publicBoosterSource)); }
  async function getBoosterTransitions({ limit = 100 } = {}) {
    return store.list('booster_transition', { acknowledgedAt: null }, { limit: Math.min(500, Math.max(1, Number(limit) || 100)), sort: { confirmedAt: 1 } });
  }
  async function ackBoosterTransition(id) {
    return locked(async (guard) => {
      const row = await store.get('booster_transition', String(id));
      if (!row || row.acknowledgedAt) return row;
      return write('booster_transition', row.id, { acknowledgedAt: new Date(now()) }, guard);
    });
  }
  async function recordBoosterTransition(type, grant, guard, operation = null) {
    const sources = await boosterSources(grant.userId);
    const source = sources.find((row) => row.sourceId === (grant.boosterSourceId || operation?.boosterSourceId)) || sources[sources.length - 1];
    if (!source) return;
    const operationId = operation?.id || grant.lastOperationId;
    const id = `${operationId}:booster:${type}`;
    await guard();
    await store.insert('booster_transition', id, { type, operationId, twitchUserId: grant.userId,
      username: grant.username || source.username, displayName: grant.displayName || source.displayName,
      broadcasterId: grant.broadcasterId, guildId: source.guildId, discordUserId: source.discordUserId, sourceId: source.sourceId,
      confirmedAt: type === 'granted' ? grant.grantedAt : grant.revokedAt, acknowledgedAt: null });
    if (grant.boosterTransitionPending === type) await write('grant', grant.userId, { boosterTransitionPending: null }, guard);
  }
  async function boosterAdmission(op) {
    const [sources, control] = await Promise.all([boosterSources(op.userId), store.get('booster_control', op.userId)]);
    if (control?.paused) return { eligible: false, error: 'Booster auto-grant is paused for this viewer.' };
    const matching = sources.filter((source) => !op.boosterSourceIds?.length || op.boosterSourceIds.includes(source.sourceId));
    if (!matching.some((source) => source.eligible && !source.retired)) return { eligible: false, error: 'The verified Booster entitlement ended before assignment.' };
    if (!matching.some((source) => boosterSourceFreshForGrant(source, now()))) return { eligible: null, error: 'A fresh Discord Booster verification is required before assignment.' };
    return { eligible: true };
  }
  async function setBoosterPausedInternal(userId, paused, guard) {
    return write('booster_control', userId, { twitchUserId: userId, paused, ...(paused ? { state: 'paused', lastError: '' } : {}), pauseChangedAt: new Date(now()) }, guard);
  }
  async function setBoosterPaused(userId, paused) {
    userId = String(userId || '');
    if (!/^\d{1,25}$/.test(userId) || typeof paused !== 'boolean') throw problem('A Twitch user ID and an explicit pause setting are required.');
    return locked(async (guard) => {
      await setBoosterPausedInternal(userId, paused, guard);
      if (!paused) await reconcileBoosterUser(userId, guard);
      return { userId, paused, sources: await Promise.all((await boosterSources(userId)).map(publicBoosterSource)) };
    });
  }
  async function syncBoosterEntitlement(input) {
    const next = normalizeBoosterObservation(input, now());
    return locked(async (guard) => {
      const current = await store.get('booster_source', next.sourceId);
      const result = applyBoosterObservation(current, next);
      if (!result.changed) return publicBoosterSource(current);
      const source = await write('booster_source', next.sourceId, result.source, guard);
      await reconcileBoosterUser(source.twitchUserId, guard);
      schedule();
      return publicBoosterSource(await store.get('booster_source', source.sourceId));
    });
  }
  async function reconcileBoosterUser(userId, guard) {
    let sources = await boosterSources(userId);
    if (!sources.length) {
      const retained = await store.get('grant', userId);
      if (retained?.managed && retained.retainedByBoosters) await revokeGrant(retained, 'booster_ended', guard);
      return;
    }
    let control = await store.get('booster_control', userId) || {};
    let grant = await store.get('grant', userId);
    const setState = async (state, lastError = '', extra = {}) => {
      control = await write('booster_control', userId, { twitchUserId: userId, state, lastError, ...extra }, guard);
      return control;
    };
    if (grant?.boosterTransitionPending) await recordBoosterTransition(grant.boosterTransitionPending, grant, guard);
    let op = control.pendingOperationId ? await store.get('redemption', control.pendingOperationId) : null;
    if (!op && control.operationIntent) op = await store.insert('redemption', control.pendingOperationId, control.operationIntent);
    if (op && !TERMINAL_STATES.includes(op.status)) {
      if (op.status === 'review') return setState('unknown', op.lastError || 'VIP assignment is unconfirmed. Review this request before another assignment.');
      if (finiteTime(op.availableAt) <= now()) op = await processOperation(op, guard);
      if (op.status === 'review') return setState('unknown', op.lastError);
      if (!TERMINAL_STATES.includes(op.status)) return setState('pending', op.lastError || 'VIP assignment is pending.');
    }
    if (op?.status === 'done') {
      grant = await store.get('grant', userId);
      if (grant?.lastOperationId === op.id) await recordBoosterTransition('granted', grant, guard, op);
    }
    if (op && TERMINAL_STATES.includes(op.status) && control.pendingOperationId) {
      await setState(control.state || 'pending', control.lastError || '', { pendingOperationId: null, operationIntent: null,
        ...(op.status === 'failed' ? { availableAt: new Date(now() + 60000) } : {}) });
      if (op.status === 'failed') return setState(Number(op.lastFailureStatus) === 409 || /slots?/i.test(op.lastError || '') ? 'waiting_slot' : control.paused ? 'paused' : 'pending', op.lastError);
    }
    grant = await store.get('grant', userId);
    if (grant?.managed && ['revoking', 'revoke_pending'].includes(grant.status)) {
      if (finiteTime(grant.availableAt) > now()) return setState('removal_pending', grant.lastError || 'VIP removal is pending.');
      grant = await revokeGrant(grant, grant.revokeReason || 'booster_ended', guard);
      if (grant.status === 'revoke_pending') return setState('removal_pending', grant.lastError);
    }
    let live;
    try { live = await api.getVip(userId); }
    catch (err) { return setState('unknown', `Twitch VIP status could not be confirmed: ${messageOf(err)}`); }
    const active = sources.filter((source) => boosterSourceActive(source, now()));
    const baseActive = await baseBenefitActive(grant);
    if (live) {
      if (!grant?.managed) return setState(active.length ? 'protected' : 'inactive', active.length ? 'An existing VIP is present. QwertBot has not taken ownership of it.' : '');
      if (baseActive) return setState(control.paused ? 'paused' : active.length ? 'covered' : 'inactive');
      if (active.length) {
        if (!grant.retainedByBoosters || (!grant.baseEntitlementEnded && vipTypeOf(grant) !== 'booster')) {
          const endedAt = grant.baseEntitlementEndedAt || (vipTypeOf(grant) === 'temporary' ? grant.expiresAt : grant.sessionEndedAt) || new Date(now());
          grant = await write('grant', userId, { retainedByBoosters: true,
            ...(vipTypeOf(grant) !== 'booster' ? { baseEntitlementEnded: true, baseEntitlementEndedAt: endedAt,
              boosterRetainedAt: grant.boosterRetainedAt || new Date(Math.max(finiteTime(endedAt), Math.min(...active.map((source) => finiteTime(source.firstEligibleAt) || now())))) } : {}),
            boosterSourceId: active[0].sourceId, lastError: '' }, guard);
        }
        return setState(control.paused ? 'paused' : 'active');
      }
      if (vipTypeOf(grant) === 'booster' || grant.retainedByBoosters) {
        const result = await revokeGrant(grant, 'booster_ended', guard);
        if (result.retainedByBoosters && result.managed && result.status === 'active') return setState('unknown', result.lastError || 'Waiting for confirmed Discord status before removing Booster VIP.');
        return setState(result.status === 'revoke_pending' ? 'removal_pending' : 'inactive', result.lastError || '');
      }
      return setState('inactive');
    }
    if (grant?.managed && ['active', 'permanent'].includes(grant.status)) {
      await setBoosterPausedInternal(userId, true, guard);
      return setState('paused', 'The saved VIP is unexpectedly absent on Twitch. Auto-grant is paused so an outside removal does not overwrite another VIP benefit; review the VIP controls before resuming.');
    }
    if (control.paused) return setState('paused');
    if (!active.length || !sources.some((source) => source.eligible && !source.retired)) return setState('inactive');
    const fresh = sources.filter((source) => boosterSourceFreshForGrant(source, now()));
    if (!fresh.length) return setState('unknown', 'A fresh Discord Booster verification is required before assignment.');
    if (finiteTime(control.availableAt) > now()) return control;
    try { await ensureUserReady(userId, guard); }
    catch (err) { return setState('pending', messageOf(err)); }
    const owner = await broadcasterId();
    if (grant?.broadcasterId && grant.broadcasterId !== owner) return setState('unknown', 'The saved VIP belongs to a different broadcaster.');
    const source = fresh[0];
    const id = `booster-${randomUUID()}`;
    const intent = { source: 'booster', rewardTitle: 'Discord Booster VIP', userId, broadcasterId: owner,
      username: source.username, displayName: source.displayName, vipType: 'booster', durationAmount: null, durationUnit: null, durationSeconds: null,
      boosterSourceId: source.sourceId, boosterSourceIds: fresh.map((row) => row.sourceId),
      status: 'pending', attempts: 0, availableAt: new Date(now()), redeemedAt: new Date(now()), lastError: '' };
    await setState('pending', '', { pendingOperationId: id, operationIntent: intent, availableAt: null });
    await guard();
    op = await store.insert('redemption', id, intent);
    op = await processOperation(op, guard);
    if (op.status === 'done') {
      grant = await store.get('grant', userId);
      await recordBoosterTransition('granted', grant, guard, op);
      return setState('active', '', { pendingOperationId: null, operationIntent: null });
    }
    if (op.status === 'review') return setState('unknown', op.lastError);
    if (op.status === 'failed') return setState(Number(op.lastFailureStatus) === 409 || /slots?/i.test(op.lastError || '') ? 'waiting_slot' : 'pending', op.lastError, { availableAt: new Date(now() + 60000) });
    return setState('pending', op.lastError || 'VIP assignment is pending.');
  }
  const operationView = (op, notices = []) => projectOperation(op, notices, now);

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
        const observed = config.vipType === 'stream_session' ? await refreshSession(guard, { force: true }) : null;
        const pause = await rewardPauseState({ ...config, rewardId }, observed, guard);
        await guard();
        remote = await api.updateReward(rewardId, rewardBody({ ...config, paused: pause.paused }));
        saved = await write('reward', rewardId, { ...config, autoPausedReason: pause.autoPausedReason,
          lastAppliedPaused: pause.paused, autoPausePending: false, autoPauseError: '', lastError: '' }, guard);
      } catch (err) {
        await write('reward', rewardId, { lastError: messageOf(err) }, guard);
        throw problem(`Reward saved, but Twitch settings need another attempt: ${messageOf(err)} Refresh and edit this reward.`, err.status || 502);
      }
      schedule();
      return { reward: rewardView(saved, remote, await getSettings()), message: 'VIP reward created.' };
    });
  }
  async function updateReward(rewardId, input) {
    return locked(async (guard) => {
      const owner = await broadcasterId();
      const saved = await store.get('reward', rewardId);
      if (saved && saved.broadcasterId !== owner) throw problem('The reward belongs to a different broadcaster.', 409);
      if (saved && Object.keys(input).every((key) => ['responseMode', 'responses'].includes(key))) {
        const config = normalizeReward(input, saved);
        const updated = await write('reward', rewardId, { responseMode: config.responseMode, responses: config.responses }, guard);
        return { reward: rewardView(updated, null, await getSettings()), message: 'VIP reward responses updated.' };
      }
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
      try {
        const observed = config.vipType === 'stream_session' ? await refreshSession(guard, { force: true }) : null;
        const pause = await rewardPauseState({ ...config, rewardId }, observed, guard);
        await guard(); updated = await api.updateReward(rewardId, rewardBody({ ...config, paused: pause.paused }));
        await write('reward', rewardId, { autoPausedReason: pause.autoPausedReason, lastAppliedPaused: pause.paused,
          autoPausePending: false, autoPauseError: '' }, guard);
      }
      catch (err) { await write('reward', rewardId, { lastError: messageOf(err) }, guard); throw err; }
      schedule();
      return { reward: rewardView(await store.get('reward', rewardId), updated, await getSettings()), message: 'VIP reward updated.' };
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
      eligibilityAtRedemption, responseSnapshot: effectiveRewardResponses(reward, await getSettings()), responseCheckPending: true,
      status: twitchStatus === 'CANCELED' ? 'canceled' : twitchStatus === 'FULFILLED' ? 'external_fulfilled' : 'pending',
      twitchStatus, redeemedAt: new Date(redeemedAt),
      redeemedAtRaw: typeof event.redeemed_at === 'string' ? event.redeemed_at.slice(0, 128) : new Date(redeemedAt).toISOString(),
      redeemedAtOrder: redemptionOrderKey(event.redeemed_at, new Date(redeemedAt)),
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
    if (!isPointsRedemption(op)) return { status: 'UNFULFILLED' };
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
    if (!isPointsRedemption(op)) return opWrite(op, { status: 'failed', availableAt: null }, guard);
    const state = String(current.status).toUpperCase();
    if (state === 'FULFILLED') return markReview(op, `${op.lastError || 'VIP assignment failed.'} Twitch already fulfilled this redemption; its points cannot now be refunded by the API.`, guard);
    if (state !== 'CANCELED') {
      try { await finishStatus(op, 'CANCELED', guard); }
      catch (err) { return retryLater(op, err, guard, 'refund_pending'); }
    }
    return opWrite(op, { status: 'refunded', twitchStatus: 'CANCELED', availableAt: null, completedAt: new Date(now()) }, guard);
  }
  async function assignmentFailed(op, err, current, guard, failureReason = op.failureReason || 'assignmentFailed') {
    const updated = await opWrite(op, { status: !isPointsRedemption(op) ? 'failed' : 'refund_pending',
      failureReason, quotaReleased: true, lastFailureStatus: Number(err?.status || 0), lastError: messageOf(err), availableAt: new Date(now()) }, guard);
    await updateQuota(updated, 'release', guard);
    return !isPointsRedemption(op) ? updated : settleRefund(updated, current, guard);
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
      const startsAt = op.mode === 'upgrade' || current?.retainedByBoosters && op.mode === 'extend' ? finiteTime(op.confirmedAt) || now() : finiteTime(op.grantedAt) || now();
      const history = ['add', 'upgrade'].includes(op.mode) || current?.retainedByBoosters ? closedGrantHistory(current, startsAt) : {};
      await write('grant', op.userId, { userId: op.userId, username: op.username, displayName: op.displayName,
        broadcasterId: op.broadcasterId, managed: true, vipType, origin: 'qwertbot',
        status: vipType === 'permanent' ? 'permanent' : 'active', expiresAt: vipType !== 'temporary' ? null : op.plannedExpiresAt,
        sessionId: vipType === 'stream_session' ? op.sessionId : null, sessionStartedAt: op.sessionStartedAt || null,
        sessionStreamId: op.sessionStreamId || null, sessionEndedAt: null,
        baseEntitlementEnded: false, baseEntitlementEndedAt: null, retainedByBoosters: vipType === 'booster', boosterRetainedAt: null,
        boosterSourceId: op.boosterSourceId || null, boosterTransitionPending: op.source === 'booster' ? 'granted' : null,
        grantedAt: new Date(startsAt), revokedAt: null, ...history,
        revision: Number(op.baseRevision || 0) + 1, lastOperationId: op.id, lastError: '',
        revokeReason: '', availableAt: null, lastRewardTitle: op.rewardTitle || 'Manual VIP' }, guard);
    }
    await updateQuota(op, 'successful', guard);
    return opWrite(op, { status: !isPointsRedemption(op) ? 'done' : 'fulfill_pending', phase: 'applied', applied: true,
      availableAt: !isPointsRedemption(op) ? null : new Date(now()), lastError: '',
      ...(!isPointsRedemption(op) ? { completedAt: new Date(now()) } : {}) }, guard);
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
    const type = eligibility.vipType;
    return assignmentFailed(op, `${vipLabel(type)} was already active for this request. Existing VIP time and status were left unchanged.`,
      current, guard, type === 'temporary' ? 'alreadyTemporary' : type === 'stream_session' ? 'alreadySession' : type === 'booster' ? 'alreadyBooster' : 'alreadyPermanent');
  }
  const membershipEligibility = (saved, owner) => projectMembershipEligibility(saved, owner, now);
  async function rewardEligibility(op, owner) {
    if (op.eligibilityAtRedemption?.blocked) {
      const recorded = op.eligibilityAtRedemption;
      const session = recorded.vipType === 'stream_session' && recorded.sessionId ? await savedSession(recorded.sessionId) : null;
      if (!session || session.status !== 'ended' || finiteTime(recorded.checkedAt) < finiteTime(session.endedAt)) return recorded;
    }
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
  async function processOperationState(input, guard, initialSessionObservation = null, firstSessionId = '') {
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
      return markReview(op, `VIP assignment may have reached Twitch, but confirmation was lost. Check the viewer in Twitch. Retry only if they are not a VIP; ${isPointsRedemption(op)
        ? 'Reject refunds points and leaves any existing VIP untouched.' : 'closing this request leaves any existing VIP untouched.'}`, guard);
    }
    if (twitchStatus !== 'UNFULFILLED') return opWrite(op, { status: twitchStatus === 'CANCELED' ? 'canceled' : 'external_fulfilled', twitchStatus,
      availableAt: null, lastError: twitchStatus === 'FULFILLED' ? 'Someone fulfilled this request outside QwertBot before VIP assignment. Check the viewer manually.' : '' }, guard);
    if (op.source === 'booster') {
      const admission = await boosterAdmission(op);
      if (admission.eligible === false) return assignmentFailed(op, admission.error, current, guard);
      if (admission.eligible === null) return retryLater(op, Object.assign(new Error(admission.error), { retryAfterMs: 60000 }), guard);
    }
    let sessionObservation = null;
    if (vipTypeOf(op) === 'stream_session' || vipTypeOf(grant) === 'stream_session') {
      // First's admission may have just observed a disconnect. Reuse that
      // evidence for this attempt: a second read turning live must not bypass
      // its collection gate and immediately dispatch an uncollected winner.
      sessionObservation = initialSessionObservation || await refreshSession(guard, { force: true });
      if (!sessionObservation.verified && vipTypeOf(op) === 'stream_session') return retryLater(op, sessionUnavailable(sessionObservation), guard);
      if (firstSessionId && sessionObservation.current?.sessionId !== firstSessionId) {
        return retryLater(op, 'The stream session changed while choosing First. This request will be checked against its stream session before assigning VIP.', guard, 'pending');
      }
      await expireEndedSessionGrants(guard, op.userId);
    }
    if (isPointsRedemption(op)) {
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
        if (isPointsRedemption(op)) return rejectIneligible(op, { blocked: true, basis: 'removal_pending', checkedAt: new Date(now()) }, current, guard);
        return retryLater(op, 'A previous VIP removal is still pending. This request will wait until that removal is confirmed.', guard, 'pending');
      }
      const owned = Boolean(op.source === 'manual' && vipTypeOf(op) !== 'stream_session' && live && saved?.managed && saved.status === 'active' && vipTypeOf(saved) === 'temporary' && saved.broadcasterId === owner);
      if (live && isPointsRedemption(op)) return rejectIneligible(op, membershipEligibility(saved, owner), current, guard);
      if (live && !owned) return assignmentFailed(op, 'The viewer already has Permanent VIP or a VIP added outside this request. Their current badge was left unchanged.', current, guard);
      const base = owned ? Math.max(now(), finiteTime(saved.expiresAt)) : now();
      const timed = vipTypeOf(op) === 'temporary';
      const expiry = timed ? base + op.durationSeconds * 1000 : null;
      if (timed && (!Number.isFinite(expiry) || expiry > 8640000000000000)) return assignmentFailed(op, 'The combined VIP duration is too large.', current, guard);
      op = await opWrite(op, { status: 'granting', phase: 'prepared', mode: owned ? (timed ? 'extend' : 'upgrade') : 'add',
        vipType: vipTypeOf(op), plannedExpiresAt: timed ? new Date(expiry) : null, previousExpiresAt: owned ? saved.expiresAt : null,
        previousVipType: owned ? 'temporary' : null, baseRevision: Number(saved?.revision || 0),
        baseGrantLastOperationId: saved?.lastOperationId || '', grantedAt: saved?.grantedAt || new Date(now()), lastError: '' }, guard);
    }
    if (vipTypeOf(op) === 'stream_session') {
      const bound = await bindStreamSession(op, current, guard, sessionObservation);
      if (bound.operation) return bound.operation;
      op = bound.op;
    }
    if (op.mode === 'add') {
      // Recheck before the first dispatch, including after a prepared-stage
      // restart. A manually added VIP must never acquire an automatic expiry.
      let live;
      try { live = await api.getVip(op.userId); }
      catch (err) { return retryLater(op, err, guard); }
      if (live && isPointsRedemption(op)) return rejectIneligible(op, membershipEligibility(await store.get('grant', op.userId), owner), current, guard);
      if (live) return assignmentFailed(op, 'The viewer became a VIP before QwertBot assigned it. Their current badge was left unchanged.', current, guard);
      if (op.source === 'booster' && typeof canGrantBoosterVip === 'function') {
        const sources = (await boosterSources(op.userId)).filter((source) => op.boosterSourceIds?.includes(source.sourceId) && boosterSourceFreshForGrant(source, now()));
        let allowed = false;
        for (const source of sources) {
          try { await guard(); if (await canGrantBoosterVip({ source }) === true) { allowed = true; break; } }
          catch (_) { /* Unknown link/Discord status cannot authorize an Add. */ }
        }
        if (!allowed) return retryLater(op, Object.assign(new Error('The current verified account link does not yet authorize this Booster grant. Waiting for a fresh verification.'), { retryAfterMs: 60000 }), guard, 'granting');
      }
      // All Add VIP calls run under the shared VIP lease. Check again on every
      // attempt, including prepared requests resumed after a restart.
      if (isPointsRedemption(op)) {
        const reward = await store.get('reward', op.rewardId);
        if (reward?.maxRedemptionsEnabled && (await lifetimeQuota(reward)).full) {
          return assignmentFailed(op, 'This reward has reached its maximum redemptions.', current, guard, 'lifetimeLimit');
        }
      }
      op = await opWrite(op, { phase: 'dispatched', attemptedAt: new Date(now()) }, guard);
      try { await guard(); await api.addVip(op.userId); }
      catch (err) {
        if (unknownOutcome(err)) return markReview(op, `VIP assignment may have reached Twitch, but confirmation was lost. Retry only after checking that the viewer is not a VIP. ${isPointsRedemption(op)
          ? 'Reject refunds points without removing any existing VIP.' : 'Close this request to leave any unconfirmed existing VIP untouched.'}`, guard);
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
    op = await opWrite(op, { phase: 'confirmed', confirmedAt: new Date(confirmedAt), plannedExpiresAt: vipTypeOf(op) !== 'temporary' ? null : new Date(
      (op.mode === 'extend' ? Math.max(confirmedAt, finiteTime(op.previousExpiresAt)) : confirmedAt) + op.durationSeconds * 1000),
      grantedAt: op.mode === 'add' ? new Date(confirmedAt) : op.grantedAt }, guard);
    op = await applyConfirmed(op, guard);
    return op.status === 'fulfill_pending' ? settleFulfillment(op, current, guard) : op;
  }
  async function processOperation(input, guard) {
    return finishOperation(await processFirstOperation(input, guard), guard);
  }
  async function finishOperation(result, guard) {
    await stageResponseNoticeSafely(result, guard);
    if (vipTypeOf(result) === 'stream_session') {
      try {
        await expireEndedSessionGrants(guard, result.userId);
        const current = await store.get('session', 'current');
        const monitor = await store.get('session_monitor', 'current');
        await reconcileRewards({ current, verified: monitor?.verified === true }, guard);
      } catch (err) { if (err?.cancelled) throw err; logger.warn('[VIP Session] Reward pause reconciliation pending:', messageOf(err)); }
    }
    if (result?.rewardId && vipTypeOf(result) !== 'stream_session' && isPointsRedemption(result)) {
      try {
        const reward = await store.get('reward', result.rewardId);
        if (reward?.maxRedemptionsEnabled) await reconcileRewards(null, guard, reward);
      } catch (err) { if (err?.cancelled) throw err; logger.warn('[VIP] Reward pause pending:', messageOf(err)); }
    }
    return result;
  }

  async function stageResponseNoticeSafely(op, guard) {
    if (!op || !isPointsRedemption(op) || !op.responseSnapshot || !op.responseCheckPending) return;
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
    const [op, reward, settings] = await Promise.all([store.get('redemption', notice.redemptionId), store.get('reward', notice.rewardId), getSettings()]);
    if (!op?.responseSnapshot || op.responseSnapshot.enabled !== true || !isPointsRedemption(op) ||
      selectVipResponseOutcome(op) !== notice.outcome || op.broadcasterId !== notice.broadcasterId) return false;
    // Disabling responses (or silencing this outcome) stops unsent notices
    // immediately. Other template edits apply only to new receipt snapshots.
    const effective = effectiveRewardResponses(reward, settings);
    if (!reward || effective.enabled !== true || typeof effective[notice.outcome] !== 'string' || !effective[notice.outcome].trim()) return false;
    if (notice.outcome === 'success') {
      const grant = await store.get('grant', op.userId);
      if (!grant?.managed || grant.lastOperationId !== op.id || grant.broadcasterId !== op.broadcasterId || vipTypeOf(grant) !== vipTypeOf(op)) return false;
      const type = vipTypeOf(op);
      const session = type === 'stream_session' ? await savedSession(grant.sessionId) : null;
      const active = type === 'permanent' ? grant.status === 'permanent' : type === 'stream_session'
        ? grant.status === 'active' && session && session.status !== 'ended'
        : grant.status === 'active' && finiteTime(grant.expiresAt) > now();
      if (!active) return false;
      // A moderator may remove a badge directly on Twitch while chat is
      // unavailable. Verify only immediately before a new success message;
      // membership lookup failure defers chat without affecting the receipt.
      if (verifyMembership) {
        if (!await api.getVip(op.userId)) return false;
        if (type === 'stream_session') {
          const monitor = await store.get('session_monitor', 'current');
          if (finiteTime(monitor?.retryAt) > now()) throw sessionUnavailable({ error: monitor.lastError,
            retryAfterMs: finiteTime(monitor.retryAt) - now() });
          let stream;
          try { stream = await api.getStream(); }
          catch (err) {
            const retryAfterMs = streamRetryDelay(err);
            await operationContext.assertOperation();
            await store.set('session_monitor', 'current', { verified: false, lastAttemptAt: new Date(now()),
              retryAt: new Date(now() + retryAfterMs), lastError: messageOf(err) });
            err.retryAfterMs = retryAfterMs;
            throw err;
          }
          if (!stream) return false;
          // This is a read-only preflight. It never closes a session, changes
          // quota, pauses a reward, or revokes a badge from the chat worker.
          const comparison = reconcileVipSession(session, { stream, observedAt: new Date(now()),
            graceSeconds: settings.reconnectGraceMinutes * 60 });
          if (comparison.current?.status !== 'live' || comparison.current.sessionId !== op.sessionId) return false;
        }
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
    return { operation: operationView(result), message: result.status === 'done' ? `${vipLabel(vipTypeOf(result))} saved.` : 'VIP operation saved. Check its status in Redemption History.' };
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
    if (reason !== 'manual') {
      const sources = await boosterSources(grant.userId);
      const active = sources.filter((source) => boosterSourceActive(source, now()));
      let canRemove = !active.length;
      if (canRemove && typeof canRemoveBoosterVip === 'function') {
        try { await guard(); canRemove = await canRemoveBoosterVip({ userId: grant.userId, sources, boosterOnly: reason === 'booster_ended' || grant.retainedByBoosters === true || vipTypeOf(grant) === 'booster' }) === true; }
        catch (_) { canRemove = false; }
      }
      if (!canRemove) {
        const endedAt = grant.baseEntitlementEndedAt || (reason === 'expired' ? grant.expiresAt : reason === 'session_ended' ? grant.sessionEndedAt : null) || new Date(now());
        const error = active.length ? '' : 'Discord Booster status could not be confirmed for removal. The owned VIP is being retained until verification succeeds.';
        if (['revoking', 'revoke_pending'].includes(grant.status) && grant.removalOutcomeUncertain !== false) {
          let absent = false;
          try { absent = !await api.getVip(grant.userId); } catch (_) {}
          if (absent) {
            const removed = await write('grant', grant.userId, { managed: false, status: 'revoked', revokedAt: new Date(now()),
              removalOutcomeUncertain: false, availableAt: null, lastError: '', revision: Number(grant.revision || 0) + 1,
              ...(reason === 'booster_ended' ? { boosterTransitionPending: 'removed' } : {}) }, guard);
            if (reason === 'booster_ended') await recordBoosterTransition('removed', removed, guard);
            return removed;
          }
          return write('grant', grant.userId, { status: 'revoke_pending', availableAt: new Date(now() + 30000),
            lastError: 'An earlier removal is unconfirmed. Current Booster eligibility prevents another automatic removal; QwertBot is checking whether the badge remains.' }, guard);
        }
        if (grant.status === 'active' && grant.retainedByBoosters && (grant.baseEntitlementEnded || vipTypeOf(grant) === 'booster') && grant.lastError === error) return grant;
        return write('grant', grant.userId, { status: 'active', retainedByBoosters: true,
          ...(vipTypeOf(grant) !== 'booster' ? { baseEntitlementEnded: true, baseEntitlementEndedAt: endedAt,
            boosterRetainedAt: grant.boosterRetainedAt || new Date(Math.max(finiteTime(endedAt), active.length
              ? Math.min(...active.map((source) => finiteTime(source.firstEligibleAt) || now())) : now())) } : {}),
          boosterSourceId: active[0]?.sourceId || grant.boosterSourceId || sources[sources.length - 1]?.sourceId || null,
          removalOutcomeUncertain: false, lastError: error, revokeReason: '', availableAt: null }, guard);
      }
    }
    grant = await write('grant', grant.userId, { status: 'revoking', revokeReason: reason, removalOutcomeUncertain: true, lastError: '' }, guard);
    try {
      if (await api.getVip(grant.userId)) { await guard(); await api.removeVip(grant.userId); }
    } catch (err) {
      let absent = false;
      try { absent = !await api.getVip(grant.userId); } catch (_) {}
      if (!absent) return write('grant', grant.userId, { status: 'revoke_pending', lastError: messageOf(err), removalOutcomeUncertain: unknownOutcome(err),
        availableAt: new Date(now() + Math.max(30000, Number(err.retryAfterMs || 0))) }, guard);
    }
    const updated = await write('grant', grant.userId, { managed: false, status: ['expired', 'session_ended'].includes(reason) ? 'expired' : 'revoked',
      revokedAt: new Date(now()), availableAt: null, lastError: '', revision: Number(grant.revision || 0) + 1,
      removalOutcomeUncertain: false,
      ...(reason === 'booster_ended' ? { boosterTransitionPending: 'removed' } : {}) }, guard);
    if (reason === 'booster_ended') {
      try { await recordBoosterTransition('removed', updated, guard); }
      catch (err) { if (err?.cancelled) throw err; logger.warn('[Booster VIP] Removal notification is pending:', messageOf(err)); }
    }
    return updated;
  }
  async function revoke(userId) {
    return locked(async (guard) => {
      if ((await boosterSources(userId)).length) await setBoosterPausedInternal(userId, true, guard);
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
      if (!grant?.managed || grant.status !== 'active' || !['temporary', 'stream_session', 'booster'].includes(vipTypeOf(grant)) && !grant.retainedByBoosters) throw problem('Only an active Temporary VIP, Stream Session VIP, or Booster VIP can be made permanent. A pending removal must be resolved first.', 409);
      if (grant.broadcasterId !== await broadcasterId()) throw problem('This saved VIP belongs to a different broadcaster.', 409);
      if (!await api.getVip(userId)) throw problem('This viewer is no longer a VIP on Twitch.', 409);
      const saved = await write('grant', userId, { managed: true, vipType: 'permanent', origin: 'qwertbot', status: 'permanent', expiresAt: null,
        ...closedGrantHistory(grant, now()), grantedAt: new Date(now()), sessionId: null, sessionEndedAt: null,
        baseEntitlementEnded: false, baseEntitlementEndedAt: null, retainedByBoosters: false, boosterRetainedAt: null,
        revision: Number(grant.revision || 0) + 1, lastError: '', availableAt: null }, guard);
      return { vip: saved, message: 'Permanent VIP saved. It has no automatic expiry and can still be revoked from this UI.' };
    });
  }
  async function recoveryEvidence(op, guard) {
    let ownerError;
    try { if (await broadcasterId() !== op.broadcasterId) throw problem('The saved request belongs to a different broadcaster.', 409); }
    catch (err) { ownerError = err; }
    const sessionObservation = !ownerError && vipTypeOf(op) === 'stream_session' && guard ? await refreshSession(guard, { force: true }) : null;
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
      if (!isPointsRedemption(op)) evidence.redemptionStatus = 'NOT_APPLICABLE';
      else if (['UNFULFILLED', 'FULFILLED', 'CANCELED'].includes(status)) evidence.redemptionStatus = status;
      else evidence.redemptionError = 'Twitch returned an unknown redemption status.';
    } else evidence.redemptionError = messageOf(results[1].reason);
    evidence.confirmationEligible = Boolean(uncertainAdd(op) && evidence.vipStatus === 'present' &&
      ['UNFULFILLED', 'NOT_APPLICABLE'].includes(evidence.redemptionStatus) && baselineMatches(op, grant));
    if (op.source === 'booster') {
      const admission = await boosterAdmission(op);
      evidence.boosterEligible = admission.eligible === true;
      evidence.boosterError = admission.error || '';
      if (evidence.boosterEligible && typeof canGrantBoosterVip === 'function') {
        let authorized = false;
        for (const source of (await boosterSources(op.userId)).filter((row) => op.boosterSourceIds?.includes(row.sourceId) && boosterSourceFreshForGrant(row, now()))) {
          try { if (await canGrantBoosterVip({ source }) === true) { authorized = true; break; } } catch (_) {}
        }
        evidence.boosterEligible = authorized;
        if (!authorized) evidence.boosterError = 'The current verified account link no longer confirms this Booster entitlement.';
      }
      evidence.confirmationEligible &&= evidence.boosterEligible;
    }
    if (vipTypeOf(op) === 'stream_session') {
      const session = sessionObservation?.current;
      const quota = await sessionQuota(op.sessionId, op.rewardId);
      const reserved = !isPointsRedemption(op) || quota.entries.some((entry) => entry.redemptionId === op.id && entry.status === 'reserved');
      evidence.sessionStatus = sessionObservation?.verified ? session?.status || 'offline' : 'unknown';
      evidence.sessionEligible = Boolean(sessionObservation?.verified && session?.status === 'live' && session.sessionId === op.sessionId &&
        sessionContainsRedemption(session, op.redeemedAt) && reserved);
      evidence.sessionError = evidence.sessionEligible ? '' : !sessionObservation?.verified
        ? 'The current stream could not be verified. Verify again before confirming Stream Session VIP.'
        : 'The original stream session is not active or its reserved winner slot is unavailable. This request cannot become VIP in a later stream.';
      evidence.confirmationEligible &&= evidence.sessionEligible;
    }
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
      patch.status = evidence.redemptionStatus === 'CANCELED' ? (op.status === 'refunded' ? 'refunded' : 'canceled') : op.applied ? 'fulfilled' : 'external_fulfilled';
      patch.availableAt = null;
      patch.completedAt = op.completedAt || new Date(now());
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
      const read = await recoveryEvidence(op, guard);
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
      const read = await recoveryEvidence(op, guard);
      if (!read.evidence.confirmationEligible) {
        op = await saveVerification(op, read, guard);
        await stageResponseNoticeSafely(op, guard);
        const reason = read.evidence.boosterEligible === false ? read.evidence.boosterError : read.evidence.sessionEligible === false ? read.evidence.sessionError : read.evidence.vipStatus === 'absent'
          ? 'The viewer is no longer a VIP. Retry the request if Twitch still shows it as unfulfilled.'
          : read.evidence.vipStatus === 'unknown' || read.evidence.redemptionStatus === 'UNKNOWN'
            ? 'Twitch status could not be confirmed. No VIP was adopted.'
            : ['CANCELED', 'FULFILLED'].includes(read.evidence.redemptionStatus)
              ? 'Twitch already resolved this request. No VIP was adopted.'
              : 'The current VIP no longer matches the saved request. No VIP was adopted.';
        throw problem(reason, 409);
      }
      const entitlement = op.source === 'booster' ? { vipType: 'booster', durationAmount: null, durationUnit: null, durationSeconds: null } : normalizeEntitlement(op);
      const confirmedAt = new Date(now());
      op = await opWrite(op, { ...entitlement, status: 'granting', phase: 'confirmed', grantedAt: confirmedAt, confirmedAt,
        plannedExpiresAt: entitlement.vipType !== 'temporary' ? null : new Date(now() + entitlement.durationSeconds * 1000),
        confirmation: { actor: String(actor || 'authenticated_webui').slice(0, 100), confirmedAt, verificationId,
          verificationCheckedAt: evidence.checkedAt, recheckedAt: read.evidence.checkedAt,
          vipStatus: read.evidence.vipStatus, redemptionStatus: read.evidence.redemptionStatus,
          statement: 'The moderator explicitly confirmed that the current VIP belongs to this request.' },
        recovery: { ...read.evidence, verificationId: '', stale: true, confirmationEligible: false }, recoveryGuard: null,
        availableAt: new Date(now()), lastError: '' }, guard);
      op = await applyConfirmed(op, guard);
      if (op.status === 'fulfill_pending') op = await settleFulfillment(op, read.current, guard);
      await finishOperation(op, guard);
      return { operation: operationView(op), message: op.status === 'fulfilled' || op.status === 'done'
        ? `${vipLabel(entitlement.vipType)} confirmed${!isPointsRedemption(op) ? '.' : ' and redemption fulfilled.'}`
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
          const read = await recoveryEvidence(op, guard);
          op = await saveVerification(op, read, guard);
          if (TERMINAL_STATES.includes(op.status)) return { operation: operationView(op), message: 'Twitch already resolved this request. Its saved status was reconciled without changing any VIP.' };
          if (read.evidence.vipStatus === 'unknown' || read.evidence.redemptionStatus === 'UNKNOWN') throw problem('Current Twitch status is unknown. Verify again before retrying; no VIP assignment was attempted.', 409);
          if (read.evidence.vipStatus === 'present') throw problem(`This viewer is currently a VIP, and the earlier assignment was not confirmed. ${isPointsRedemption(op)
            ? 'Use Confirm & Fulfill only if that badge belongs to this request, or Reject to refund points and leave it unchanged.'
            : 'Confirm only if that badge belongs to this request, or close the request and leave the badge unchanged.'}`, 409);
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
      if (op.source === 'booster') await setBoosterPausedInternal(op.userId, true, guard);
      op = await opWrite(op, { status: 'refund_pending', availableAt: new Date(now()),
        failureReason: 'rejected',
        lastError: 'Rejected from QwertBot. Any unconfirmed existing VIP has been left untouched.' }, guard);
      let current;
      try { current = await liveRedemption(op); }
      catch (err) { const pending = await retryLater(op, err, guard, 'refund_pending'); await stageResponseNoticeSafely(pending, guard); return { operation: operationView(pending), message: 'Rejection saved; refund is pending Twitch confirmation.' }; }
      const result = await settleRefund(op, current, guard);
      await finishOperation(result, guard);
      return { operation: operationView(result), message: result.status === 'refunded' ? 'Redemption rejected and points refunded.' : result.status === 'failed'
        ? op.source === 'booster' ? 'Booster VIP request closed. Auto-grant is paused for this viewer.' : 'Manual VIP operation closed.' : 'Rejection saved; check the refund status.' };
    });
  }

  const getViewerVipInfo = createVipInfoReader({ now, broadcasterId,
    getVip: (userId) => api.getVip(userId),
    readRecord: (kind, id) => store.get(kind, id),
    listRecords: (kind, query, options) => store.list(kind, query, options),
    boosterSources, savedSession, scanMs });

  async function getState() {
    const [rewards, grants, recent, unresolved, settings, currentSession, sessionMonitor, boosterRows] = await Promise.all([
      store.list('reward', {}, { limit: 100 }), store.list('grant', {}, { limit: 5000 }),
      store.list('redemption', {}, { limit: 200, sort: { createdAt: -1 } }),
      store.list('redemption', { $or: [{ status: { $in: [...WORK_STATES, 'review'] } }, { sessionQuotaHeld: true }] }, { limit: 5000, sort: { createdAt: 1 } }),
      getSettings(), store.get('session', 'current'), store.get('session_monitor', 'current'), boosterSources()
    ]);
    const history = [...new Map([...unresolved, ...recent].map((row) => [row.id, row])).values()];
    const notices = await store.list('notice', { redemptionId: { $in: history.map((row) => row.id) } }, { limit: 10000 });
    const errors = lastError ? [lastError] : [];
    if (sessionMonitor?.lastError) errors.push(`Stream session status: ${sessionMonitor.lastError}`);
    const session = { ...(currentSession || {}), sessionId: currentSession?.sessionId || null,
      verified: sessionMonitor?.verified === true,
      status: sessionMonitor?.verified !== true ? 'unknown' : currentSession?.status || 'offline',
      lastKnownStatus: currentSession?.status || null, lastError: sessionMonitor?.lastError || '' };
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
    const rewardMap = new Map(rewards.map((row) => [row.rewardId, rewardView(row, null, settings)]));
    for (const row of remoteRewards) rewardMap.set(row.id, rewardView(rewards.find((saved) => saved.rewardId === row.id), row, settings));
    for (const reward of rewardMap.values()) {
      const quota = reward.vipType === 'stream_session' ? await sessionQuota(currentSession?.sessionId, reward.rewardId) : null;
      if (reward.maxRedemptionsEnabled) {
        const totals = await lifetimeQuota(reward);
        reward.lifetimeSuccessful = totals.successful;
        reward.lifetimeReserved = totals.reserved;
      }
      reward.sessionSuccessful = quota?.successful || 0; reward.sessionReserved = quota?.reserved || 0;
    }
    const vipMap = new Map();
    const sourceViews = (userId) => boosterRows.filter((source) => source.twitchUserId === userId && boosterSourceActive(source, now()))
      .map((source) => ({ type: 'booster', label: 'Discord Booster VIP', sourceId: source.sourceId, guildId: source.guildId,
        discordUserId: source.discordUserId, expiresAt: source.eligible ? null : source.removalAt || null,
        eligible: source.eligible === true, paused: false }));
    for (const remote of remoteVips) vipMap.set(remote.user_id, { userId: remote.user_id, username: remote.user_login,
      displayName: remote.user_name, managed: false, vipType: 'permanent', permanent: true, status: 'permanent',
      origin: 'external', originDetail: 'No QwertBot grant record. No automatic expiry.',
      activeSources: [{ type: 'external', label: 'Existing VIP; not assigned by QwertBot' }, ...sourceViews(remote.user_id)],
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
      const baseType = vipTypeOf(row);
      const vipType = row.retainedByBoosters ? 'booster' : baseType;
      const active = row.managed && row.status === 'active' && ['temporary', 'stream_session', 'booster'].includes(vipType) && !missing;
      const boundSession = baseType === 'stream_session' && row.sessionId ? await savedSession(row.sessionId) : null;
      const activeSources = sourceViews(row.userId);
      if (await baseBenefitActive(row)) activeSources.unshift({ type: baseType, label: vipLabel(baseType),
        expiresAt: baseType === 'temporary' ? row.expiresAt : null, sessionId: row.sessionId || null });
      if (vipType === 'booster' && !activeSources.length) activeSources.push({ type: 'booster', label: 'Booster removal awaiting verification', verificationPending: true });
      vipMap.set(row.userId, { userId: row.userId, username: live?.username || row.username, displayName: live?.displayName || row.displayName,
        managed: row.managed, vipType, permanent: vipType === 'permanent', origin: row.origin || 'qwertbot',
        activeSources, originDetail: row.origin === 'external' ? 'Removal explicitly requested through QwertBot.'
          : vipType === 'booster' ? 'VIP retained by the current Discord Booster entitlement. Other VIP benefits keep their original terms.'
          : vipType === 'permanent' ? 'Permanent VIP saved by QwertBot. No automatic expiry.' : vipType === 'stream_session'
            ? 'Stream Session VIP managed by QwertBot. Removed when its stream session ends after reconnect grace.' : 'Temporary VIP managed by QwertBot.',
        status: missing ? 'missing' : row.status, expiresAt: vipType === 'booster' ? null : row.expiresAt || null,
        benefitExpiresAt: row.expiresAt || null,
        sessionId: row.sessionId || null, sessionStatus: boundSession?.status || null, sessionGraceEndsAt: boundSession?.graceEndsAt || null,
        lastError: missing ? 'This viewer is no longer a VIP on Twitch.' : row.lastError || '',
        canExtend: active && vipType === 'temporary' && !row.baseEntitlementEnded, canRevoke: Boolean(row.managed || row.status === 'permanent'), canMakePermanent: active });
    }
    for (const row of history.filter((item) => item.status === 'review' && !item.applied)) {
      const vip = vipMap.get(row.userId);
      if (vip && !vip.managed) {
        vip.status = 'review'; vip.lastError = row.lastError; vip.origin = 'unconfirmed';
        vip.originDetail = 'Current VIP; assignment needs review. No expiry is tracked yet.';
        vip.canRevoke = false;
      }
    }
    return { authorization, settings, session, rewards: [...rewardMap.values()].sort((a, b) => a.title.localeCompare(b.title)),
      vips: [...vipMap.values()].sort((a, b) => (a.username || '').localeCompare(b.username || '')),
      redemptions: history.map((row) => operationView(row, notices.filter((notice) => notice.redemptionId === row.id))),
      responseDefaults: { ...DEFAULT_VIP_RESPONSES }, errors: [...new Set(errors)], updatedAt: new Date(now()),
      durationUnits: Object.keys(DURATION_UNITS), minimumDurationSeconds: 60, maximumDurationSeconds: MAX_DURATION_SECONDS };
  }
  async function runMaintenance({ scan = true } = {}) {
    if (maintenance) return maintenance;
    maintenance = locked(async (guard) => {
      lastError = '';
      let observedSession = null;
      if (await usesStreamSessions()) {
        observedSession = await refreshSession(guard);
        await expireEndedSessionGrants(guard);
      }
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
      if (observedSession) await expireEndedSessionGrants(guard);
      const grants = await store.list('grant', { managed: true }, { limit: 5000 });
      for (const row of grants) {
        if (vipTypeOf(row) === 'booster' && row.status === 'active') continue;
        if (vipTypeOf(row) === 'permanent' && !['revoking', 'revoke_pending'].includes(row.status)) continue;
        if (vipTypeOf(row) === 'stream_session' && row.status === 'active') continue;
        if (row.status === 'active' && finiteTime(row.expiresAt) > now()) continue;
        if (!['active', 'revoking', 'revoke_pending'].includes(row.status)) continue;
        if (row.availableAt && finiteTime(row.availableAt) > now()) continue;
        // Queue settlement can fail independently of the VIP API. Its retry
        // must not prevent an otherwise confirmed temporary badge from expiring.
        if ((await pendingForUser(row.userId)).some(blocksExpiry)) continue;
        try { await revokeGrant(row, row.revokeReason || 'expired', guard); }
        catch (err) {
          if (err?.cancelled) throw err;
          await write('grant', row.userId, { lastError: messageOf(err), availableAt: new Date(now() + 60000) }, guard);
        }
      }
      for (const op of await store.list('redemption', { responseCheckPending: true }, { limit: 200 })) {
        await stageResponseNoticeSafely(op, guard);
      }
      if (observedSession) {
        const current = await store.get('session', 'current');
        const monitor = await store.get('session_monitor', 'current');
        await reconcileRewards({ current, verified: monitor?.verified === true }, guard);
      }
      else await reconcileRewards(null, guard);
      for (const userId of new Set([...(await boosterSources()).map((source) => source.twitchUserId),
        ...grants.filter((grant) => grant.retainedByBoosters).map((grant) => grant.userId)])) {
        try { await reconcileBoosterUser(userId, guard); }
        catch (err) {
          if (err?.cancelled) throw err;
          await write('booster_control', userId, { state: 'unknown', lastError: messageOf(err) }, guard);
        }
      }
      // Future collection/retry deadlines are not in the due-work query above.
      // Recover their precise wake time after startup instead of waiting for the
      // normal 30-second maintenance interval.
      await restoreCollectionWake(guard);
      return { processed: pending.length };
    }).catch((err) => { lastError = messageOf(err); throw err; }).finally(() => {
      maintenance = null;
      if (scheduleRequested) { scheduleRequested = false; schedule(); }
    });
    return maintenance;
  }
  function schedule() {
    scheduleResponseNotices();
    if (!started) return;
    // An ingress event or collection deadline can arrive while maintenance is
    // awaiting Twitch. Retain that wake; otherwise it would be lost until poll.
    if (maintenance) { scheduleRequested = true; return; }
    if (wake) return;
    wake = operationContext.detached(() => setImmediate(() => {
      wake = null;
      if (started && maintenance) { scheduleRequested = true; return; }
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
    if (noticeWake) clearImmediate(noticeWake); noticeWake = null;
    ++collectionWakeGeneration;
    if (collectionWake !== null) clearCollectionTimeout(collectionWake);
    collectionWake = null; collectionWakeAt = 0; scheduleRequested = false; }
  async function stop() { quiesce(); await Promise.allSettled([...inFlight]); }
  function status() { return { running: started, pending: Boolean(maintenance), lastError, lastQueueScanAt: lastScanAt ? new Date(lastScanAt) : null }; }
  return { start, quiesce, stop, status, acceptRedemption, acceptStreamEvent, handleRedemption, getState, getViewerVipInfo, getSettings, updateSettings, createReward, updateReward,
    grant, extend, revoke, makePermanent, verifyRedemption, confirmRedemption, retryRedemption, rejectRedemption, runMaintenance, flushResponseNotices,
    syncBoosterEntitlement, setBoosterPaused, getBoosterEntitlements, getBoosterTransitions, ackBoosterTransition };
}

module.exports = { createTemporaryVipManager, normalizeDuration, normalizeEntitlement, normalizeReward, normalizeSettings, rewardBody, durationAtRedemption,
  DURATION_UNITS, MAX_DURATION_SECONDS, VERIFICATION_MAX_AGE_MS, NOTICE_LIFETIME_MS, MAX_ELIGIBILITY_HISTORY, FIRST_COLLECTION_MS };
