'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const context = require('../services/reliability/context');
const { createDeliveryService } = require('../services/reliability/delivery');
const { createBoosterResponseSender } = require('../services/boosterResponseSender');

const clone = (value) => value == null ? value : structuredClone(value);
function memoryCollection() {
  const rows = new Map();
  const matches = (row, query) => row && Object.entries(query).every(([key, value]) => {
    if (value && typeof value === 'object') {
      if ('$ne' in value) return row[key] !== value.$ne;
      if ('$in' in value) return value.$in.includes(row[key]);
    }
    return row[key] === value;
  });
  const patch = (row, update, inserted) => {
    if (inserted) Object.assign(row, clone(update.$setOnInsert || {}));
    Object.assign(row, clone(update.$set || {}));
    for (const [key, value] of Object.entries(update.$inc || {})) row[key] = (row[key] || 0) + value;
    for (const key of Object.keys(update.$unset || {})) delete row[key];
  };
  return { rows,
    async findOne(query) { return clone([...rows.values()].find((row) => matches(row, query)) || null); },
    async findOneAndUpdate(query, update, options = {}) {
      let row = rows.get(query._id); const inserted = !row && options.upsert;
      if (inserted) { row = { _id: query._id }; rows.set(query._id, row); }
      if (!inserted && !matches(row, query)) return null;
      patch(row, update, inserted); return clone(row);
    },
    async updateOne(query, update) {
      const row = rows.get(query._id); if (!matches(row, query)) return { matchedCount: 0 };
      patch(row, update, false); return { matchedCount: 1, modifiedCount: 1 };
    }
  };
}
function fixture() {
  const db = memoryCollection(); const ledger = createDeliveryService({ getCollection: () => db });
  const sent = []; const backoffs = []; let allowance = true; let owner = '99'; let ownerReads = 0; let ownerSwitch = false;
  let sendError = null; let gateError = null;
  const gate = { async tryReserve(spacing) { assert.equal(spacing, 4000); if (gateError) throw gateError; return allowance; },
    async backoff(ms) { backoffs.push(ms); } };
  const options = { channelName: 'test', deliveryService: ledger, rateGate: gate,
    getBroadcasterId: async () => { ownerReads++; return ownerSwitch && ownerReads > 1 ? '100' : owner; },
    sendMessage: async (channel, message) => {
      sent.push({ channel, message, context: clone(context.current()) });
      if (sendError) throw sendError;
      return { method: 'chat_api', result: { message_id: 'booster-message', is_sent: true } };
    } };
  const sender = createBoosterResponseSender(options);
  const notice = (patch = {}) => ({ transitionId: 'operation-1:booster:granted', broadcasterId: '99', outcome: 'granted', channelName: 'test',
    key: 'booster-response:test:99:operation-1:booster:granted', text: '@viewer, thank you for boosting!', beforeSend: async () => true, ...patch });
  return { sender, notice, options, db, ledger, sent, backoffs,
    allowance: (value) => { allowance = value; }, owner: (value) => { owner = value; }, ownerSwitch: () => { ownerSwitch = true; },
    sendError: (value) => { sendError = value; }, gateError: (value) => { gateError = value; } };
}

test('Booster sends use a durable delivery identity without inheriting an EventSub session scope', async () => {
  const f = fixture();
  await context.runOperation(() => f.sender.sendResponseNotice(f.notice()),
    { deliveryScope: { key: 'unrelated-event', next: 0 }, recoveryScope: { sessionStreamId: 'old-stream' } });
  await f.sender.sendResponseNotice(f.notice());
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].context.deliveryScope, null); assert.equal(f.sent[0].context.recoveryScope, null);
  const row = await f.sender.getResponseNoticeStatus(f.notice().key);
  assert.equal(row.state, 'sent'); assert.equal(row.deliveryKind, 'booster_vip_response');
  assert.equal(row.payload.message, f.notice().text); assert.equal(row.sessionStreamId, undefined);
});

test('channel, key, transition, outcome, and connected broadcaster cannot redirect a Booster message', async () => {
  const f = fixture();
  for (const patch of [{ channelName: 'other' }, { broadcasterId: '100' }, { outcome: 'refund' },
    { transitionId: '../bad' }, { key: 'booster-response:test:99:other' }, { transitionId: 'x'.repeat(301) }]) {
    await assert.rejects(f.sender.sendResponseNotice(f.notice(patch)), (error) => error.deliveryState === 'NOT_SENT');
  }
  f.owner('100'); await assert.rejects(f.sender.sendResponseNotice(f.notice()), /broadcaster changed/);
  assert.equal(f.sent.length, 0); assert.equal(f.db.rows.size, 0);
  await assert.rejects(f.sender.getResponseNoticeStatus('booster-response:other:99:any'), /another channel/);
});

test('broadcaster identity is checked again after the durable delivery claim', async () => {
  const f = fixture(); f.ownerSwitch();
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), /broadcaster changed/);
  assert.equal(f.sent.length, 0); assert.equal((await f.ledger.get(f.notice().key)).state, 'not_sent');
});

test('a current beforeSend proof is mandatory and pre-dispatch failures stay known unsent', async () => {
  for (const beforeSend of [undefined, null, async () => false]) {
    const f = fixture();
    await assert.rejects(f.sender.sendResponseNotice(f.notice({ beforeSend })),
      (error) => error.deliveryState === 'NOT_SENT' && error.noticeObsolete === true);
    assert.equal(f.sent.length, 0);
  }
  const f = fixture(); f.gateError(new Error('rate database unavailable'));
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), (error) => error.deliveryState === 'NOT_SENT');
  assert.equal(f.sent.length, 0);
});

test('chat text is Unicode-bounded, single-line, and cannot turn into a Twitch command', async () => {
  const f = fixture();
  for (const text of ['', '   ', '/vip viewer', ' .ban viewer', '\nmessage', 'message\u0000', '😀'.repeat(501)]) {
    await assert.rejects(f.sender.sendResponseNotice(f.notice({ text })), (error) => error.deliveryState === 'NOT_SENT');
  }
  await f.sender.sendResponseNotice(f.notice({ text: '😀'.repeat(500) }));
  assert.equal(Array.from(f.sent[0].message).length, 500);
  const punctuation = fixture(); await punctuation.sender.sendResponseNotice(punctuation.notice({ text: '...thanks for boosting!' }));
  assert.equal(punctuation.sent[0].message, '...thanks for boosting!');
});

test('a known-unsent pacing retry preserves the original frozen response', async () => {
  const f = fixture(); f.allowance(false);
  await assert.rejects(f.sender.sendResponseNotice(f.notice()),
    (error) => error.deliveryState === 'NOT_SENT' && error.retryable === true && error.retryAfterMs === 4000);
  f.allowance(true); await f.sender.sendResponseNotice(f.notice({ text: 'edited later' }));
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].message, '@viewer, thank you for boosting!');
});

test('unknown chat delivery is quarantined and a later worker retry never resends it', async () => {
  const f = fixture(); f.sendError(new Error('connection closed after send'));
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), (error) => error.deliveryState === 'UNKNOWN');
  f.sendError(null);
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), (error) => error.deliveryState === 'UNKNOWN');
  assert.equal(f.sent.length, 1); assert.equal((await f.ledger.get(f.notice().key)).state, 'unknown');
});

test('confirmed Twitch rate rejection backs off the shared chat budget without changing delivery evidence', async () => {
  const f = fixture(); const error = Object.assign(new Error('rate limited'), { status: 429, deliveryState: 'NOT_SENT', retryAfterMs: 60000 });
  f.sendError(error);
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), (value) => value === error);
  assert.deepEqual(f.backoffs, [60000]); assert.equal((await f.ledger.get(f.notice().key)).state, 'not_sent');
});

test('default Booster and reward response senders reserve the same VIP response budget', async (t) => {
  const rateModule = require('../services/reliability/rateGate');
  const boosterPath = require.resolve('../services/boosterResponseSender');
  const vipPath = require.resolve('../services/vipResponseSender');
  const boosterCached = require.cache[boosterPath]; const vipCached = require.cache[vipPath];
  const gates = new Map();
  t.mock.method(rateModule, 'createRateGate', ({ key, limit, windowMs }) => {
    assert.equal(limit, 15); assert.equal(windowMs, 60000);
    if (!gates.has(key)) { let used = false; gates.set(key, { async tryReserve() { if (used) return false; used = true; return true; } }); }
    return gates.get(key);
  });
  delete require.cache[boosterPath]; delete require.cache[vipPath];
  t.after(() => { require.cache[boosterPath] = boosterCached; if (vipCached) require.cache[vipPath] = vipCached; else delete require.cache[vipPath]; });
  const { createBoosterResponseSender: freshBooster } = require('../services/boosterResponseSender');
  const { createVipResponseSender: freshVip } = require('../services/vipResponseSender');
  const f = fixture(); const { rateGate: _gate, ...options } = f.options;
  const booster = freshBooster(options); const vip = freshVip(options);
  await booster.sendResponseNotice(f.notice());
  await assert.rejects(vip.sendResponseNotice({ key: 'vip-response:test:99:redeem-1:success', channelName: 'test', broadcasterId: '99',
    redemptionId: 'redeem-1', outcome: 'success', text: 'Your Temporary VIP is ready.', beforeSend: async () => true }),
  (error) => error.deliveryState === 'NOT_SENT' && error.retryable === true);
  assert.equal(gates.size, 1); assert.equal(f.sent.length, 1);
});
