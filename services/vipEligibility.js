'use strict';

// Historical eligibility and recovery comparisons; no assignment or storage side effects.
const { finiteTime, vipTypeOf } = require('./vipPolicy');

const MAX_ELIGIBILITY_HISTORY = 256;
function grantPeriod(grant, cutoff = null) {
  const start = finiteTime(grant?.grantedAt);
  if (!start || grant?.origin === 'external') return null;
  const vipType = vipTypeOf(grant);
  const expiry = vipType === 'temporary' ? finiteTime(grant.expiresAt) : 0;
  if (vipType === 'temporary' && !expiry) return null;
  let end = finiteTime(grant.revokedAt) || (vipType === 'temporary' ? expiry : 0);
  if (vipType !== 'booster' && grant.baseEntitlementEnded && finiteTime(grant.baseEntitlementEndedAt)) end = end
    ? Math.min(end, finiteTime(grant.baseEntitlementEndedAt)) : finiteTime(grant.baseEntitlementEndedAt);
  if (vipType === 'stream_session' && finiteTime(grant.sessionEndedAt)) end = end ? Math.min(end, finiteTime(grant.sessionEndedAt)) : finiteTime(grant.sessionEndedAt);
  if (expiry && end) end = Math.min(expiry, end);
  if (cutoff && (!end || end > cutoff)) end = cutoff;
  if (!end && !['active', 'permanent', 'revoking', 'revoke_pending'].includes(grant.status)) return null;
  return { vipType, startedAt: new Date(start), endedAt: end ? new Date(end) : null,
    expiresAt: expiry ? new Date(expiry) : null, sessionId: grant.sessionId || '', operationId: grant.lastOperationId || '' };
}
function boosterHeldPeriod(grant, cutoff = null) {
  const start = finiteTime(grant?.boosterRetainedAt);
  if (!start || vipTypeOf(grant) === 'booster') return null;
  let end = finiteTime(grant.revokedAt) || 0;
  if (cutoff && (!end || end > cutoff)) end = cutoff;
  if (!end && !grant.managed) return null;
  return { vipType: 'booster', startedAt: new Date(start), endedAt: end ? new Date(end) : null,
    expiresAt: null, operationId: grant.lastOperationId || '' };
}
function closedGrantHistory(grant, cutoff) {
  const rows = [...(Array.isArray(grant?.eligibilityHistory) ? grant.eligibilityHistory : [])];
  const current = grantPeriod(grant, cutoff);
  if (current && (!current.endedAt || finiteTime(current.endedAt) > finiteTime(current.startedAt))) rows.push(current);
  const booster = boosterHeldPeriod(grant, cutoff);
  if (booster && (!booster.endedAt || finiteTime(booster.endedAt) > finiteTime(booster.startedAt))) rows.push(booster);
  let floor = finiteTime(grant?.eligibilityHistoryFloor);
  if (rows.length > MAX_ELIGIBILITY_HISTORY) {
    const dropped = rows.splice(0, rows.length - MAX_ELIGIBILITY_HISTORY);
    floor = Math.max(floor, ...dropped.map((row) => finiteTime(row.endedAt) || finiteTime(row.startedAt)));
  }
  return { eligibilityHistory: rows, eligibilityHistoryFloor: floor ? new Date(floor) : null };
}
function eligibilityFromStoredGrant(grant, at) {
  if (!grant || !at) return null;
  const periods = [...(Array.isArray(grant.eligibilityHistory) ? grant.eligibilityHistory : []), grantPeriod(grant), boosterHeldPeriod(grant)].filter(Boolean);
  const period = periods.reverse().find((row) => at >= finiteTime(row.startedAt) && (!row.endedAt || at < finiteTime(row.endedAt)));
  if (!period) return null;
  return { blocked: true, vipType: period.vipType, checkedAt: new Date(at), basis: 'saved_interval',
    expiresAt: period.expiresAt || null, remainingSeconds: period.vipType === 'temporary' ? Math.max(0, Math.ceil((finiteTime(period.expiresAt) - at) / 1000)) : null,
    sessionId: period.sessionId || '', grantOperationId: period.operationId || '' };
}

function membershipEligibility(saved, owner, now) {
  const matching = saved?.broadcasterId === owner ? saved : null;
  const vipType = matching && matching.managed && ['active', 'revoking', 'revoke_pending'].includes(matching.status) &&
    (matching.retainedByBoosters || vipTypeOf(matching) === 'booster') ? 'booster' : matching && ['temporary', 'stream_session'].includes(vipTypeOf(matching)) && matching.managed &&
    ['active', 'revoking', 'revoke_pending'].includes(matching.status) ? vipTypeOf(matching) : 'permanent';
  return { blocked: true, vipType, basis: 'current_membership', checkedAt: new Date(now()),
    expiresAt: vipType === 'temporary' ? matching.expiresAt : null,
    remainingSeconds: vipType === 'temporary' ? Math.max(0, Math.ceil((finiteTime(matching.expiresAt) - now()) / 1000)) : null,
    sessionId: vipType === 'stream_session' ? matching.sessionId : '',
    grantOperationId: matching?.lastOperationId || '' };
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

module.exports = { MAX_ELIGIBILITY_HISTORY, closedGrantHistory, eligibilityFromStoredGrant, membershipEligibility, uncertainAdd, grantSnapshot, baselineMatches };
