'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

function fixture({ validationError = null, validation = {}, storedAuth = undefined } = {}) {
  const required = ['channel:bot', 'channel:manage:vips', 'channel:manage:redemptions'];
  const auth = storedAuth === undefined ? { twitchUserId: '123', username: 'channel',
    accessToken: 'private-access-token', refreshToken: 'private-refresh-token', scopes: required } : storedAuth;
  const calls = { validate: 0, create: 0, read: 0 };
  const file = require.resolve('../routes/auth');
  const originalLoad = Module._load;
  delete require.cache[file];
  Module._load = function (id, parent, ...rest) {
    if (parent?.filename === file) {
      if (id === '../services/twitchAuth') return {};
      if (id === '../services/twitchBroadcasterAuth') return {
        getStoredBroadcasterAuth: async () => { calls.read += 1; return auth; },
        validateBroadcasterAccessToken: async () => {
          calls.validate += 1;
          if (validationError) throw validationError;
          return { user_id: '123', login: 'channel', client_id: 'app', scopes: required, ...validation };
        }
      };
      if (id === '../services/twitchEventSub') return {};
      if (id === '../services/reliability/oauthStates') return {
        createOAuthStateStore: (_duration, namespace) => ({ create: async () => { calls.create += 1; return `${namespace}-state`; } })
      };
    }
    return originalLoad.call(this, id, parent, ...rest);
  };
  let registerAuthRoutes;
  try { ({ registerAuthRoutes } = require('../routes/auth')); }
  finally { Module._load = originalLoad; delete require.cache[file]; }
  const routes = new Map();
  registerAuthRoutes({ get: (path, handler) => routes.set(path, handler), post() {} }, {
    getDatabaseConnected: () => true, channelName: 'channel', clientId: 'app', clientSecret: 'private-client-secret',
    broadcasterScopes: required, botScopes: [], qwertOAuthLinkSecret: 'private-link-key',
    adminPath: '/control', redirectUri: 'https://bot.example/auth/twitch/callback', oauthStateLifetimeMs: 600000
  });
  const invoke = async (key = 'private-link-key') => {
    const res = { statusCode: 200, headers: {}, status(value) { this.statusCode = value; return this; },
      set(key, value) { this.headers[key] = value; return this; },
      send(value) { this.body = value; return this; }, redirect(value) { this.statusCode = 302; this.location = value; return this; } };
    await routes.get('/authorize-qwert')({ query: { key } }, res);
    return res;
  };
  return { invoke, calls };
}

test('revoked broadcaster token with complete cached scopes can be authorized again', async () => {
  const { invoke, calls } = fixture({ validationError: Object.assign(new Error('Invalid token'), { status: 401 }) });
  const res = await invoke();
  assert.equal(res.statusCode, 302); assert.equal(calls.validate, 1); assert.equal(calls.create, 1);
  const url = new URL(res.location);
  assert.equal(url.hostname, 'id.twitch.tv');
  assert.equal(url.searchParams.get('state'), 'broadcaster-state');
  assert.equal(url.searchParams.get('force_verify'), 'true');
  assert.doesNotMatch(res.location, /private-access-token|private-refresh-token|private-client-secret|private-link-key/);
});

test('healthy complete broadcaster grant retains the private link already-used behavior', async () => {
  const { invoke, calls } = fixture();
  const res = await invoke();
  assert.equal(res.statusCode, 410); assert.equal(calls.create, 0);
  assert.match(res.body, /section=twitch-oauth/);
  assert.doesNotMatch(res.body, /private-access-token|private-refresh-token|private-client-secret/);
});

test('cached complete scopes do not suppress reauthorization after actual scope or account changes', async () => {
  for (const validation of [{ scopes: ['channel:bot'] }, { login: 'differentchannel' },
    { user_id: '999' }, { client_id: 'different-app' }]) {
    const { invoke, calls } = fixture({ validation });
    assert.equal((await invoke()).statusCode, 302);
    assert.equal(calls.create, 1);
  }
  const renamed = fixture({ storedAuth: { twitchUserId: '123', username: 'old_channel_name',
    accessToken: 'token', refreshToken: 'refresh', scopes: ['channel:bot', 'channel:manage:vips', 'channel:manage:redemptions'] } });
  assert.equal((await renamed.invoke()).statusCode, 302);
});

test('transient Twitch validation failure preserves the old grant and asks for a retry', async () => {
  const { invoke, calls } = fixture({ validationError: Object.assign(new Error('Unavailable'), { status: 503 }) });
  const res = await invoke();
  assert.equal(res.statusCode, 503); assert.equal(calls.create, 0);
  assert.match(res.body, /No saved authorization was changed/);
});

test('the private key gate is checked before token lookups or authorization-state creation', async () => {
  const { invoke, calls } = fixture();
  assert.equal((await invoke('wrong-key')).statusCode, 403);
  assert.deepEqual(calls, { validate: 0, create: 0, read: 0 });
});

test('first-time and missing-scope broadcaster grants start authorization without probing a missing token', async () => {
  const absent = fixture({ storedAuth: null });
  assert.equal((await absent.invoke()).statusCode, 302);
  assert.equal(absent.calls.validate, 0);
  const old = fixture({ storedAuth: { twitchUserId: '123', accessToken: 'token', refreshToken: 'refresh', scopes: ['channel:bot'] } });
  assert.equal((await old.invoke()).statusCode, 302);
  assert.equal(old.calls.validate, 0);
});
