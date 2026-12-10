'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerViewerLinkRoutes } = require('../routes/viewerLinks');
const { fixture } = require('./viewerLinkFixtures');

function harness(options = {}) {
  const f = fixture(options); const routes = []; const warnings = []; let jar = ''; let csrf = '';
  let connected = true; let active = true;
  const app = Object.fromEntries(['get', 'post'].map((method) => [method, (path, handler) => routes.push({ method, path, handler })]));
  registerViewerLinkRoutes(app, { service: f.service, getDatabaseConnected: () => connected,
    canMutate: () => active, viewsDir: '/workspace/test-views', logWarning: (message) => warnings.push(message) });
  async function invoke(path, input = {}) {
    const route = routes.find((row) => row.path === path && (!input.method || row.method === input.method));
    if (!route) throw new Error(`No route ${path}`);
    const req = { params: {}, query: {}, body: {}, headers: { origin: 'https://bot.example',
      'content-type': 'application/json', cookie: jar, 'x-csrf-token': csrf }, ...input };
    const res = { headers: {}, statusCode: 200, status(code) { this.statusCode = code; return this; },
      setHeader(name, value) { this.headers[name] = value; }, json(value) { this.body = value; return this; },
      sendFile(value) { this.file = value; return this; }, redirect(code, url) { this.statusCode = code; this.location = url; return this; } };
    await route.handler(req, res);
    if (res.headers['Set-Cookie']) jar = res.headers['Set-Cookie'].split(';')[0];
    if (res.body?.csrfToken) csrf = res.body.csrfToken;
    return res;
  }
  return { ...f, invoke, routes, warnings, cookie: () => jar, csrf: () => csrf,
    setConnected: (value) => { connected = value; }, setActive: (value) => { active = value; } };
}

test('public account page serves a fixed file with anti-framing and no-cache headers without moderator auth', async () => {
  const f = harness(); f.setConnected(false); f.setActive(false);
  const result = await f.invoke('/link-accounts', { query: { path: '/etc/passwd', redirect: 'https://evil.example' } });
  assert.equal(result.file, '/workspace/test-views/link-accounts.html');
  assert.equal(result.headers['X-Frame-Options'], 'DENY');
  assert.equal(result.headers['Referrer-Policy'], 'no-referrer');
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.equal(f.routes.length, 8);
});

test('status establishes a secure scoped viewer cookie and exposes no secret or moderator session', async () => {
  const f = harness(); const res = await f.invoke('/account-link/status');
  assert.equal(res.body.success, true); assert.equal(res.body.configuration.ready, true);
  assert.match(res.headers['Set-Cookie'], /^__Host-qwert_viewer_link=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=1800; Secure$/);
  assert.match(res.body.csrfToken, /^[a-f0-9]{64}$/);
  assert.equal(res.body.twitch, null); assert.equal(res.body.discord, null);
  assert.doesNotMatch(JSON.stringify(res.body), /access_token|refresh_token|client_secret|test-twitch-secret|sqwert_mod_session/);
});

test('public mutation requires same-origin JSON, the viewer cookie, and its CSRF proof', async () => {
  const f = harness(); await f.invoke('/account-link/status');
  const good = { origin: 'https://bot.example', 'content-type': 'application/json', cookie: f.cookie(), 'x-csrf-token': f.csrf() };
  for (const headers of [
    { ...good, origin: 'https://evil.example' }, { ...good, origin: 'null' },
    { ...good, origin: 'https://bot.example.evil.example' }, { ...good, origin: undefined },
    { ...good, 'sec-fetch-site': 'cross-site' }, { ...good, 'content-type': 'text/plain' },
    { ...good, cookie: '' }, { ...good, 'x-csrf-token': '' }, { ...good, 'x-csrf-token': '0'.repeat(64) }
  ]) {
    const res = await f.invoke('/account-link/start/:provider', { params: { provider: 'twitch' }, headers });
    assert.ok([400, 401, 403].includes(res.statusCode)); assert.equal(res.body.success, false);
  }
  assert.equal(f.fetches.length, 0);
  const allowed = await f.invoke('/account-link/start/:provider', { params: { provider: 'twitch' },
    headers: { ...good, origin: undefined, referer: 'https://bot.example/link-accounts' } });
  assert.equal(allowed.statusCode, 200); assert.match(allowed.body.authorizationUrl, /^https:\/\/id\.twitch\.tv\/oauth2\/authorize\?/);
});

test('duplicate viewer cookies and a moderator cookie cannot authenticate the public linking flow', async () => {
  const f = harness(); await f.invoke('/account-link/status');
  for (const cookie of [`${f.cookie()}; ${f.cookie()}`, 'sqwert_mod_session=mod-session']) {
    const res = await f.invoke('/account-link/start/:provider', { params: { provider: 'twitch' },
      headers: { origin: 'https://bot.example', 'content-type': 'application/json', cookie, 'x-csrf-token': f.csrf() } });
    assert.equal(res.statusCode, 401);
  }
});

test('public inputs reject identity, actor, and redirect injection rather than accepting caller assertions', async () => {
  const f = harness(); await f.invoke('/account-link/status');
  for (const body of [[], null, { twitch: { id: '12345' } }, { discordId: '123456789012345678' },
    { redirect_uri: 'https://evil.example' }, { actor: 'moderator' }]) {
    const res = await f.invoke('/account-link/start/:provider', { params: { provider: 'twitch' }, body });
    assert.equal(res.statusCode, 400); assert.equal(res.body.code, 'request_invalid');
  }
  assert.equal((await f.invoke('/account-link/start/:provider', { params: { provider: 'attacker' } })).statusCode, 400);
  const res = await f.invoke('/account-link/confirm', { body: { confirmed: true, reviewToken: 'a'.repeat(64), twitchId: '12345' } });
  assert.equal(res.statusCode, 400); assert.equal(res.body.code, 'request_invalid');
  assert.equal((await f.service.listLinks()).length, 0);
});

test('DB or runtime unavailability blocks all durable public actions including GET callbacks and session creation', async () => {
  for (const unavailable of ['database', 'runtime']) {
    const f = harness(); if (unavailable === 'database') f.setConnected(false); else f.setActive(false);
    assert.equal((await f.invoke('/account-link/status')).statusCode, 503);
    assert.equal((await f.invoke('/account-link/start/:provider', { params: { provider: 'twitch' } })).statusCode, 503);
    const callback = await f.invoke('/auth/viewer/twitch/callback', { query: { state: 'x', code: 'secret-code' } });
    assert.equal(callback.location, '/link-accounts?link_error=unavailable'); assert.equal(callback.statusCode, 303);
    assert.equal(f.db.rows.size, 0); assert.equal(f.fetches.length, 0);
  }
});

test('provider callbacks only redirect to fixed local paths and never reflect provider messages or codes', async () => {
  const f = harness(); await f.invoke('/account-link/status');
  const start = await f.invoke('/account-link/start/:provider', { params: { provider: 'twitch' } });
  const state = new URL(start.body.authorizationUrl).searchParams.get('state');
  const response = await f.invoke('/auth/viewer/twitch/callback', { query: { state, error: 'denied-secret',
    error_description: '<script>secret</script>', next: 'https://evil.example' } });
  assert.equal(response.location, '/link-accounts?link_error=denied');
  assert.doesNotMatch(JSON.stringify(response), /denied-secret|<script>|evil\.example/);
  const invalid = await f.invoke('/auth/viewer/discord/callback', { query: { state: ['one', 'two'], code: 'secret-code' } });
  assert.equal(invalid.location, '/link-accounts?link_error=state_invalid');
});

test('complete public route flow requires a reviewed pair and cannot inject lifecycle or identity fields', async () => {
  const f = harness(); await f.invoke('/account-link/status');
  for (const provider of ['twitch', 'discord']) {
    const started = await f.invoke('/account-link/start/:provider', { params: { provider } });
    const state = new URL(started.body.authorizationUrl).searchParams.get('state');
    const callback = await f.invoke(`/auth/viewer/${provider}/callback`, { query: { state, code: 'test-code',
      ...(provider === 'discord' ? { iss: 'https://discord.com' } : {}) } });
    assert.equal(callback.location, `/link-accounts?linked_provider=${provider}`);
  }
  const status = await f.invoke('/account-link/status');
  for (const body of [{}, { confirmed: false, reviewToken: status.body.reviewToken },
    { confirmed: true }, { confirmed: true, reviewToken: status.body.reviewToken, booster: true }]) {
    assert.equal((await f.invoke('/account-link/confirm', { body })).statusCode, 400);
  }
  const linked = await f.invoke('/account-link/confirm', { body: { confirmed: true, reviewToken: status.body.reviewToken } });
  assert.equal(linked.body.success, true); assert.equal(linked.body.link.status, 'active');
  assert.match(linked.body.message, /linking alone does not assign VIP/);
  assert.equal((await f.invoke('/account-link/unlink', { body: { linkId: linked.body.link.id } })).statusCode, 400);
  const unlinked = await f.invoke('/account-link/unlink', { body: { confirmed: true, linkId: linked.body.link.id } });
  assert.equal(unlinked.body.link.status, 'unlinked'); assert.equal((await f.service.listLinks({ includeRetired: true })).length, 1);
});

test('logout expires only the viewer session cookie and does not remove the persisted link', async () => {
  const f = harness(); const link = await f.service.saveManualLink(f.users); await f.invoke('/account-link/status');
  const res = await f.invoke('/account-link/logout');
  assert.equal(res.body.success, true); assert.match(res.headers['Set-Cookie'], /Max-Age=0; Secure$/);
  assert.equal((await f.service.getLinkById(link.id)).status, 'active');
});

test('unexpected database errors return a generic message without leaking private record details', async () => {
  const f = harness();
  f.db.findOne = async () => { throw new Error('mongodb://secret-host access_token=private'); };
  const res = await f.invoke('/account-link/status', { headers: { cookie: `${f.service.cookieName}=${'a'.repeat(64)}` } });
  assert.equal(res.statusCode, 503); assert.equal(res.body.code, 'unavailable');
  assert.doesNotMatch(JSON.stringify(res.body), /secret-host|access_token|private/);
});


test('callback failures keep public errors generic and log only safe stage and status fields', async () => {
  const f = harness(); await f.invoke('/account-link/status');
  const start = await f.invoke('/account-link/start/:provider', { params: { provider: 'twitch' } });
  const state = new URL(start.body.authorizationUrl).searchParams.get('state');
  f.overrides['https://id.twitch.tv/oauth2/token'] = () => f.response({ message: 'provider-private-body' }, 400);
  const result = await f.invoke('/auth/viewer/twitch/callback', { query: { state, code: 'sensitive-authorization-code' } });
  assert.equal(result.location, '/link-accounts?link_error=identity_invalid');
  assert.deepEqual(f.warnings, ['[Viewer OAuth] provider=twitch stage=token_exchange reason=http_error error=identity_invalid http=400']);
  assert.doesNotMatch(JSON.stringify(f.warnings), /provider-private-body|sensitive-authorization-code|test-twitch-secret/);
});
