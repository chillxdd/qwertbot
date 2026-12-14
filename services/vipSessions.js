'use strict';

// This reducer consumes a confirmed Get Streams result. It never interprets an
// unavailable API, an OAuth failure, or an EventSub hint as proof of offline.
const SESSION_DEFAULT_GRACE_SECONDS = 300;
const MAX_SESSION_SEGMENTS = 256;

function timestamp(value) {
  if (value == null || value === '' || typeof value === 'boolean') return NaN;
  const result = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(result) && result >= 0 ? result : NaN;
}
function invalid(message) {
  return Object.assign(new Error(message), { code: 'VIP_SESSION_UNCONFIRMED', status: 503,
    retryable: true, deliveryState: 'NOT_SENT' });
}
function normalizedStream(stream, observedAt) {
  if (stream === null) return null;
  if (!stream || typeof stream !== 'object' || Array.isArray(stream) ||
      typeof stream.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(stream.id)) {
    throw invalid('A confirmed Twitch stream result is required to manage Stream Session VIP.');
  }
  const startedAt = timestamp(stream.started_at);
  if (!Number.isFinite(startedAt) || startedAt > observedAt) {
    throw invalid('Twitch did not provide a usable start time for the current stream.');
  }
  return { streamId: stream.id, startedAt };
}
function normalizedPrevious(previous) {
  if (previous == null) return null;
  if (typeof previous !== 'object' || !previous.sessionId || !['live', 'grace', 'ended'].includes(previous.status) ||
      !Number.isFinite(timestamp(previous.startedAt)) || !Number.isFinite(timestamp(previous.lastCheckedAt))) {
    throw invalid('The saved Stream Session VIP state needs recovery before a new grant can be assigned.');
  }
  const copy = structuredClone(previous);
  if (!Array.isArray(copy.segments) || !copy.segments.length || copy.segments.some((segment) =>
    !segment.streamId || !Number.isFinite(timestamp(segment.startedAt)) ||
    (segment.endedAt != null && (!Number.isFinite(timestamp(segment.endedAt)) || timestamp(segment.endedAt) < timestamp(segment.startedAt))))) {
    throw invalid('The saved stream session is missing its live intervals.');
  }
  if (copy.status === 'grace' && (!Number.isFinite(timestamp(copy.offlineAt)) || !Number.isFinite(timestamp(copy.graceEndsAt)))) {
    throw invalid('The saved stream disconnect deadline is invalid.');
  }
  return copy;
}
function finishSegment(session, at) {
  const segment = session.segments[session.segments.length - 1];
  // A later authoritative new-stream start may precede our earlier offline
  // observation. Clip the old interval at that boundary so no redemption can
  // belong to two different logical sessions.
  if (segment.endedAt == null || timestamp(segment.endedAt) > at) {
    segment.endedAt = new Date(Math.max(timestamp(segment.startedAt), at));
  }
}
function closeSession(session, at, observedAt) {
  const closed = structuredClone(session);
  finishSegment(closed, at);
  closed.status = 'ended';
  closed.endedAt = new Date(at);
  closed.lastCheckedAt = new Date(observedAt);
  return closed;
}
function newSession(stream, observedAt, startedAt = stream.startedAt, generation = 1) {
  return {
    sessionId: `${stream.streamId}:${observedAt}:${generation}`, generation, status: 'live', streamId: stream.streamId,
    startedAt: new Date(startedAt), segments: [{ streamId: stream.streamId, startedAt: new Date(startedAt), endedAt: null }],
    lastLiveAt: new Date(observedAt), lastCheckedAt: new Date(observedAt),
    offlineAt: null, graceEndsAt: null, endedAt: null
  };
}

function reconcileVipSession(previous, { stream, observedAt, graceSeconds = SESSION_DEFAULT_GRACE_SECONDS,
  offlineHintAt = null } = {}) {
  const at = timestamp(observedAt);
  if (!Number.isFinite(at) || !Number.isSafeInteger(graceSeconds) || graceSeconds < 0 || graceSeconds > 3600) {
    throw invalid('A valid observation time and disconnect grace are required.');
  }
  const live = normalizedStream(stream, at);
  const current = normalizedPrevious(previous);
  if (current && at < timestamp(current.lastCheckedAt)) return { current, closed: null };
  if (!current) return { current: live ? newSession(live, at) : null, closed: null };
  if (current.status === 'ended') {
    if (!live) return { current: { ...current, lastCheckedAt: new Date(at) }, closed: null };
    // A stream identity can occasionally survive a reconnect. Once an offline
    // grace period was actually confirmed to have elapsed, it cannot revive the
    // old session or transfer its old queued redemptions to the new one.
    const end = timestamp(current.endedAt);
    const start = Number.isFinite(end) && live.startedAt > end ? live.startedAt : at;
    return { current: newSession(live, at, start, Number(current.generation || 1) + 1), closed: null };
  }

  const lastSegment = current.segments[current.segments.length - 1];
  const lastStart = timestamp(lastSegment.startedAt);
  const lastLiveAt = timestamp(current.lastLiveAt);
  const hint = timestamp(offlineHintAt);
  const usableHint = Number.isFinite(hint) && hint >= lastStart && hint <= at
    ? Math.max(hint, Number.isFinite(lastLiveAt) ? lastLiveAt : hint) : null;

  if (!live) {
    if (current.status === 'live') {
      const offlineAt = usableHint ?? at;
      finishSegment(current, offlineAt);
      current.status = 'grace';
      current.offlineAt = new Date(offlineAt);
      current.graceEndsAt = new Date(offlineAt + graceSeconds * 1000);
    }
    // Existing grace is frozen: repeated events, retries, and later settings
    // edits never renew a removal countdown.
    current.lastCheckedAt = new Date(at);
    if (at >= timestamp(current.graceEndsAt)) {
      const closed = closeSession(current, timestamp(current.graceEndsAt), at);
      return { current: closed, closed: structuredClone(closed) };
    }
    return { current, closed: null };
  }

  const sameStream = live.streamId === current.streamId;
  if (!sameStream && live.startedAt < lastStart) {
    throw invalid('Twitch returned an older stream than the saved session. Its current state will be checked again.');
  }
  if (current.status === 'live' && sameStream) {
    current.lastLiveAt = new Date(at);
    current.lastCheckedAt = new Date(at);
    return { current, closed: null };
  }

  // With an offline event, use its persisted timestamp. If a disconnect was
  // missed entirely, only a new stream that starts within grace of the last
  // confirmed live observation can safely be considered a brief reconnect.
  const offlineAt = current.status === 'grace' ? timestamp(current.offlineAt)
    : usableHint ?? (Number.isFinite(lastLiveAt) ? lastLiveAt : at);
  const graceEndsAt = current.status === 'grace' ? timestamp(current.graceEndsAt)
    : offlineAt + graceSeconds * 1000;
  // Get Streams.started_at is the physical start (often second precision),
  // while an offline webhook/poll is an observation and can arrive late. An
  // earlier physical start is not evidence of a long disconnect. In that
  // overlap case require a recent previous live observation, rather than
  // merging arbitrarily old sessions when the bot missed a long outage.
  // Keep the persisted grace deadline and the exact-boundary/zero-grace rules.
  const graceMs = graceEndsAt - offlineAt;
  const overlapsRecentLive = live.startedAt < offlineAt && Number.isFinite(lastLiveAt) &&
    live.startedAt - lastLiveAt < graceMs;
  const continuous = sameStream || (graceMs > 0 && live.startedAt < graceEndsAt &&
    (live.startedAt >= offlineAt || overlapsRecentLive));
  if (continuous) {
    const resumedAt = sameStream ? at : live.startedAt;
    // Clip the prior interval at the new start when evidence arrives out of
    // order. A redemption can never fall into overlapping live segments.
    finishSegment(current, Math.min(offlineAt, resumedAt));
    current.segments.push({ streamId: live.streamId, startedAt: new Date(resumedAt), endedAt: null });
    if (current.segments.length > MAX_SESSION_SEGMENTS) current.segments.splice(0, current.segments.length - MAX_SESSION_SEGMENTS);
    current.status = 'live'; current.streamId = live.streamId;
    current.lastLiveAt = new Date(at); current.lastCheckedAt = new Date(at);
    current.offlineAt = null; current.graceEndsAt = null; current.endedAt = null;
    return { current, closed: null };
  }
  const closed = closeSession(current, Math.min(graceEndsAt, live.startedAt), at);
  // In a missed-offline case close the old live interval before starting a new
  // logical session. Its former winner remains tied to the old session ID.
  if (previous.status === 'live') {
    const final = closed.segments[closed.segments.length - 1];
    final.endedAt = new Date(Math.max(timestamp(final.startedAt), Math.min(offlineAt, timestamp(closed.endedAt))));
    closed.offlineAt = new Date(offlineAt); closed.graceEndsAt = new Date(graceEndsAt);
  }
  return { current: newSession(live, at, live.startedAt, Number(current.generation || 1) + 1), closed };
}

function sessionContainsRedemption(session, redeemedAt) {
  const at = timestamp(redeemedAt);
  if (!session?.sessionId || !Number.isFinite(at) || !Array.isArray(session.segments)) return false;
  return session.segments.some((segment) => {
    const start = timestamp(segment.startedAt);
    const end = segment.endedAt == null ? Infinity : timestamp(segment.endedAt);
    return Number.isFinite(start) && (end === Infinity || Number.isFinite(end)) && at >= start && at < end;
  });
}

module.exports = { reconcileVipSession, sessionContainsRedemption, SESSION_DEFAULT_GRACE_SECONDS, MAX_SESSION_SEGMENTS };
