'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const context = require('../services/reliability/context');
const { createDeliveryService } = require('../services/reliability/delivery');
const { createVipResponseSender } = require('../services/vipResponseSender');
const { DEFAULT_VIP_RESPONSES, renderVipResponse } = require('../services/vipResponses');

const clone = (value) => value == null ? value : structuredClone(value);
function memoryCollection() {
  const rows = new Map();
  const matches = (row, filter) => row && Object.entries(filter).every(([key, value]) => {
    if (value && typeof value === 'object') {
      if ('$ne' in value) return row[key] !== value.$ne;
      if ('$in' in value) return value.$in.includes(row[key]);
    }
    return row[key] === value;
  });
  function update(row, patch, inserted) {
    if (inserted) Object.assign(row, clone(patch.$setOnInsert || {}));
    Object.assign(row, clone(patch.$set || {}));
    for (const [key, value] of Object.entries(patch.$inc || {})) row[key] = (row[key] || 0) + value;
    for (const key of Object.keys(patch.$unset || {})) delete row[key];
  }
  return {
    rows,
    async findOne(filter) { return clone([...rows.values()].find((row) => matches(row, filter)) || null); },
    async findOneAndUpdate(filter, patch, options = {}) {
      let row = rows.get(filter._id);
      const inserted = !row && options.upsert === true;
      if (inserted) { row = { _id: filter._id }; rows.set(filter._id, row); }
      if (!inserted && !matches(row, filter)) return null;
      update(row, patch, inserted);
      return clone(row);
    },
    async updateOne(filter, patch) {
      const row = rows.get(filter._id);
      if (!matches(row, filter)) return { matchedCount: 0, modifiedCount: 0 };
      update(row, patch, false);
      return { matchedCount: 1, modifiedCount: 1 };
    }
  };
}

function fixture() {
  const collection = memoryCollection();
  const calls = [];
  let owner = '99';
  let allowance = true;
  let sendFault = null;
  let gateFault = null;
  let ownerReads = 0;
  let changeOwnerAfterFirstRead = false;
  const backoffs = [];
  const ledger = createDeliveryService({ getCollection: () => collection });
  const sender = createVipResponseSender({ channelName: 'test',
    getBroadcasterId: async () => { ownerReads += 1; return changeOwnerAfterFirstRead && ownerReads > 1 ? '100' : owner; },
    deliveryService: ledger,
    rateGate: { async tryReserve(spacing) { assert.equal(spacing, 4000); if (gateFault) throw gateFault; return allowance; },
      async backoff(delay) { backoffs.push(delay); } },
    sendMessage: async (channel, text) => {
      calls.push({ channel, text, scope: clone(context.current()) });
      if (sendFault) throw sendFault;
      return { method: 'chat_api', result: { message_id: 'message-1', is_sent: true } };
    }
  });
  const notice = (overrides = {}) => ({ key: 'vip-response:test:99:redeem-1:success', channelName: 'test',
    broadcasterId: '99', redemptionId: 'redeem-1', outcome: 'success', text: '@viewer, your VIP is ready.', ...overrides });
  return { sender, notice, calls, ledger, collection, backoffs,
    setOwner(value) { owner = value; }, setAllowance(value) { allowance = value; },
    setSendFault(value) { sendFault = value; }, setGateFault(value) { gateFault = value; },
    changeOwnerDuringPreflight() { changeOwnerAfterFirstRead = true; } };
}

test('VIP responses use their durable key without inheriting the EventSub session lifetime', async () => {
  const f = fixture();
  await context.runOperation(() => f.sender.sendResponseNotice(f.notice()), {
    deliveryScope: { key: 'event:test:old-event', next: 0 },
    recoveryScope: { sessionStreamId: 'old-stream', parentEventId: 'old-event' }
  });
  await f.sender.sendResponseNotice(f.notice());
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].scope.deliveryScope, null);
  assert.equal(f.calls[0].scope.recoveryScope, null);
  const row = await f.sender.getResponseNoticeStatus(f.notice().key);
  assert.equal(row.state, 'sent');
  assert.equal(row.deliveryKind, 'vip_response');
  assert.equal(row.payload.message, '@viewer, your VIP is ready.');
  assert.equal(row.sessionStreamId, undefined);
  assert.equal(row.parentEventId, undefined);
});

test('channel, broadcaster, and outcome key cannot redirect a VIP response', async () => {
  const f = fixture();
  for (const invalid of [{ channelName: 'other' }, { broadcasterId: '100' },
    { key: 'vip-response:test:99:other-redemption:success' }, { outcome: 'arbitrary' }]) {
    await assert.rejects(f.sender.sendResponseNotice(f.notice(invalid)), (err) => err.deliveryState === 'NOT_SENT');
  }
  f.setOwner('100');
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), /connected broadcaster changed/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.collection.rows.size, 0);
  await assert.rejects(f.sender.getResponseNoticeStatus('vip-response:other:99:redeem-1:success'), /another channel/);
});

test('a changed broadcaster is rechecked after the delivery claim before chat dispatch', async () => {
  const f = fixture();
  f.changeOwnerDuringPreflight();
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), /connected broadcaster changed/);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.ledger.get(f.notice().key)).state, 'not_sent');
});

test('chat pacing is nonblocking and a known-unsent retry reuses the frozen message', async () => {
  const f = fixture();
  f.setAllowance(false);
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), (err) =>
    err.deliveryState === 'NOT_SENT' && err.retryAfterMs === 4000 && err.retryable === true);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.ledger.get(f.notice().key)).state, 'not_sent');
  f.setAllowance(true);
  await f.sender.sendResponseNotice(f.notice({ text: 'A later edit must not replace this queued response.' }));
  assert.equal(f.calls[0].text, '@viewer, your VIP is ready.');
  assert.equal(f.calls.length, 1);
});

test('an obsolete notice or failed preflight cannot send a stale success message', async () => {
  const f = fixture();
  await assert.rejects(f.sender.sendResponseNotice(f.notice({ beforeSend: async () => false })),
    (err) => err.noticeObsolete === true && err.deliveryState === 'NOT_SENT');
  assert.equal(f.calls.length, 0);
  f.setGateFault(new Error('rate storage unavailable'));
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), (err) => err.deliveryState === 'NOT_SENT');
  assert.equal(f.calls.length, 0);
});

test('unknown chat outcome is quarantined by the delivery ledger and never blindly resent', async () => {
  const f = fixture();
  f.setSendFault(new Error('socket closed after dispatch'));
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), (err) => err.deliveryState === 'UNKNOWN');
  f.setSendFault(null);
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), (err) => err.deliveryState === 'UNKNOWN');
  assert.equal(f.calls.length, 1);
  assert.equal((await f.sender.getResponseNoticeStatus(f.notice().key)).state, 'unknown');
});

test('Twitch rate rejection preserves the original outcome and backs off VIP chat notices', async () => {
  const f = fixture();
  const error = Object.assign(new Error('Twitch rate limited this message'), { status: 429, deliveryState: 'NOT_SENT', retryAfterMs: 60000 });
  f.setSendFault(error);
  await assert.rejects(f.sender.sendResponseNotice(f.notice()), (err) => err === error);
  assert.deepEqual(f.backoffs, [60000]);
  assert.equal((await f.ledger.get(f.notice().key)).state, 'not_sent');
});

test('rendered replies are bounded Unicode chat text and cannot become IRC commands', async () => {
  const f = fixture();
  for (const text of ['', ' '.repeat(5), '/ban viewer', ' .timeout viewer', 'line\nnext', '😀'.repeat(501)]) {
    await assert.rejects(f.sender.sendResponseNotice(f.notice({ text })), (err) => err.deliveryState === 'NOT_SENT');
  }
  assert.equal(f.calls.length, 0);
  await f.sender.sendResponseNotice(f.notice({ text: '😀'.repeat(500) }));
  assert.equal(Array.from(f.calls[0].text).length, 500);
  const punctuation = fixture();
  await punctuation.sender.sendResponseNotice(punctuation.notice({ text: '...your points were refunded.' }));
  assert.equal(punctuation.calls[0].text, '...your points were refunded.');
});

test('a Stream Session VIP rejection uses its own confirmed-refund outcome and durable delivery identity', async () => {
  const f = fixture();
  const text = renderVipResponse(DEFAULT_VIP_RESPONSES, 'alreadySession', { user: 'viewer', vip_type: 'stream_session', points: 1 });
  assert.ok(text);
  const notice = f.notice({ key: 'vip-response:test:99:redeem-1:alreadySession', outcome: 'alreadySession', text });
  await f.sender.sendResponseNotice(notice);
  await f.sender.sendResponseNotice(notice);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].text, text);
  assert.equal((await f.sender.getResponseNoticeStatus(notice.key)).state, 'sent');
});
