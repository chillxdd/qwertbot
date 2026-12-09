'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerVipRoutes } = require('../routes/vips');

function fixture({ connected = true, manager = {} } = {}) {
  const routes = [];
  const requireModSession = () => {};
  const app = Object.fromEntries(['get', 'post', 'patch'].map((method) => [method, (path, ...handlers) => routes.push({ method, path, handlers })]));
  registerVipRoutes(app, { requireModSession, getDatabaseConnected: () => connected, getVipManager: () => manager });
  const invoke = async (path, request = {}) => {
    const route = routes.find((entry) => entry.path === path);
    const res = { statusCode: 200, headers: {}, status(value) { this.statusCode = value; return this; },
      setHeader(key, value) { this.headers[key] = value; }, json(value) { this.body = value; return this; } };
    await route.handlers.at(-1)({ params: {}, body: {}, ...request }, res);
    return res;
  };
  return { routes, requireModSession, invoke };
}

test('every VIP control and state endpoint requires the existing moderator session', () => {
  const { routes, requireModSession } = fixture();
  assert.equal(routes.length, 9);
  for (const route of routes) assert.equal(route.handlers[0], requireModSession, route.path);
  assert.equal(routes.filter((route) => route.method === 'get').length, 1);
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
