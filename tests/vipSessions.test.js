'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcileVipSession, sessionContainsRedemption, MAX_SESSION_SEGMENTS } = require('../services/vipSessions');

const base = Date.parse('2026-12-10T12:00:00Z');
const row = (id = '101', start = base) => ({ id, user_id: '99', started_at: new Date(start).toISOString() });
const observe = (previous, stream, time, extra = {}) => reconcileVipSession(previous,
  { stream, observedAt: time, graceSeconds: 300, ...extra });
const first = (at = base + 3600000) => observe(null, row(), at).current;

test('a confirmed offline response does not manufacture a session; discovery midway through a stream retains its start', () => {
  assert.deepEqual(observe(null, null, base), { current: null, closed: null });
  const current = first();
  assert.equal(current.status, 'live');
  assert.equal(+current.startedAt, base);
  assert.equal(sessionContainsRedemption(current, base + 60000), true);
  assert.equal(sessionContainsRedemption(current, base - 1), false);
});

test('unknown or invalid stream results cannot be interpreted as offline', () => {
  for (const stream of [undefined, false, [], {}, { id: 'bad space', started_at: new Date(base).toISOString() },
    { id: '101', started_at: 'invalid' }, row('101', base + 2)]) {
    assert.throws(() => observe(null, stream, base), (err) => err.deliveryState === 'NOT_SENT' && err.retryable);
  }
  assert.throws(() => observe(null, row(), base, { graceSeconds: -1 }), /disconnect grace/);
  assert.throws(() => observe(null, row(), base, { graceSeconds: 3601 }), /disconnect grace/);
});

test('a first offline observation starts a frozen grace countdown without modifying its input', () => {
  const original = first();
  const snapshot = structuredClone(original);
  const off = base + 3601000;
  const current = observe(original, null, off).current;
  assert.deepEqual(original, snapshot);
  assert.equal(current.status, 'grace');
  assert.equal(+current.offlineAt, off);
  assert.equal(+current.graceEndsAt, off + 300000);
  assert.equal(+current.segments[0].endedAt, off);
  const again = observe(current, null, off + 200000, { graceSeconds: 3600, offlineHintAt: off + 100000 }).current;
  assert.equal(+again.graceEndsAt, off + 300000);
  assert.equal(again.sessionId, original.sessionId);
});

test('a confirmed offline grace deadline closes exactly once and permits zero-grace expiry', () => {
  const off = base + 3601000;
  const initial = observe(first(), null, off).current;
  const result = observe(initial, null, off + 300000);
  assert.equal(result.current.status, 'ended');
  assert.equal(+result.current.endedAt, off + 300000);
  assert.equal(result.closed.sessionId, initial.sessionId);
  assert.notEqual(result.closed, result.current);
  assert.equal(observe(result.current, null, off + 600000).closed, null);
  assert.equal(observe(first(), null, off, { graceSeconds: 0 }).current.status, 'ended');
});

test('a persisted offline timestamp can recover an already elapsed countdown without another full grace wait', () => {
  const off = base + 3601000;
  const result = observe(first(), null, off + 600000, { offlineHintAt: off });
  assert.equal(result.current.status, 'ended');
  assert.equal(+result.current.offlineAt, off);
  assert.equal(+result.current.endedAt, off + 300000);
});

test('stale or future offline hints do not override later confirmed live evidence', () => {
  const liveAt = base + 3600000;
  for (const hint of [base - 1, liveAt + 60000]) {
    const result = observe(first(), null, liveAt + 1000, { offlineHintAt: hint }).current;
    assert.equal(+result.offlineAt, liveAt + 1000);
  }
  const result = observe(first(), null, liveAt + 1000, { offlineHintAt: base + 1000 }).current;
  assert.equal(+result.offlineAt, liveAt);
  assert.equal(observe(first(), row(), liveAt + 1000, { offlineHintAt: base + 1000 }).current.status, 'live');
});

test('a new stream inside grace retains the logical winner and records its offline gap', () => {
  const off = base + 3601000;
  const original = first();
  const grace = observe(original, null, off).current;
  const resumed = off + 120000;
  const result = observe(grace, row('102', resumed), resumed + 10000);
  assert.equal(result.current.sessionId, original.sessionId);
  assert.equal(result.closed, null);
  assert.equal(result.current.status, 'live');
  assert.equal(result.current.streamId, '102');
  assert.equal(result.current.segments.length, 2);
  assert.equal(sessionContainsRedemption(result.current, off + 1000), false);
  assert.equal(sessionContainsRedemption(result.current, resumed), true);
  assert.equal(sessionContainsRedemption(result.current, off - 1000), true);
});

test('stream start evidence can prove a short reconnect even if QwertBot returns after the grace deadline', () => {
  const off = base + 3601000;
  const grace = observe(first(), null, off).current;
  const result = observe(grace, row('102', off + 60000), off + 900000);
  assert.equal(result.current.sessionId, grace.sessionId);
  assert.equal(result.closed, null);
});

test('a new stream at or after the deadline starts a fresh session and closes the old one', () => {
  const off = base + 3601000;
  const grace = observe(first(), null, off).current;
  for (const resumed of [off + 300000, off + 900000]) {
    const result = observe(grace, row('102', resumed), resumed + 1000);
    assert.notEqual(result.current.sessionId, grace.sessionId);
    assert.equal(result.closed.sessionId, grace.sessionId);
    assert.equal(result.closed.status, 'ended');
    assert.equal(sessionContainsRedemption(result.current, off - 1000), false);
    assert.equal(sessionContainsRedemption(result.current, resumed), true);
  }
});

test('missed offline events merge only a provably short restart; a later different stream closes the prior session', () => {
  const previous = first();
  const shortStart = +previous.lastLiveAt + 20000;
  assert.equal(observe(previous, row('102', shortStart), shortStart + 1000).current.sessionId, previous.sessionId);
  const lateStart = +previous.lastLiveAt + 3600000;
  const later = observe(previous, row('103', lateStart), lateStart + 1000);
  assert.notEqual(later.current.sessionId, previous.sessionId);
  assert.equal(later.closed.sessionId, previous.sessionId);
  assert.equal(sessionContainsRedemption(later.current, +previous.lastLiveAt), false);
});

test('a delayed offline observation after the new start keeps the same session without overlapping segment intervals', () => {
  const initial = observe(null, row(), base).current;
  const grace = observe(initial, null, base + 120000).current;
  const result = observe(grace, row('102', base + 90000), base + 180000);
  assert.equal(result.closed, null);
  assert.equal(result.current.sessionId, initial.sessionId);
  assert.equal(result.current.status, 'live');
  assert.equal(+result.current.segments[0].endedAt, base + 90000);
  assert.equal(+result.current.segments[1].startedAt, base + 90000);
  assert.equal(sessionContainsRedemption(result.current, base + 105000), true);
});

test('a late old-stream live response or a sub-second offline webhook cannot split a rapid reconnect', () => {
  const initial = first();
  const resumed = +initial.lastLiveAt - 250;
  const at = +initial.lastLiveAt + 2500;
  const result = observe(initial, row('102', resumed), at, { offlineHintAt: resumed + 900 });
  assert.equal(result.closed, null);
  assert.equal(result.current.sessionId, initial.sessionId);
  assert.equal(+result.current.segments[0].endedAt, resumed);
});

test('a delayed observation does not merge a long unobserved gap or bypass zero grace', () => {
  const initial = first();
  const resumed = +initial.lastLiveAt + 3600000;
  const grace = observe(initial, null, resumed + 1000).current;
  const later = observe(grace, row('102', resumed), resumed + 2000);
  assert.notEqual(later.current.sessionId, initial.sessionId);
  assert.equal(later.closed.status, 'ended');
  const shortStart = +initial.lastLiveAt + 1000;
  const zero = observe(initial, row('102', shortStart), shortStart + 1000, { graceSeconds: 0, offlineHintAt: shortStart + 500 });
  assert.notEqual(zero.current.sessionId, initial.sessionId);
});

test('a persisted later offline hint preserves a brief reconnect after a long bot outage', () => {
  const previous = first();
  const off = +previous.lastLiveAt + 7200000;
  const result = observe(previous, row('102', off + 60000), off + 600000, { offlineHintAt: off });
  assert.equal(result.current.sessionId, previous.sessionId);
  assert.equal(+result.current.segments[0].endedAt, off);
});

test('the same live Twitch stream retains its session until an offline deadline is actually confirmed', () => {
  const off = base + 3601000;
  const grace = observe(first(), null, off).current;
  const result = observe(grace, row(), off + 600000);
  assert.equal(result.current.sessionId, grace.sessionId);
  assert.equal(result.current.status, 'live');
  assert.equal(sessionContainsRedemption(result.current, off + 1000), false);
});

test('an ended session cannot be revived by a reused Twitch stream ID or claim offline backlog', () => {
  const off = base + 3601000;
  const ended = observe(first(), null, off, { graceSeconds: 0 }).current;
  const time = off + 600000;
  const current = observe(ended, row(), time).current;
  assert.notEqual(current.sessionId, ended.sessionId);
  assert.equal(+current.startedAt, time);
  assert.equal(sessionContainsRedemption(current, off + 1000), false);
  assert.equal(sessionContainsRedemption(current, time), true);
  // Even same-millisecond transitions must not reuse a closed session ID.
  const initial = observe(null, row(), base).current;
  const closed = observe(initial, null, base, { graceSeconds: 0 }).current;
  assert.notEqual(observe(closed, row(), base).current.sessionId, initial.sessionId);
});

test('older observations and older stream identities cannot roll back a new session', () => {
  const start = base + 7200000;
  const current = observe(first(), row('102', start), start + 1000).current;
  assert.deepEqual(observe(current, null, base + 5000), { current, closed: null });
  assert.throws(() => observe(current, row('101', base), start + 5000), /older stream/);
});

test('bounded live interval history fails closed for redemptions outside retained intervals', () => {
  let current = observe(null, row(), base + 1000).current;
  const sessionId = current.sessionId;
  for (let i = 1; i <= MAX_SESSION_SEGMENTS; i++) {
    const next = base + 1000 + i * 1000;
    current = observe(current, row(String(101 + i), next), next).current;
  }
  assert.equal(current.sessionId, sessionId);
  assert.equal(current.segments.length, MAX_SESSION_SEGMENTS);
  assert.equal(sessionContainsRedemption(current, base + 500), false);
  assert.equal(sessionContainsRedemption(current, +current.lastLiveAt), true);
});

test('corrupt saved session state cannot silently create a new available First winner', () => {
  for (const previous of [{}, { ...first(), segments: [] }, { ...first(), status: 'grace', graceEndsAt: null },
    { ...first(), segments: [{ streamId: '101', startedAt: new Date(base + 1), endedAt: new Date(base) }] }]) {
    assert.throws(() => observe(previous, row(), base + 7200000), /saved/);
  }
  assert.equal(sessionContainsRedemption(null, base), false);
  assert.equal(sessionContainsRedemption(first(), 'invalid'), false);
});
