'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerVipRoutes } = require('../routes/vips');
const { createModSessionManager } = require('../middleware/modSession');

const VERIFICATION_ID = 'd8387c06-451a-4084-b95c-8ec11ce37a81';

function fixture({ connected = true, manager = {} } = {}) {
  const routes = [];
  const sessions = createModSessionManager({ password: 'test-password' });
  let sessionCookie = '';
  sessions.createSession({ setHeader: (_name, value) => { sessionCookie = value.split(';')[0]; } });
  const requireModSession = sessions.requireSession;
  const app = Object.fromEntries(['get', 'post', 'patch'].map((method) => [method, (path, ...handlers) => routes.push({ method, path, handlers })]));
  registerVipRoutes(app, { requireModSession, getDatabaseConnected: () => connected, getVipManager: () => manager });
  const invoke = async (path, request = {}) => {
    const route = routes.find((entry) => entry.path === path && (!request.method || entry.method === request.method.toLowerCase()));
    const res = { statusCode: 200, headers: {}, status(value) { this.statusCode = value; return this; },
      setHeader(key, value) { this.headers[key] = value; }, json(value) { this.body = value; return this; } };
    const req = { params: {}, body: {}, headers: { cookie: sessionCookie }, ...request };
    let index = -1;
    const next = () => {
      index += 1;
      return route.handlers[index]?.(req, res, next);
    };
    await next();
    return res;
  };
  return { routes, requireModSession, invoke };
}

test('every VIP control and state endpoint requires the existing moderator session', () => {
  const { routes, requireModSession } = fixture();
  assert.equal(routes.length, 13);
  for (const route of routes) assert.equal(route.handlers[0], requireModSession, route.path);
  assert.equal(routes.filter((route) => route.method === 'get').length, 2);
});

test('VIP controls do not run without persistent storage', async () => {
  let called = false;
  const { invoke } = fixture({ connected: false, manager: { grant: async () => { called = true; } } });
  const res = await invoke('/vips/grants', { body: { username: 'viewer', durationAmount: 7, durationUnit: 'days' } });
  assert.equal(res.statusCode, 503); assert.equal(called, false);
});

test('manual grant uses the submitted username and duration, never a client-supplied Twitch ID or expiry', async () => {
  let args;
  const { invoke } = fixture({ manager: { grant: async (input) => { args = input; return { userId: '456' }; } } });
  const res = await invoke('/vips/grants', { body: { username: '@Viewer', durationAmount: 7,
    durationUnit: 'days', userId: 'other-account', expiresAt: '2099-01-01', protected: false } });
  assert.deepEqual(args, { username: '@Viewer', durationAmount: 7, durationUnit: 'days' });
  assert.equal(res.body.success, true); assert.equal(res.body.grant.userId, '456');
});

test('VIP state is not cached and failure responses expose recovery metadata without internal records', async () => {
  const { invoke } = fixture({ manager: { getState: async () => ({ rewards: [] }),
    retryRedemption: async () => { throw Object.assign(new Error('Twitch is busy.'), { status: 429,
      code: 'TWITCH_RATE_LIMITED', retryable: true, retryAfterMs: 10000, accessToken: 'secret' }); } } });
  const state = await invoke('/vips/state');
  assert.equal(state.headers['Cache-Control'], 'no-store');
  const res = await invoke('/vips/redemptions/:redemptionId/retry', { params: { redemptionId: 'redemption-1' } });
  assert.equal(res.statusCode, 429); assert.equal(res.body.retryAfterMs, 10000);
  assert.equal(res.body.retryable, true); assert.doesNotMatch(JSON.stringify(res.body), /secret/);
});

test('permanent VIP grants ignore durations and client-supplied ownership or identity', async () => {
  let args;
  const { invoke } = fixture({ manager: { grant: async (input) => { args = input; return { operation: { vipType: input.vipType } }; } } });
  const res = await invoke('/vips/grants', { body: { username: '@Viewer', vipType: 'permanent',
    durationAmount: 999999999, durationUnit: 'weeks', userId: 'another-viewer', expiresAt: '2099-01-01',
    managed: true, protected: false, actor: 'broadcaster' } });
  assert.equal(res.body.success, true);
  assert.deepEqual(args, { username: '@Viewer', vipType: 'permanent' });
});

test('Stream Session VIP grants delegate session selection to the server and ignore client duration or quota claims', async () => {
  let args;
  const { invoke } = fixture({ manager: { grant: async (input) => { args = input; return {}; } } });
  const res = await invoke('/vips/grants', { body: { username: 'viewer', vipType: 'stream_session', durationAmount: 7,
    durationUnit: 'days', streamId: 'forged-stream', sessionId: 'other-session', sessionEnded: false, quotaAvailable: true,
    expiresAt: '2099-01-01', actor: 'owner' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(args, { username: 'viewer', vipType: 'stream_session' });
});

test('shared VIP settings can be read and edited independently with only allowed fields', async () => {
  const calls = [];
  const { invoke } = fixture({ manager: {
    getSettings: async () => { calls.push(['get']); return { reconnectGraceMinutes: 5, responses: { enabled: true } }; },
    updateSettings: async (input) => { calls.push(['update', input]); return { reconnectGraceMinutes: 0, responses: input.responses }; }
  } });
  const get = await invoke('/vips/settings');
  assert.equal(get.headers['Cache-Control'], 'no-store');
  assert.equal(get.body.settings.reconnectGraceMinutes, 5);
  const update = await invoke('/vips/settings', { method: 'patch', body: { reconnectGraceMinutes: 0,
    responses: { enabled: false, alreadySession: '  Hello\r\n{user}  ' },
    sessionId: 'forged', streamId: 'wrong', responseSnapshot: {}, actor: 'owner', quota: { consumed: false } } });
  assert.equal(update.statusCode, 200); assert.equal(update.body.settings.reconnectGraceMinutes, 0);
  assert.deepEqual(calls, [['get'], ['update', { reconnectGraceMinutes: 0, responses: { enabled: false, alreadySession: 'Hello {user}' } }]]);
});

test('shared settings validate grace bounds and response patches before reaching the manager', async () => {
  let calls = 0;
  const { invoke } = fixture({ manager: { updateSettings: async () => { calls += 1; return {}; } } });
  for (const reconnectGraceMinutes of [-1, 61, 1.5, '5', true, null, {}, [], Infinity]) {
    assert.equal((await invoke('/vips/settings', { method: 'patch', body: { reconnectGraceMinutes } })).statusCode, 400);
  }
  for (const responses of [null, [], { enabled: 'false' }, { alreadySession: [] }, { alreadySession: '{stream_key}' }, { responseMode: 'override' }]) {
    assert.equal((await invoke('/vips/settings', { method: 'patch', body: { responses } })).statusCode, 400);
  }
  assert.equal(calls, 0);
  assert.equal((await invoke('/vips/settings', { method: 'patch', body: { reconnectGraceMinutes: 60 } })).statusCode, 200);
  assert.equal(calls, 1);
});

test('shared settings require authentication and persistence for both reads and edits', async () => {
  let calls = 0;
  const manager = { getSettings: async () => { calls += 1; }, updateSettings: async () => { calls += 1; } };
  const { invoke } = fixture({ manager });
  for (const method of ['get', 'patch']) {
    const res = await invoke('/vips/settings', { method, headers: { cookie: 'sqwert_mod_session=forged' }, body: { reconnectGraceMinutes: 5 } });
    assert.equal(res.statusCode, 401);
    assert.equal((await fixture({ connected: false, manager }).invoke('/vips/settings', { method, body: {} })).statusCode, 503);
  }
  assert.equal(calls, 0);
});

test('reward response inheritance modes and session VIP type are explicit and cannot carry session state', async () => {
  const calls = [];
  const { invoke } = fixture({ manager: { createReward: async (input) => { calls.push(input); return {}; },
    updateReward: async (_id, input) => { calls.push(input); return {}; } } });
  await invoke('/vips/rewards', { body: { title: 'First!', cost: 1, vipType: 'stream_session', responseMode: 'inherit',
    sessionId: 'forged', quota: 0, effectiveResponses: { enabled: false } } });
  await invoke('/vips/rewards/:rewardId', { params: { rewardId: 'reward-1' }, body: { responseMode: 'override',
    responses: { alreadySession: '' }, sessionWinner: 'viewer' } });
  assert.deepEqual(calls, [{ title: 'First!', cost: 1, vipType: 'stream_session', responseMode: 'inherit' },
    { responseMode: 'override', responses: { alreadySession: '' } }]);
  for (const responseMode of ['custom', 'INHERIT', '', true, null, {}, []]) {
    const res = await invoke('/vips/rewards/:rewardId', { params: { rewardId: 'reward-1' }, body: { responseMode } });
    assert.equal(res.statusCode, 400);
  }
  assert.equal(calls.length, 2);
});

test('reward create and update allow only reward settings including the VIP type', async () => {
  const calls = [];
  const { invoke } = fixture({ manager: {
    createReward: async (input) => { calls.push(['create', input]); return {}; },
    updateReward: async (id, input) => { calls.push(['update', id, input]); return {}; }
  } });
  await invoke('/vips/rewards', { body: { title: 'Permanent VIP', cost: 100000, vipType: 'permanent',
    enabled: true, maxRedemptionsEnabled: true, maxRedemptions: 10, lifetimeSuccessful: 99, should_redemptions_skip_request_queue: true, broadcasterId: '999',
    configuredAt: '1990-01-01', durationSeconds: 1, rewardId: 'client-chosen-id', actor: 'owner' } });
  await invoke('/vips/rewards/:rewardId', { params: { rewardId: 'reward-1' }, body: {
    vipType: 'temporary', durationAmount: 7, durationUnit: 'days', paused: true, durationHistory: [{ corrupted: true }]
  } });
  assert.deepEqual(calls, [
    ['create', { title: 'Permanent VIP', cost: 100000, enabled: true, maxRedemptionsEnabled: true, maxRedemptions: 10, vipType: 'permanent' }],
    ['update', 'reward-1', { durationAmount: 7, durationUnit: 'days', paused: true, vipType: 'temporary' }]
  ]);
});

test('reward routes accept normalized response settings and preserve partial patches without client state', async () => {
  const calls = [];
  const { invoke } = fixture({ manager: {
    createReward: async (input) => { calls.push(['create', input]); return {}; },
    updateReward: async (id, input) => { calls.push(['update', id, input]); return {}; }
  } });
  const create = await invoke('/vips/rewards', { body: { title: 'VIP', cost: 5000,
    responses: { enabled: true, success: ' Hello\r\n{user}! ', failed: '' },
    responseSnapshot: { enabled: false }, notices: [{ sent: true }], actor: 'owner' } });
  const update = await invoke('/vips/rewards/:rewardId', { params: { rewardId: 'reward-1' },
    body: { responses: { enabled: false, review: '' }, responseSnapshot: { enabled: true } } });
  assert.equal(create.statusCode, 200); assert.equal(update.statusCode, 200);
  assert.deepEqual(calls, [
    ['create', { title: 'VIP', cost: 5000, responses: { enabled: true, success: 'Hello {user}!', failed: '' } }],
    ['update', 'reward-1', { responses: { enabled: false, review: '' } }]
  ]);
});

test('reward response settings reject nested arrays, unknown state fields and unsupported templates before mutations', async () => {
  let calls = 0;
  const { invoke } = fixture({ manager: { createReward: async () => { calls += 1; }, updateReward: async () => { calls += 1; } } });
  for (const responses of [null, [], 'text', false, { enabled: 'false' }, { success: ['hello'] },
    { success: { text: 'hello' } }, { sendNow: true }, { alreadyTemporary: null },
    { deliveryState: 'confirmed' }, { success: '{access_token}' }, { success: '/vip {user}' },
    { success: '😀'.repeat(501) }, JSON.parse('{"__proto__":{"enabled":true}}')]) {
    for (const path of ['/vips/rewards', '/vips/rewards/:rewardId']) {
      const res = await invoke(path, { params: { rewardId: 'reward-1' }, body: { responses } });
      assert.equal(res.statusCode, 400); assert.equal(res.body.code, 'VIP_VALIDATION_ERROR');
    }
  }
  assert.equal(calls, 0);
});

test('response configuration still requires a moderator session and database and exposes no send endpoint', async () => {
  let calls = 0;
  const manager = { updateReward: async () => { calls += 1; } };
  const { routes, invoke } = fixture({ manager });
  const request = { params: { rewardId: 'reward-1' }, body: { responses: { enabled: true, success: 'Hello {user}!' } } };
  assert.equal((await invoke('/vips/rewards/:rewardId', { ...request, headers: { cookie: 'sqwert_mod_session=forged' } })).statusCode, 401);
  assert.equal((await fixture({ connected: false, manager }).invoke('/vips/rewards/:rewardId', request)).statusCode, 503);
  assert.equal(calls, 0);
  assert.equal(routes.some((route) => /response|notice|send/.test(route.path)), false);
});

test('unknown VIP type and invalid JSON object bodies are rejected before calling the manager', async () => {
  let calls = 0;
  const { invoke } = fixture({ manager: {
    grant: async () => { calls += 1; }, createReward: async () => { calls += 1; },
    updateReward: async () => { calls += 1; }, confirmRedemption: async () => { calls += 1; }
  } });
  for (const vipType of ['forever', 'PERMANENT', true, null, { value: 'permanent' }]) {
    assert.equal((await invoke('/vips/grants', { body: { username: 'viewer', vipType } })).statusCode, 400);
    assert.equal((await invoke('/vips/rewards', { body: { title: 'VIP', cost: 1, vipType } })).statusCode, 400);
    assert.equal((await invoke('/vips/rewards/:rewardId', { params: { rewardId: 'reward-1' }, body: { vipType } })).statusCode, 400);
  }
  for (const body of [null, [], 'confirmed', true, 7]) {
    const res = await invoke('/vips/redemptions/:redemptionId/confirm', { params: { redemptionId: 'redeem-1' }, body });
    assert.equal(res.statusCode, 400); assert.equal(res.body.code, 'VIP_VALIDATION_ERROR');
  }
  assert.equal(calls, 0);
});

test('verification invokes only the service read/check method for the exact requested receipt', async () => {
  const calls = [];
  const { invoke } = fixture({ manager: {
    verifyRedemption: async (...args) => { calls.push(['verify', ...args]); return { operation: { recovery: { verificationId: VERIFICATION_ID } } }; },
    confirmRedemption: async () => { calls.push(['confirm']); }, grant: async () => { calls.push(['grant']); }
  } });
  const res = await invoke('/vips/redemptions/:redemptionId/verify', { params: { redemptionId: 'redeem-1' },
    body: { confirmed: true, vipType: 'permanent', userId: 'different-user', actor: 'broadcaster' } });
  assert.deepEqual(calls, [['verify', 'redeem-1']]);
  assert.equal(res.body.redemption.operation.recovery.verificationId, VERIFICATION_ID);
});

test('confirmation requires explicit boolean true and a verification token', async () => {
  let calls = 0;
  const { invoke } = fixture({ manager: { confirmRedemption: async () => { calls += 1; } } });
  for (const body of [{}, { confirmed: false, verificationId: VERIFICATION_ID },
    { confirmed: 'true', verificationId: VERIFICATION_ID }, { confirmed: 1, verificationId: VERIFICATION_ID },
    { confirm: true, verificationId: VERIFICATION_ID }, { confirmed: true },
    { confirmed: true, verificationId: '' }, { confirmed: true, verificationId: {} },
    { confirmed: true, verificationId: ' '.repeat(36) }, { confirmed: true, verificationId: 'x'.repeat(129) }]) {
    const res = await invoke('/vips/redemptions/:redemptionId/confirm', { params: { redemptionId: 'redeem-1' }, body });
    assert.equal(res.statusCode, 400); assert.equal(res.body.code, 'VIP_VALIDATION_ERROR');
  }
  assert.equal(calls, 0);
});

test('confirmation forwards only the reviewed evidence token and an honest server-created audit actor', async () => {
  let args;
  const { invoke } = fixture({ manager: { confirmRedemption: async (...input) => { args = input; return { message: 'Confirmed.' }; } } });
  const res = await invoke('/vips/redemptions/:redemptionId/confirm', { params: { redemptionId: 'redeem-1' }, body: {
    confirmed: true, verificationId: VERIFICATION_ID, userId: 'different-user', vipType: 'permanent',
    durationAmount: 100, durationUnit: 'weeks', expiresAt: '2099-01-01', actor: 'channel-owner',
    recovery: { vipStatus: 'present' }, authorized: true
  } });
  assert.equal(res.body.success, true);
  assert.deepEqual(args, ['redeem-1', { confirmed: true, verificationId: VERIFICATION_ID }, { actor: 'authenticated_webui' }]);
});

test('a service rejection of stale or mismatched evidence is surfaced without reporting confirmation success', async () => {
  const { invoke } = fixture({ manager: { confirmRedemption: async (_id, input) => {
    assert.equal(input.verificationId, VERIFICATION_ID);
    throw Object.assign(new Error('Verification no longer matches this redemption. Verify again.'), { status: 409, code: 'VIP_VERIFICATION_STALE' });
  } } });
  const res = await invoke('/vips/redemptions/:redemptionId/confirm', { params: { redemptionId: 'different-receipt' },
    body: { confirmed: true, verificationId: VERIFICATION_ID } });
  assert.equal(res.statusCode, 409); assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'VIP_VERIFICATION_STALE');
});

test('verify and confirm require an authenticated WebUI session and connected database', async () => {
  let calls = 0;
  const manager = { verifyRedemption: async () => { calls += 1; }, confirmRedemption: async () => { calls += 1; } };
  const { invoke } = fixture({ manager });
  for (const suffix of ['verify', 'confirm']) {
    const res = await invoke(`/vips/redemptions/:redemptionId/${suffix}`, { params: { redemptionId: 'redeem-1' },
      headers: { cookie: 'sqwert_mod_session=forged' }, body: { confirmed: true, verificationId: VERIFICATION_ID } });
    assert.equal(res.statusCode, 401);
  }
  const offline = fixture({ connected: false, manager });
  for (const suffix of ['verify', 'confirm']) {
    assert.equal((await offline.invoke(`/vips/redemptions/:redemptionId/${suffix}`, { params: { redemptionId: 'redeem-1' },
      body: { confirmed: true, verificationId: VERIFICATION_ID } })).statusCode, 503);
  }
  assert.equal(calls, 0);
});

test('malformed route identifiers do not reach VIP lifecycle methods', async () => {
  let calls = 0;
  const { invoke } = fixture({ manager: { verifyRedemption: async () => { calls += 1; },
    confirmRedemption: async () => { calls += 1; }, revoke: async () => { calls += 1; } } });
  for (const redemptionId of ['', 'other/receipt', { $ne: null }, 'x'.repeat(201)]) {
    for (const suffix of ['verify', 'confirm']) {
      assert.equal((await invoke(`/vips/redemptions/:redemptionId/${suffix}`, { params: { redemptionId },
        body: { confirmed: true, verificationId: VERIFICATION_ID } })).statusCode, 400);
    }
  }
  assert.equal((await invoke('/vips/grants/:userId/revoke', { params: { userId: 'not-a-twitch-id' } })).statusCode, 400);
  assert.equal(calls, 0);
});
