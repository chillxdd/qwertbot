'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

function setup({ signatureValid = true, acceptVip = async () => {}, acceptStream = async () => {} } = {}) {
  const calls = [];
  const originalLoad = Module._load;
  const path = require.resolve('../routes/eventSub');
  delete require.cache[path];
  Module._load = function (id, parent, ...rest) {
    if (id === '../services/twitchEventSub') return {
      verifyEventSubRequest: () => signatureValid,
      noteEventReceived: () => calls.push('received')
    };
    if (id === '../services/reliability/inbox') return {
      createInbox: () => ({ accept: async () => calls.push('recap-inbox') })
    };
    return originalLoad.call(this, id, parent, ...rest);
  };
  let registerEventSubRoutes;
  try { ({ registerEventSubRoutes } = require('../routes/eventSub')); }
  finally { Module._load = originalLoad; delete require.cache[path]; }
  let route;
  registerEventSubRoutes({ post: (_, handler) => { route = handler; } }, {
    channelName: 'testchannel',
    // An unavailable recap manager must not prevent durable VIP acceptance.
    getRecapManager: () => { throw new Error('Recap not initialized'); },
    getVipManager: () => ({ acceptRedemption: async (event) => {
      calls.push(`vip:${event.status}`);
      await acceptVip(event);
    }, acceptStreamEvent: async (input) => {
      calls.push(`vip-stream:${input.type}`);
      await acceptStream(input);
    } })
  });
  async function request({ type = 'channel.channel_points_custom_reward_redemption.add',
    messageType = 'notification', status = 'unfulfilled' } = {}) {
    const headers = {
      'Twitch-Eventsub-Message-Type': messageType,
      'Twitch-Eventsub-Message-Id': 'message-1',
      'Twitch-Eventsub-Message-Timestamp': '2026-01-01T00:00:00Z'
    };
    const req = { get: (key) => headers[key], body: {
      subscription: { type }, event: { id: 'redemption-1', status }, challenge: 'challenge'
    } };
    const res = {
      statusCode: 200, body: '',
      status(value) { this.statusCode = value; return this; },
      type() { return this; },
      send(value) { this.body = value; return this; },
      sendStatus(value) { this.statusCode = value; calls.push(`response:${value}`); return this; }
    };
    await route(req, res);
    return res;
  }
  return { calls, request };
}

test('VIP redemptions are persisted before Twitch acknowledgement without depending on recap or stream state', async () => {
  const { calls, request } = setup();
  assert.equal((await request()).statusCode, 204);
  assert.deepEqual(calls, ['vip:unfulfilled', 'recap-inbox', 'received', 'response:204']);
});

test('VIP status updates reach the durable manager so external queue rejections are reconciled', async () => {
  const { calls, request } = setup();
  assert.equal((await request({ type: 'channel.channel_points_custom_reward_redemption.update', status: 'canceled' })).statusCode, 204);
  assert.equal(calls[0], 'vip:canceled');
});

test('Twitch is told to retry if VIP acceptance could not be persisted', async () => {
  const { calls, request } = setup({ acceptVip: async () => { throw new Error('Database unavailable'); } });
  assert.equal((await request()).statusCode, 503);
  assert.deepEqual(calls, ['vip:unfulfilled', 'response:503']);
});

test('unverified EventSub requests cannot create VIP work', async () => {
  const { calls, request } = setup({ signatureValid: false });
  assert.equal((await request()).statusCode, 403);
  assert.deepEqual(calls, []);
});

test('subscription verification and unrelated events do not create VIP work', async () => {
  const { calls, request } = setup();
  const challenge = await request({ messageType: 'webhook_callback_verification' });
  assert.equal(challenge.body, 'challenge');
  assert.deepEqual(calls, []);
  await request({ type: 'channel.cheer' });
  assert.deepEqual(calls, ['recap-inbox', 'received', 'response:204']);
});

test('online and offline VIP session evidence persists before acknowledgement and recap filtering', async () => {
  for (const type of ['stream.online', 'stream.offline']) {
    const accepted = [];
    const { calls, request } = setup({ acceptStream: async (input) => { accepted.push(input); } });
    assert.equal((await request({ type })).statusCode, 204);
    assert.deepEqual(calls, [`vip-stream:${type}`, 'recap-inbox', 'received', 'response:204']);
    assert.equal(accepted[0].type, type);
    assert.equal(accepted[0].messageId, 'message-1');
    assert.equal(accepted[0].timestamp, Date.parse('2026-01-01T00:00:00Z'));
  }
});

test('a session-evidence persistence failure asks Twitch to retry without acknowledging an unrecorded stream end', async () => {
  const { calls, request } = setup({ acceptStream: async () => { throw new Error('Session store unavailable'); } });
  assert.equal((await request({ type: 'stream.offline' })).statusCode, 503);
  assert.deepEqual(calls, ['vip-stream:stream.offline', 'response:503']);
});

test('unverified stream events cannot create session evidence; verified redeliveries reach the durable dedupe', async () => {
  const rejected = setup({ signatureValid: false });
  assert.equal((await rejected.request({ type: 'stream.offline' })).statusCode, 403);
  assert.deepEqual(rejected.calls, []);
  const accepted = [];
  const verified = setup({ acceptStream: async (input) => { accepted.push(input.messageId); } });
  await verified.request({ type: 'stream.online' });
  await verified.request({ type: 'stream.online' });
  assert.deepEqual(accepted, ['message-1', 'message-1']);
});
