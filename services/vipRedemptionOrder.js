'use strict';

// Deterministic First ordering and query construction. The manager still owns
// collection deadlines, locking, reservations, and all lifecycle transitions.
const { finiteTime } = require('./vipPolicy');

// Date retains milliseconds; Twitch's RFC3339 redemption timestamps can carry
// a finer fraction. A zero-trimmed fraction compares correctly as a string,
// including exact ties written with different numbers of trailing zeroes.
function redemptionOrderKey(raw, fallback) {
  const validRaw = finiteTime(raw) > 0;
  const iso = new Date(validRaw ? finiteTime(raw) : finiteTime(fallback)).toISOString();
  const fraction = validRaw && typeof raw === 'string' ? raw.match(/\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/i)?.[1] : null;
  return `${iso.slice(0, 19)}.${(fraction || iso.slice(20, 23)).replace(/0+$/, '')}`;
}
function firstCandidateQuery(session, rewardId, extra = {}) {
  // Query the actual live intervals so old/offline receipts cannot fill an
  // arbitrary queue page and hide a current contender. Selection reads one
  // earliest row at a time, independently of maintenance's work batch limit.
  const intervals = session.segments.map((segment) => ({ redeemedAt: {
    $gte: new Date(segment.startedAt), ...(segment.endedAt ? { $lt: new Date(segment.endedAt) } : {}) } }));
  return { rewardId, vipType: 'stream_session', source: { $in: ['redemption', null] },
    status: { $in: ['pending', 'granting', 'review'] },
    $and: [{ sessionId: { $in: [session.sessionId, '', null] } }, { $or: intervals }, ...(extra.$and || [])],
    ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== '$and')) };
}

module.exports = { redemptionOrderKey, firstCandidateQuery };
