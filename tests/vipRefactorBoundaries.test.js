'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const manager = require('../services/temporaryVips');
const policy = require('../services/vipPolicy');
const eligibility = require('../services/vipEligibility');
const { redemptionOrderKey, firstCandidateQuery } = require('../services/vipRedemptionOrder');
const { operationView, rewardView } = require('../services/vipViews');
const { createVipInfoReader } = require('../services/vipInfoReader');
const { cleanText, isVipResponseCommand, finalizeMessage, isPlainNoticeText, readableSeconds, utcDateText } = require('../services/vipResponseText');

const at = Date.parse('2026-12-11T12:00:00Z');
const date = (offset = 0) => new Date(at + offset);

test('the original VIP manager module retains its public policy exports', () => {
  for (const key of ['normalizeDuration', 'normalizeEntitlement', 'normalizeReward', 'normalizeSettings', 'rewardBody', 'durationAtRedemption',
    'DURATION_UNITS', 'MAX_DURATION_SECONDS', 'VERIFICATION_MAX_AGE_MS', 'NOTICE_LIFETIME_MS', 'FIRST_COLLECTION_MS']) {
    assert.equal(manager[key], policy[key]);
  }
  assert.equal(manager.MAX_ELIGIBILITY_HISTORY, eligibility.MAX_ELIGIBILITY_HISTORY);
  assert.equal(typeof manager.createTemporaryVipManager, 'function');
});

test('reward config still uses refundable queues and a local successful-grant quota for First', () => {
  const config = policy.normalizeReward({ title: 'First!', cost: 1, vipType: 'stream_session' });
  assert.equal(config.maxPerStream, 1);
  assert.equal(config.responseMode, 'inherit');
  const body = policy.rewardBody(config);
  assert.equal(body.should_redemptions_skip_request_queue, false);
  assert.equal(body.is_max_per_stream_enabled, false);
  assert.equal(Object.hasOwn(body, 'max_per_stream'), false);
});

test('reward duration history remains immutable and resolves the original benefit for late receipts', () => {
  const old = policy.normalizeReward({ title: 'VIP', cost: 3000, vipType: 'temporary', durationAmount: 1, durationUnit: 'days' });
  const next = policy.normalizeReward({ vipType: 'permanent' }, old);
  const oldSnapshot = structuredClone(old);
  const reward = { ...next, durationHistory: policy.durationHistory(old, next, at) };
  assert.equal(policy.durationAtRedemption(reward, date(-1)).durationSeconds, 86400);
  assert.equal(policy.durationAtRedemption(reward, date()).vipType, 'permanent');
  assert.deepEqual(old, oldSnapshot);
});

test('historical VIP eligibility includes its start but excludes the exact expiry boundary', () => {
  const grant = { managed: true, status: 'active', vipType: 'temporary', grantedAt: date(), expiresAt: date(60000) };
  const original = structuredClone(grant);
  assert.equal(eligibility.eligibilityFromStoredGrant(grant, at - 1), null);
  assert.equal(eligibility.eligibilityFromStoredGrant(grant, at).remainingSeconds, 60);
  assert.equal(eligibility.eligibilityFromStoredGrant(grant, at + 59999).remainingSeconds, 1);
  assert.equal(eligibility.eligibilityFromStoredGrant(grant, at + 60000), null);
  assert.deepEqual(grant, original);
});

test('closing grant history retains the bounded history floor without mutating old intervals', () => {
  const rows = Array.from({ length: eligibility.MAX_ELIGIBILITY_HISTORY }, (_, i) => ({
    vipType: 'temporary', startedAt: date(i * 2000), endedAt: date(i * 2000 + 1000)
  }));
  const grant = { eligibilityHistory: rows, managed: true, status: 'active', vipType: 'permanent', grantedAt: date(600000) };
  const closed = eligibility.closedGrantHistory(grant, at + 610000);
  assert.equal(closed.eligibilityHistory.length, eligibility.MAX_ELIGIBILITY_HISTORY);
  assert.deepEqual(closed.eligibilityHistoryFloor, date(1000));
  assert.deepEqual(closed.eligibilityHistory.at(-1).endedAt, date(610000));
  assert.equal(rows.length, eligibility.MAX_ELIGIBILITY_HISTORY);
  assert.deepEqual(rows[0].startedAt, date());
});

test('recovery baseline rejects newer grants and preserves saved grant identity', () => {
  const grant = { broadcasterId: '123', revision: 4, lastOperationId: 'old', status: 'permanent', managed: true };
  const op = { id: 'new', broadcasterId: '123', baseRevision: 4, baseGrantLastOperationId: 'old' };
  assert.equal(eligibility.baselineMatches(op, grant), true);
  assert.equal(eligibility.baselineMatches(op, { ...grant, revision: 5 }), false);
  assert.equal(eligibility.baselineMatches(op, { ...grant, broadcasterId: '999' }), false);
  assert.equal(eligibility.grantSnapshot(grant).grantVipType, 'permanent');
});

test('First order keys retain sub-millisecond ordering, ties and legacy date fallback', () => {
  const key = (fraction) => redemptionOrderKey(`2026-12-11T12:00:00.${fraction}Z`, date());
  assert.ok(key('123001') < key('123002'));
  assert.ok(key('123') < key('123001'));
  assert.equal(key('1230'), key('123000000'));
  assert.equal(redemptionOrderKey(undefined, date(123)), key('123'));
});

test('First candidate query excludes disconnect gaps and preserves additional filters', () => {
  const session = { sessionId: 'session', segments: [{ startedAt: date(), endedAt: date(1000) }, { startedAt: date(2000) }] };
  const extra = { $and: [{ availableAt: { $lte: date(3000) } }], id: { $ne: 'exclude' } };
  const query = firstCandidateQuery(session, 'first', extra);
  assert.deepEqual(query.$and[0], { sessionId: { $in: ['session', '', null] } });
  assert.deepEqual(query.$and[1], { $or: [{ redeemedAt: { $gte: date(), $lt: date(1000) } }, { redeemedAt: { $gte: date(2000) } }] });
  assert.deepEqual(query.$and[2], extra.$and[0]);
  assert.deepEqual(query.id, extra.id);
});

test('recovery projection uses the injected clock and never updates the underlying record', () => {
  const op = { id: 'r', status: 'review', mode: 'add', phase: 'dispatched', recovery: {
    verificationId: 'verified', checkedAt: date(), vipStatus: 'present', redemptionStatus: 'UNFULFILLED', confirmationEligible: true
  } };
  const original = structuredClone(op);
  assert.equal(operationView(op, [], () => at + 300000).canConfirm, true);
  const stale = operationView(op, [], () => at + 300001);
  assert.equal(stale.canConfirm, false);
  assert.equal(stale.recovery.stale, true);
  assert.deepEqual(op, original);
});

test('reward projection retains shared/override mode and First quota independently of Twitch max settings', () => {
  const saved = { ...policy.normalizeReward({ title: 'First', cost: 1, vipType: 'stream_session' }), rewardId: 'r' };
  const view = rewardView(saved, { id: 'r', max_per_stream_setting: { is_enabled: false }, is_paused: true });
  assert.equal(view.maxPerStream, 1);
  assert.equal(view.paused, true);
  assert.equal(view.manualPaused, false);
  assert.equal(view.responseMode, 'inherit');
  assert.equal(view.effectiveResponses.enabled, true);
});

test('read-only VIP reader distinguishes verified absence from a failed or mismatched Twitch lookup', async () => {
  let recordReads = 0;
  let response = null;
  const read = createVipInfoReader({ now: () => at, broadcasterId: async () => '123',
    getVip: async () => { if (response instanceof Error) throw response; return response; },
    readRecord: async () => { recordReads++; }, listRecords: async () => { recordReads++; return []; },
    boosterSources: async () => { recordReads++; return []; }, savedSession: async () => { recordReads++; }, scanMs: 60000 });
  assert.equal((await read('42')).type, 'none');
  response = new Error('network unavailable');
  assert.equal((await read('42')).type, 'unknown');
  response = { user_id: '43' };
  assert.equal((await read('42')).type, 'unknown');
  assert.equal(recordReads, 0);
});

test('shared response primitives retain Unicode safety and reject slash/dot command injection', () => {
  assert.equal(cleanText('hello\u0000\n\u202E \uD800\u{1F600}'), 'hello \uFFFD\u{1F600}');
  assert.equal(isVipResponseCommand('/vip x'), true);
  assert.equal(isVipResponseCommand('.ban x'), true);
  assert.equal(isVipResponseCommand('...hi'), false);
  assert.equal(finalizeMessage('/vip x', 500), '');
  assert.equal(finalizeMessage('😀'.repeat(501), 500), '😀'.repeat(499) + '…');
  assert.equal(finalizeMessage('😀'.repeat(451), 450), '😀'.repeat(449) + '…');
  assert.equal(isPlainNoticeText('line\nline'), false);
  assert.equal(isPlainNoticeText('  /vip x'), false);
  assert.equal(isPlainNoticeText('😀'.repeat(500)), true);
  assert.equal(isPlainNoticeText('😀'.repeat(501)), false);
});

test('shared duration formatter preserves the different rounding policies and safe UTC fallback', () => {
  assert.equal(readableSeconds(0.1), '0 seconds');
  assert.equal(readableSeconds(0.1, { round: Math.ceil }), '1 second');
  assert.equal(readableSeconds(90061), '1 day 1 hour');
  assert.equal(readableSeconds(-1, { fallback: 'time unavailable' }), 'time unavailable');
  assert.equal(utcDateText(date()), '2026-12-11 12:00:00 UTC');
  assert.equal(utcDateText('invalid', 'not available'), 'not available');
});
