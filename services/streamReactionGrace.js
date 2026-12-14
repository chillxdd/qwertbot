'use strict';

const { createHash } = require('node:crypto');
const { collection, WRITE_OPTIONS, isDuplicate } = require('./reliability/store');
const context = require('./reliability/context');

const DEFAULT_GRACE_MINUTES = 5;
const MAX_GRACE_MINUTES = 60;
const MINUTE_MS = 60000;
const LIFECYCLE_TYPES = ['stream.online', 'stream.offline'];
const isLifecycleReaction = (type) => LIFECYCLE_TYPES.includes(type);

function normalizeGraceMinutes(value = DEFAULT_GRACE_MINUTES) {
  if (value === null || value === '' || typeof value === 'boolean' ||
      !['number', 'string'].includes(typeof value)) throw new Error('Reconnect grace must be a whole number from 0 to 60 minutes.');
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_GRACE_MINUTES) {
    throw new Error('Reconnect grace must be a whole number from 0 to 60 minutes.');
  }
  return minutes;
}
function graceForPayload(payload = {}) {
  // Old inbox rows predate this setting. A missing value uses the release
  // default; newly accepted disconnects carry an immutable settings snapshot.
  return normalizeGraceMinutes(payload.streamReactionGraceMinutes ?? DEFAULT_GRACE_MINUTES);
}
function graceDelayMs(payload = {}) {
  return payload.type === 'stream.offline' ? graceForPayload(payload) * MINUTE_MS : 0;
}
function eventAt(row) {
  return Number(row?.payload?.timestamp) || 0;
}
function streamStartAt(row) {
  const parsed = Date.parse(row?.payload?.event?.started_at || '');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : eventAt(row);
}
function deferUntil(at) {
  const err = new Error('Waiting for stream reconnect grace.');
  err.eventDeferredUntil = at;
  return err;
}

function decideLifecycleEffects(job, status = {}) {
  const at = eventAt(job);
  if (!status.streamStateInitialized) return { wait: true };
  if (job.payload.type === 'stream.offline') {
    if (status.streamReconnecting) return { wait: true };
    if (status.streamLive) return { wait: true };
    if (status.lastStreamLifecycleEventType !== 'offline' || Number(status.lastStreamEndedAt || 0) < at) return { wait: true };
    return { suppress: false };
  }
  const id = String(job.payload.event?.id || '');
  if (!status.streamLive || status.streamReconnecting) return { wait: true };
  const ids = Array.isArray(status.streamSegmentIds) ? status.streamSegmentIds : [];
  if (ids.includes(id) && (ids[0] !== id || ids.filter(value => value === id).length > 1 ||
      (ids.length > 1 && id !== String(status.currentStreamId)))) {
    return { suppress: true, reason: 'same logical session after reconnect' };
  }
  if (id && status.physicalStreamId && status.physicalStreamId !== id) return { wait: true };
  return { suppress: false };
}

function createStreamReactionGrace({ namespace, getCollection = collection,
  now = Date.now, assertOperation = context.assertOperation, readSharedSettings = null, writeSharedSettings = null } = {}) {
  const channel = String(namespace || '').replace(/^#+/, '').trim().toLowerCase();
  const key = `stream-reaction-settings:${channel}`;
  async function getSettings() {
    if (readSharedSettings) return { graceMinutes: normalizeGraceMinutes((await readSharedSettings()).reconnectGraceMinutes), maxGraceMinutes: MAX_GRACE_MINUTES };
    const row = await getCollection().findOne({ _id: key }, { projection: { graceMinutes: 1 }, maxTimeMS: 5000 });
    return { graceMinutes: normalizeGraceMinutes(row?.graceMinutes ?? DEFAULT_GRACE_MINUTES), maxGraceMinutes: MAX_GRACE_MINUTES };
  }
  async function saveSettings(input = {}) {
    const graceMinutes = normalizeGraceMinutes(input.graceMinutes === undefined ? null : input.graceMinutes);
    await assertOperation();
    if (writeSharedSettings) {
      await writeSharedSettings({ reconnectGraceMinutes: graceMinutes });
      return { graceMinutes, maxGraceMinutes: MAX_GRACE_MINUTES };
    }
    await getCollection().updateOne({ _id: key }, { $set: {
      kind: 'stream_reaction_settings', namespace: channel, graceMinutes, updatedAt: new Date(now())
    } }, { ...WRITE_OPTIONS, upsert: true });
    return { graceMinutes, maxGraceMinutes: MAX_GRACE_MINUTES };
  }
  // The inbox is already the authoritative durable record of accepted Twitch
  // notifications (including events whose recap job has expired). Consult it,
  // not process-local timers or VIP session IDs. Only project lifecycle fields.
  async function findEvent(filter, direction = -1) {
    return getCollection().findOne({ kind: 'event', namespace: channel, ...filter }, {
      sort: { 'payload.timestamp': direction, createdAt: direction, _id: direction },
      projection: { _id: 1, messageId: 1, createdAt: 1, state: 1, payload: 1, 'steps.reactions': 1, 'steps.plan.value.reactions': 1, 'steps.stream_reaction_grace': 1 },
      maxTimeMS: 5000
    });
  }
  async function plan(job) {
    const { type, event } = job.payload;
    const at = eventAt(job);
    if (!isLifecycleReaction(type) || !at) return { suppress: false, dueAt: 0 };
    if (type === 'stream.offline') {
      return { suppress: false, dueAt: at + graceDelayMs(job.payload), graceMinutes: graceForPayload(job.payload) };
    }
    // Keep pre-upgrade notification dedupe, but let the verified logical
    // session decide whether a different physical stream is a reconnect.
    const id = String(event?.id || '');
    if (id) {
      const prior = await getCollection().findOne({ kind: 'event', namespace: channel,
        'payload.type': 'stream.online', 'payload.event.id': id, _id: { $ne: job._id },
        'steps.reactions.done': true }, { sort: { createdAt: 1 }, projection: { _id: 1, payload: 1, 'steps.reactions': 1 }, maxTimeMS: 5000 });
      if (prior && streamStartAt(prior) === streamStartAt(job)) return { suppress: true, reason: 'duplicate online event', dueAt: 0 };
    }
    return { suppress: false, dueAt: 0 };
  }
  async function claimLifecycleEffect(job, status) {
    const session = job.payload.type === 'stream.offline'
      ? String(status.lastEndedStreamId || '') : String(status.currentStreamId || '');
    if (!session) throw new Error('Logical session identity is not available.');
    const id = 'logical-lifecycle:' + createHash('sha256').update(`${channel}:${job.payload.type}:${session}`).digest('hex');
    let row;
    try {
      row = await getCollection().findOneAndUpdate({ _id: id }, { $setOnInsert: {
        kind: 'logical_lifecycle_effect', namespace: channel, sessionId: session, owner: job.messageId,
        purgeAt: new Date(now() + 30 * 86400000)
      } }, { ...WRITE_OPTIONS, upsert: true, returnDocument: 'after', includeResultMetadata: false });
    } catch (err) {
      if (!isDuplicate(err)) throw err;
      row = await getCollection().findOne({ _id: id });
    }
    if (!row) throw new Error('Lifecycle effect ownership could not be established.');
    return row.owner === job.messageId;
  }
  async function checkOffline(job, decision, verifyStreamStatus) {
    if (decision.suppress) return decision;
    // Even zero grace must use a verified offline result.
    // A newly accepted online event must cancel an offline notification even
    // when the recap/lifecycle worker has not processed the new stream yet.
    const newer = await findEvent({ 'payload.type': 'stream.online', 'payload.timestamp': { $gte: eventAt(job) } });
    if (newer && streamStartAt(newer) >= eventAt(job) - 999) return { suppress: true, reason: 'stream returned before offline delivery' };
    if (decision.dueAt > now()) throw deferUntil(decision.dueAt);
    // Verify at delivery time as a fallback for missed/late online webhooks.
    // An API failure throws and uses the existing inbox retry policy; it is
    // never interpreted as evidence that the stream is offline.
    if (typeof verifyStreamStatus !== 'function') throw new Error('Stream verification is unavailable.');
    const status = await verifyStreamStatus();
    if (status?.live === true) return { suppress: true, reason: 'Twitch confirms stream is live' };
    if (status?.live !== false) throw new Error('Twitch stream status could not be verified.');
    const afterCheck = await findEvent({ 'payload.type': 'stream.online', 'payload.timestamp': { $gte: eventAt(job) } });
    return afterCheck && streamStartAt(afterCheck) >= eventAt(job) - 999 ? { suppress: true, reason: 'stream returned during offline verification' } : decision;
  }
  async function getOfflineHint(from, through) {
    const row = await findEvent({ 'payload.type': 'stream.offline', 'payload.timestamp': { $gte: from, $lte: through } }, 1);
    return row ? { timestamp: eventAt(row), graceMinutes: graceForPayload(row.payload) } : null;
  }
  return { getSettings, saveSettings, plan, checkOffline, getOfflineHint, claimLifecycleEffect };
}
module.exports = { DEFAULT_GRACE_MINUTES, MAX_GRACE_MINUTES, isLifecycleReaction, normalizeGraceMinutes,
  graceForPayload, graceDelayMs, createStreamReactionGrace, deferUntil, decideLifecycleEffects };
