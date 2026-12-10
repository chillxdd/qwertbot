'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerBoosterVipRoutes } = require('../routes/boosterVips');
const { createModSessionManager } = require('../middleware/modSession');
const { settingsPatch } = require('../services/discordBoosterVips');

function fixture({ connected = true, manager = {} } = {}) {
  const routes = []; let sessionCookie = '';
  const sessions = createModSessionManager({ password: 'test-password' });
  sessions.createSession({ setHeader(_key, value) { sessionCookie = value.split(';')[0]; } });
  const requireModSession = sessions.requireSession;
  const app = Object.fromEntries(['get', 'post', 'patch', 'delete'].map((method) => [method,
    (path, ...handlers) => routes.push({ method, path, handlers })]));
  registerBoosterVipRoutes(app, { requireModSession, getDatabaseConnected: () => connected,
    getBoosterManager: () => manager, publicOrigin: 'https://bot.example' });
  async function invoke(path, options = {}) {
    const route = routes.find((row) => row.path === path);
    const req = { body: {}, params: {}, headers: { cookie: sessionCookie, origin: 'https://bot.example', 'content-type': 'application/json' }, ...options };
    req.get = (name) => req.headers[name.toLowerCase()];
    const res = { headers: {}, statusCode: 200, setHeader(name, value) { this.headers[name] = value; },
      status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
    let index = -1; const next = () => route.handlers[++index]?.(req, res, next);
    await next(); return res;
  }
  return { routes, invoke, requireModSession, cookie: sessionCookie };
}

test('every Booster control, link operation, and state read requires the moderator session', async () => {
  const f = fixture({ manager: new Proxy({}, { get: () => async () => { throw new Error('must not run'); } }) });
  assert.equal(f.routes.length, 7);
  for (const route of f.routes) {
    assert.equal(route.handlers[0], f.requireModSession);
    const res = await f.invoke(route.path, { headers: { cookie: 'sqwert_mod_session=forged' } });
    assert.equal(res.statusCode, 401);
  }
});

test('Booster endpoints require the persistent manager and do not cache state or error responses', async () => {
  const f = fixture({ connected: false, manager: { getState: async () => { throw new Error('must not run'); } } });
  const res = await f.invoke('/vips/boosters');
  assert.equal(res.statusCode, 503); assert.equal(res.headers['Cache-Control'], 'no-store');
  const missing = fixture({ manager: null });
  assert.equal((await missing.invoke('/vips/boosters/sync')).statusCode, 503);
  const ready = fixture({ manager: { getState: async () => ({ members: [], linking: { ready: false } }) } });
  const state = await ready.invoke('/vips/boosters');
  assert.equal(state.body.success, true); assert.deepEqual(state.body.members, []);
  assert.equal(state.body.linking.ready, false); assert.equal(state.headers['Cache-Control'], 'no-store');
});

test('state-changing controls reject cross-origin or non-JSON browser requests', async () => {
  let calls = 0; const f = fixture({ manager: { requestSync: async () => { calls++; return {}; } } });
  const base = { cookie: f.cookie, origin: 'https://bot.example', 'content-type': 'application/json' };
  for (const headers of [{ ...base, origin: 'https://evil.example' }, { ...base, origin: 'null' },
    { ...base, 'content-type': 'text/plain' }, { ...base, 'content-type': 'application/x-www-form-urlencoded' }]) {
    assert.ok([400, 403].includes((await f.invoke('/vips/boosters/sync', { headers })).statusCode));
  }
  assert.equal(calls, 0);
  assert.equal((await f.invoke('/vips/boosters/sync')).body.success, true); assert.equal(calls, 1);
});

test('manual links accept only Discord user ID and Twitch username, with no asserted provider identity', async () => {
  const calls = [];
  const f = fixture({ manager: { addManualLink: async (input) => { calls.push(input); return { message: 'queued' }; } } });
  const input = { discordUserId: '123456789012345678', twitchUsername: '@Viewer' };
  assert.equal((await f.invoke('/vips/boosters/links', { body: input })).body.success, true);
  assert.deepEqual(calls, [input]);
  for (const body of [{ ...input, twitchUserId: '999' }, { ...input, verified: true }, { ...input, actor: 'owner' },
    { ...input, discord: { id: '123' } }, { ...input, eligible: true }, [], null, 'viewer']) {
    assert.equal((await f.invoke('/vips/boosters/links', { body })).statusCode, 400);
  }
  assert.equal(calls.length, 1);
});

test('settings validation delegates only actual configuration and rejects lifecycle or identity injection', async () => {
  const calls = [];
  const f = fixture({ manager: { updateSettings: async (input) => { const validated = settingsPatch(input); calls.push(validated); return validated; } } });
  const input = { enabled: false, guildId: '123456789012345678', removalGraceMinutes: 5,
    syncIntervalMinutes: 10, responses: { enabled: true, granted: 'Thanks {user}!' } };
  const res = await f.invoke('/vips/boosters/settings', { body: input });
  assert.equal(res.body.success, true); assert.deepEqual(res.body.settings, input);
  for (const body of [{ generation: 999 }, { activeSources: [] }, { verified: true }, { enabled: 'yes' },
    { removalGraceMinutes: -1 }, { responses: { granted: '{access_token}' } }, { responses: { granted: '/vip {user}' } }, []]) {
    assert.equal((await f.invoke('/vips/boosters/settings', { body })).statusCode, 400);
  }
  assert.equal(calls.length, 1);
});

test('sync, verify, and unlink reject unsupported bodies and malformed link IDs', async () => {
  const calls = [];
  const f = fixture({ manager: { requestSync: async () => { calls.push(['sync']); return {}; },
    verify: async (id) => { calls.push(['verify', id]); return {}; }, unlink: async (id) => { calls.push(['unlink', id]); return {}; } } });
  const paths = ['/vips/boosters/sync', '/vips/boosters/links/:id/verify', '/vips/boosters/links/:id'];
  for (const path of paths) {
    assert.equal((await f.invoke(path, { params: { id: 'valid-link' }, body: { vip: true } })).statusCode, 400);
  }
  for (const path of paths.slice(1)) {
    for (const id of ['../other', 'x'.repeat(201), '', ['valid'], null]) {
      assert.equal((await f.invoke(path, { params: { id } })).statusCode, 400);
    }
  }
  assert.equal(calls.length, 0);
  await f.invoke(paths[0]); await f.invoke(paths[1], { params: { id: 'valid-link' } }); await f.invoke(paths[2], { params: { id: 'valid-link' } });
  assert.deepEqual(calls, [['sync'], ['verify', 'valid-link'], ['unlink', 'valid-link']]);
});

test('pause controls use the route Twitch ID and explicit boolean without trusting ownership fields', async () => {
  const calls = [];
  const f = fixture({ manager: { setPaused: async (id, paused) => {
    if (typeof paused !== 'boolean') throw Object.assign(new Error('boolean required'), { status: 400 });
    calls.push([id, paused]); return { message: 'saved' };
  } } });
  for (const paused of [true, false]) assert.equal((await f.invoke('/vips/boosters/users/:twitchUserId',
    { params: { twitchUserId: '123' }, body: { paused } })).statusCode, 200);
  for (const body of [{ paused: 'false' }, { paused: false, userId: '456' }, { paused: true, actor: 'owner' }, {}]) {
    assert.equal((await f.invoke('/vips/boosters/users/:twitchUserId', { params: { twitchUserId: '123' }, body })).statusCode, 400);
  }
  assert.equal((await f.invoke('/vips/boosters/users/:twitchUserId', { params: { twitchUserId: 'viewer' }, body: { paused: true } })).statusCode, 400);
  assert.deepEqual(calls, [['123', true], ['123', false]]);
});

test('service cooldown and runtime cancellation remain actionable error responses', async () => {
  const f = fixture({ manager: { requestSync: async () => { throw Object.assign(new Error('Try again after Discord cooldown.'),
    { status: 429, code: 'DISCORD_RATE_LIMITED', retryAfterMs: 50000 }); } } });
  const res = await f.invoke('/vips/boosters/sync');
  assert.equal(res.statusCode, 429); assert.equal(res.body.retryAfterMs, 50000);
  const stopped = fixture({ manager: { requestSync: async () => { throw Object.assign(new Error('Stopping.'), { cancelled: true }); } } });
  assert.equal((await stopped.invoke('/vips/boosters/sync')).statusCode, 503);
});
