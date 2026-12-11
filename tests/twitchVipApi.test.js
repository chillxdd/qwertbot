'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTwitchVipApi, REQUIRED_SCOPES } = require('../services/twitchVipApi');

const NOW = Date.parse('2026-12-09T12:00:00Z');
const LIVE_STREAM = { id: '456789', user_id: '123', type: 'live', started_at: '2026-12-09T10:00:00Z', title: 'Live' };
const response = (status, data, headers = {}) => new Response(status === 204 ? null : JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', ...headers }
});

function fixture(overrides = {}) {
  const state = { auth: { twitchUserId: '123', username: 'channel', accessToken: 'access-secret',
    refreshToken: 'refresh-secret', scopes: [...REQUIRED_SCOPES], expiresAt: new Date(NOW + 3600000) },
  requests: [], guardCalls: 0, refreshes: 0 };
  const api = createTwitchVipApi({
    getStoredAuth: async () => state.auth,
    refreshAuth: async () => { state.refreshes += 1; state.auth = { ...state.auth, accessToken: 'refreshed-secret', expiresAt: new Date(NOW + 3600000) }; return state.auth; },
    getBroadcasterId: async () => '123', getClientId: () => 'app-client-id', now: () => NOW,
    assertOperation: async () => { state.guardCalls += 1; },
    fetchImpl: async (url, options) => { state.requests.push({ url: new URL(url), ...options }); return response(200, { data: [] }); },
    ...overrides
  });
  return { api, state };
}

test('VIP authorization reports exact missing grants without exposing tokens or using the bot account', async () => {
  const { api, state } = fixture();
  state.auth.scopes = ['channel:read:vips', 'channel:read:redemptions'];
  const status = await api.getAuthorizationStatus();
  assert.equal(status.ready, false);
  assert.equal(status.authorized, true);
  assert.deepEqual(status.missingScopes, REQUIRED_SCOPES);
  assert.doesNotMatch(JSON.stringify(status), /access-secret|refresh-secret/);
  await assert.rejects(api.addVip('456'), (error) => error.code === 'TWITCH_SCOPE_REQUIRED' && error.deliveryState === 'NOT_SENT');
  assert.equal(state.requests.length, 0);
  await api.getVip('456');
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].headers.Authorization, 'Bearer access-secret');
});

test('mismatched broadcaster authorization blocks all API requests', async () => {
  const { api, state } = fixture({ getBroadcasterId: async () => '999' });
  assert.equal((await api.getAuthorizationStatus()).ready, false);
  await assert.rejects(api.addVip('456'), (error) => error.reauthorizationRequired && error.deliveryState === 'NOT_SENT');
  assert.equal(state.requests.length, 0);
});

test('stream status uses the configured broadcaster user token and user_id without additional scopes', async () => {
  const { api, state } = fixture();
  state.auth.scopes = [];
  assert.equal(await api.getStream(), null);
  assert.equal(state.requests.length, 1);
  const sent = state.requests[0];
  assert.equal(sent.method, 'GET'); assert.equal(sent.url.pathname, '/helix/streams');
  assert.equal(sent.url.searchParams.get('user_id'), '123');
  assert.equal(sent.url.searchParams.has('broadcaster_id'), false);
  assert.equal(sent.headers.Authorization, 'Bearer access-secret');
  assert.equal(sent.headers['Client-Id'], 'app-client-id');
  assert.equal(sent.body, undefined); assert.equal(state.guardCalls, 0);
});

test('stream status returns the exact live stream with validated identity and RFC3339 start time', async () => {
  for (const started_at of ['2026-12-09T10:00:00Z', '2026-12-09T10:00:00.123Z', '2026-12-09T02:00:00-08:00']) {
    const live = { ...LIVE_STREAM, started_at };
    const { api } = fixture({ fetchImpl: async () => response(200, { data: [live] }) });
    assert.deepEqual(await api.getStream(), live);
  }
});

test('a valid single-broadcaster live row is accepted even if Twitch returns a pagination cursor', async () => {
  for (const cursor of ['IA', 'eyJvZmZzZXQiOjF9']) {
    const calls = [];
    const { api } = fixture({ fetchImpl: async (url) => {
      calls.push(new URL(url));
      return response(200, { data: [LIVE_STREAM], pagination: { cursor } });
    } });
    assert.deepEqual(await api.getStream(), LIVE_STREAM);
    assert.equal(calls.length, 1, 'a cursor must not start a pagination loop for one broadcaster');
    assert.equal(calls[0].searchParams.get('user_id'), '123');
    assert.equal(calls[0].searchParams.has('after'), false);
  }
});

test('a cursor never bypasses validation of a live row', async () => {
  for (const data of [[{ ...LIVE_STREAM, user_id: '999' }], [{ ...LIVE_STREAM, type: '' }],
    [{ ...LIVE_STREAM, started_at: '2026-11-31T10:00:00Z' }], [LIVE_STREAM, LIVE_STREAM]]) {
    const { api } = fixture({ fetchImpl: async () => response(200, { data, pagination: { cursor: 'IA' } }) });
    await assert.rejects(api.getStream(), (error) =>
      error.code === 'TWITCH_RESPONSE_UNCONFIRMED' && error.deliveryState === 'NOT_SENT' && !error.outcomeUnknown);
  }
});

test('malformed or ambiguous stream data cannot be interpreted as offline or a different stream session', async () => {
  for (const data of [undefined, null, {}, [null], [{ ...LIVE_STREAM, id: '' }], [{ ...LIVE_STREAM, id: 456789 }],
    [{ ...LIVE_STREAM, id: 'other/stream' }], [{ ...LIVE_STREAM, user_id: '999' }], [{ ...LIVE_STREAM, user_id: 123 }],
    [{ ...LIVE_STREAM, type: '' }], [{ ...LIVE_STREAM, started_at: null }], [{ ...LIVE_STREAM, started_at: '2026-12-09' }],
    [{ ...LIVE_STREAM, started_at: '2026-12-09T10:00:00' }], [{ ...LIVE_STREAM, started_at: '2026-11-31T10:00:00Z' }],
    [{ ...LIVE_STREAM, started_at: '2026-12-09T24:00:00Z' }], [LIVE_STREAM, LIVE_STREAM]]) {
    const { api } = fixture({ fetchImpl: async () => response(200, { data }) });
    await assert.rejects(api.getStream(), (error) => error.code === 'TWITCH_RESPONSE_UNCONFIRMED' && error.deliveryState === 'NOT_SENT');
  }
  const emptyWithCursor = fixture({ fetchImpl: async () => response(200, { data: [], pagination: { cursor: 'unexpected-next-page' } }) });
  await assert.rejects(emptyWithCursor.api.getStream(), { code: 'TWITCH_RESPONSE_UNCONFIRMED' });
  const unexpectedSuccess = fixture({ fetchImpl: async () => response(201, { data: [] }) });
  await assert.rejects(unexpectedSuccess.api.getStream(), { code: 'TWITCH_RESPONSE_UNCONFIRMED' });
});

test('unavailable stream status throws instead of closing a session as offline', async () => {
  const network = fixture({ fetchImpl: async () => { throw new Error('network timeout'); } });
  await assert.rejects(network.api.getStream(), (error) => error.retryable && error.deliveryState === 'NOT_SENT' && !error.outcomeUnknown);
  for (const status of [401, 403, 429, 503]) {
    const unavailable = fixture({ fetchImpl: async () => response(status, {}) });
    unavailable.state.auth.refreshToken = '';
    await assert.rejects(unavailable.api.getStream(), (error) => error.status === status && error.deliveryState === 'NOT_SENT');
  }
  const invalidJson = fixture({ fetchImpl: async () => new Response('not json', { status: 200 }) });
  await assert.rejects(invalidJson.api.getStream(), { code: 'TWITCH_RESPONSE_UNCONFIRMED' });
  const missing = fixture({ getBroadcasterId: async () => '' });
  await assert.rejects(missing.api.getStream(), (error) => error.reauthorizationRequired && /Diagnostics/.test(error.message));
  assert.equal(missing.state.requests.length, 0);
});

test('stream read errors give safe and specific diagnostics without exposing response contents', async () => {
  const cases = [
    { detail: 'request timed out', fetchImpl: async () => { throw Object.assign(new Error('secret-token'), { timedOut: true }); } },
    { detail: 'network or response-read failure', fetchImpl: async () => { throw new Error('secret-token'); } },
    { detail: 'request canceled', retryable: false, fetchImpl: async () => { throw Object.assign(new Error('secret-token'), { cancelled: true }); } },
    { detail: 'invalid JSON response', fetchImpl: async () => new Response('secret-token', { status: 200 }) },
    { detail: 'missing or invalid data array', fetchImpl: async () => response(200, { secret: 'secret-token' }) },
    { detail: 'unexpected success status HTTP 201', fetchImpl: async () => response(201, { data: [LIVE_STREAM] }) },
    { detail: 'empty stream list with a pagination cursor', fetchImpl: async () => response(200, { data: [], pagination: { cursor: 'secret-token' } }) },
    { detail: 'multiple streams for one broadcaster', fetchImpl: async () => response(200, { data: [LIVE_STREAM, LIVE_STREAM] }) },
    { detail: 'missing or invalid stream ID', fetchImpl: async () => response(200, { data: [{ ...LIVE_STREAM, id: '/secret-token' }] }) },
    { detail: 'broadcaster ID does not match', fetchImpl: async () => response(200, { data: [{ ...LIVE_STREAM, user_id: 'secret-token' }] }) },
    { detail: 'unexpected stream type', fetchImpl: async () => response(200, { data: [{ ...LIVE_STREAM, type: 'secret-token' }] }) },
    { detail: 'missing or invalid stream start time', fetchImpl: async () => response(200, { data: [{ ...LIVE_STREAM, started_at: 'secret-token' }] }) }
  ];
  for (const { detail, fetchImpl, retryable = true } of cases) {
    const { api } = fixture({ fetchImpl });
    await assert.rejects(api.getStream(), (error) => {
      assert.equal(error.message, `Could not verify the Twitch stream: ${detail}. Try again shortly.`);
      assert.equal(error.code, 'TWITCH_RESPONSE_UNCONFIRMED');
      assert.equal(error.deliveryState, 'NOT_SENT');
      assert.equal(error.retryable, retryable);
      assert.doesNotMatch(error.message, /secret-token|access-secret|refresh-secret/);
      return true;
    });
  }
});

test('stream lookup cannot return an offline result after its configured broadcaster changes', async () => {
  let reads = 0;
  const beforeRequest = fixture({ getBroadcasterId: async () => ++reads === 1 ? '123' : '999' });
  await assert.rejects(beforeRequest.api.getStream(), (error) => error.status >= 400);
  assert.equal(beforeRequest.state.requests.length, 0);
  let owner = '123';
  const duringRequest = fixture({ getBroadcasterId: async () => owner, fetchImpl: async () => {
    owner = '999'; return response(200, { data: [] });
  } });
  await assert.rejects(duringRequest.api.getStream(), { code: 'TWITCH_CHANNEL_MISMATCH' });
});

test('stream reads refresh expiring or rejected broadcaster tokens without treating failed auth as offline', async () => {
  const tokens = [];
  const expired = fixture({ fetchImpl: async (_url, options) => { tokens.push(options.headers.Authorization); return response(200, { data: [LIVE_STREAM] }); } });
  expired.state.auth.expiresAt = new Date(NOW - 1);
  expired.state.auth.scopes = [];
  assert.deepEqual(await expired.api.getStream(), LIVE_STREAM);
  assert.equal(expired.state.refreshes, 1);
  assert.deepEqual(tokens, ['Bearer refreshed-secret']);
  let attempts = 0;
  const rejected = fixture({ fetchImpl: async () => response(++attempts === 1 ? 401 : 200, { data: [] }) });
  assert.equal(await rejected.api.getStream(), null);
  assert.equal(rejected.state.refreshes, 1); assert.equal(attempts, 2);
});

test('VIP mutations use exact Twitch identities and require runtime ownership immediately before dispatch', async () => {
  const calls = [];
  const { api, state } = fixture({ fetchImpl: async (url, options) => {
    calls.push({ url: new URL(url), ...options }); return response(204);
  } });
  assert.equal(await api.addVip('456'), true);
  assert.equal(await api.removeVip('456'), true);
  assert.equal(state.guardCalls, 2);
  assert.deepEqual(calls.map((c) => c.method), ['POST', 'DELETE']);
  assert.equal(calls[0].url.pathname, '/helix/channels/vips');
  assert.equal(calls[0].url.searchParams.get('broadcaster_id'), '123');
  assert.equal(calls[0].url.searchParams.get('user_id'), '456');
  const blocked = fixture({ assertOperation: async () => { throw Object.assign(new Error('Ownership lost.'), { cancelled: true }); } });
  await assert.rejects(blocked.api.addVip('456'), (error) => error.cancelled && error.deliveryState === 'NOT_SENT');
  assert.equal(blocked.state.requests.length, 0);
});

test('all VIP pages are loaded including Twitch final empty page', async () => {
  const seen = [];
  const { api } = fixture({ fetchImpl: async (url) => {
    const params = new URL(url).searchParams; seen.push(params.get('after'));
    if (!params.get('after')) return response(200, { data: [{ user_id: '456' }], pagination: { cursor: 'page-two' } });
    if (params.get('after') === 'page-two') return response(200, { data: [{ user_id: '789' }], pagination: { cursor: 'last-empty' } });
    return response(200, { data: [], pagination: {} });
  } });
  assert.deepEqual(await api.listVips(), [{ user_id: '456' }, { user_id: '789' }]);
  assert.deepEqual(seen, [null, 'page-two', 'last-empty']);
});

test('incomplete or malformed VIP lists fail instead of implying an existing VIP is absent', async () => {
  const { api } = fixture({ fetchImpl: async () => response(200, { data: [{ user_id: '456' }], pagination: { cursor: 'repeated' } }) });
  await assert.rejects(api.listVips(), { code: 'TWITCH_PAGINATION_ERROR' });
  const malformed = fixture({ fetchImpl: async () => response(200, { unexpected: [] }) });
  await assert.rejects(malformed.api.getVip('456'), { code: 'TWITCH_RESPONSE_UNCONFIRMED' });
  const wrongUser = fixture({ fetchImpl: async () => response(200, { data: [{ user_id: '999' }] }) });
  await assert.rejects(wrongUser.api.getVip('456'), { code: 'TWITCH_RESPONSE_UNCONFIRMED' });
});

test('reward creation and edits force request queue retention and exclude arbitrary payload fields', async () => {
  const sent = [];
  const { api } = fixture({ fetchImpl: async (url, options) => {
    sent.push({ url: new URL(url), ...options, body: JSON.parse(options.body) });
    return response(200, { data: [{ id: 'reward-1', should_redemptions_skip_request_queue: false }] });
  } });
  await api.createReward({ title: '  7 Day VIP  ', cost: 50000, should_redemptions_skip_request_queue: true,
    is_user_input_required: true, durationAmount: 7, grant_to_user_id: '999', is_enabled: false });
  await api.updateReward('reward-1', { is_paused: true, should_redemptions_skip_request_queue: true });
  assert.equal(sent[0].body.title, '7 Day VIP');
  assert.equal(sent[0].body.should_redemptions_skip_request_queue, false);
  assert.equal(sent[0].body.is_user_input_required, false);
  assert.equal(sent[0].body.is_enabled, false);
  assert.equal(Object.hasOwn(sent[0].body, 'grant_to_user_id'), false);
  assert.equal(Object.hasOwn(sent[0].body, 'durationAmount'), false);
  assert.equal(sent[1].body.is_paused, true);
  assert.equal(sent[1].body.should_redemptions_skip_request_queue, false);
  await assert.rejects(api.createReward({ title: 'VIP', cost: -1 }), { code: 'VIP_VALIDATION_ERROR' });
  await assert.rejects(api.createReward({ title: 'x'.repeat(46), cost: 1 }), { code: 'VIP_VALIDATION_ERROR' });
  assert.equal(sent.length, 2);
});

test('redemptions use reward ownership filters and complete pagination', async () => {
  const sent = [];
  const { api } = fixture({ fetchImpl: async (url) => {
    const parsed = new URL(url); sent.push(parsed);
    if (parsed.pathname.endsWith('/custom_rewards')) return response(200, { data: [] });
    if (!parsed.searchParams.has('after')) return response(200, { data: [{ id: 'redeem-1' }], pagination: { cursor: 'next' } });
    return response(200, { data: [], pagination: {} });
  } });
  await api.listRewards();
  assert.equal(sent[0].searchParams.get('only_manageable_rewards'), 'true');
  assert.deepEqual(await api.listRedemptions('reward-1'), [{ id: 'redeem-1' }]);
  assert.equal(sent[1].searchParams.get('status'), 'UNFULFILLED');
  assert.equal(sent[1].searchParams.get('reward_id'), 'reward-1');
  assert.equal(sent[1].searchParams.get('first'), '50');
  assert.equal(sent[2].searchParams.get('after'), 'next');
});

test('a refund succeeds only when Twitch confirms the exact redemption and requested status', async () => {
  const sent = [];
  const { api } = fixture({ fetchImpl: async (url, options) => {
    sent.push({ url: new URL(url), ...options });
    return response(200, { data: [{ id: 'redeem-1', reward: { id: 'reward-1' }, status: 'CANCELED' }] });
  } });
  assert.equal((await api.updateRedemption('reward-1', 'redeem-1', 'CANCELED')).status, 'CANCELED');
  assert.equal(sent[0].method, 'PATCH');
  assert.deepEqual(JSON.parse(sent[0].body), { status: 'CANCELED' });
  const unconfirmed = fixture({ fetchImpl: async () => response(200, { data: [] }) });
  await assert.rejects(unconfirmed.api.updateRedemption('reward-1', 'redeem-1', 'CANCELED'),
    (error) => error.outcomeUnknown && error.code === 'TWITCH_RESPONSE_UNCONFIRMED');
  const wrongStatus = fixture({ fetchImpl: async () => response(200, { data: [{ id: 'redeem-1', reward: { id: 'reward-1' }, status: 'FULFILLED' }] }) });
  await assert.rejects(wrongStatus.api.updateRedemption('reward-1', 'redeem-1', 'CANCELED'), (error) => error.outcomeUnknown);
});

test('redemption reconciliation rejects records from another reward or broadcaster', async () => {
  const wrongReward = fixture({ fetchImpl: async () => response(200, {
    data: [{ id: 'redeem-1', reward: { id: 'other-reward' }, status: 'CANCELED', broadcaster_id: '123' }]
  }) });
  await assert.rejects(wrongReward.api.getRedemption('reward-1', 'redeem-1'), { code: 'TWITCH_RESPONSE_UNCONFIRMED' });
  const wrongChannel = fixture({ fetchImpl: async () => response(200, {
    data: [{ id: 'redeem-1', reward: { id: 'reward-1' }, status: 'CANCELED', broadcaster_id: '999' }]
  }) });
  await assert.rejects(wrongChannel.api.getRedemption('reward-1', 'redeem-1'), { code: 'TWITCH_RESPONSE_UNCONFIRMED' });
  await assert.rejects(wrongChannel.api.updateRedemption('reward-1', 'redeem-1', 'CANCELED'), (error) => error.outcomeUnknown);
  const missingStatus = fixture({ fetchImpl: async () => response(200, {
    data: [{ id: 'redeem-1', reward: { id: 'reward-1' }, broadcaster_id: '123' }]
  }) });
  await assert.rejects(missingStatus.api.getRedemption('reward-1', 'redeem-1'), { code: 'TWITCH_RESPONSE_UNCONFIRMED' });
});

test('definite grant refusal is distinct from lost responses and server failures', async () => {
  const noSlots = fixture({ fetchImpl: async () => response(409, { message: 'No slots' }) });
  await assert.rejects(noSlots.api.addVip('456'), (error) => error.code === 'TWITCH_VIP_SLOTS_FULL'
    && !error.retryable && error.deliveryState === 'NOT_SENT');
  const network = fixture({ fetchImpl: async () => { throw new Error('Socket lost after write'); } });
  await assert.rejects(network.api.addVip('456'), (error) => error.outcomeUnknown && error.deliveryState === 'UNKNOWN');
  const server = fixture({ fetchImpl: async () => response(503, {}) });
  await assert.rejects(server.api.addVip('456'), (error) => error.retryable && error.outcomeUnknown);
  const cancelled = fixture({ fetchImpl: async () => { throw Object.assign(new Error('Stopped before dispatch'), { deliveryState: 'NOT_SENT', cancelled: true }); } });
  await assert.rejects(cancelled.api.addVip('456'), (error) => !error.outcomeUnknown && !error.retryable && error.cancelled);
});

test('rate limits preserve server Retry-After and reset time without retrying mutations', async () => {
  let count = 0;
  const { api } = fixture({ fetchImpl: async () => { count += 1; return response(429, {}, {
    'Retry-After': '10', 'Ratelimit-Reset': String((NOW + 30000) / 1000)
  }); } });
  await assert.rejects(api.addVip('456'), (error) => error.code === 'TWITCH_RATE_LIMITED' && error.retryable
    && !error.outcomeUnknown && error.retryAfterMs === 30000);
  assert.equal(count, 1);
});

test('expired tokens refresh once and a definite 401 retries with the refreshed broadcaster token', async () => {
  let currentToken = '';
  const expired = fixture({ fetchImpl: async (_url, options) => { currentToken = options.headers.Authorization; return response(204); } });
  expired.state.auth.expiresAt = new Date(NOW - 1);
  await expired.api.addVip('456');
  assert.equal(expired.state.refreshes, 1);
  assert.equal(currentToken, 'Bearer refreshed-secret');
  const auths = [];
  const rejected = fixture({ fetchImpl: async (_url, options) => {
    auths.push(options.headers.Authorization);
    return auths.length === 1 ? response(401, {}) : response(204);
  } });
  await rejected.api.addVip('456');
  assert.equal(rejected.state.refreshes, 1);
  assert.deepEqual(auths, ['Bearer access-secret', 'Bearer refreshed-secret']);
  assert.equal(rejected.state.guardCalls, 2);
});
