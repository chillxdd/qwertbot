'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createViewerLinkService, STATE_MS, SESSION_MS, IDENTITY_MS } = require('../services/viewerLinks');
const { fixture } = require('./viewerLinkFixtures');

test('viewer linking initializes durable unique active identities without expiring link history', async () => {
  const f = fixture(); await f.service.initialize();
  const unique = f.db.indexes.filter((index) => index.options.unique);
  assert.equal(unique.length, 2);
  assert.deepEqual(unique.map((index) => index.options.partialFilterExpression),
    [{ kind: 'viewer_link', status: 'active' }, { kind: 'viewer_link', status: 'active' }]);
  assert.ok(unique.some((index) => index.keys.twitchId === 1)); assert.ok(unique.some((index) => index.keys.discordId === 1));
  const link = await f.service.saveManualLink(f.users);
  const row = [...f.db.rows.values()].find((value) => value.id === link.id);
  assert.equal(row.purgeAt, undefined); assert.equal(row.status, 'active');
});

test('readiness is explicit, uses trusted HTTPS origin, and never exposes client secrets', async () => {
  for (const publicBaseUrl of ['https://bot.example/path', 'https://user:pass@bot.example', 'https://bot.example?x=1', 'http://external.example']) {
    const f = fixture({ serviceOptions: { publicBaseUrl } });
    assert.equal(f.service.configuration().ready, false);
  }
  const f = fixture({ serviceOptions: { discordClientSecret: '' } });
  assert.equal(f.service.configuration().twitchReady, true); assert.equal(f.service.configuration().discordReady, false);
  const token = await f.browser(); const state = await f.service.status(token);
  assert.equal(state.configuration.ready, false); assert.equal(state.twitch, null);
  assert.doesNotMatch(JSON.stringify(state), /test-twitch-secret|test-discord-secret/);
  await assert.rejects(f.service.startOAuth(token, 'discord'), { code: 'configuration_missing' });
  assert.equal(f.fetches.length, 0);
});

test('sessions and OAuth states store only hashed bearer values and request minimal scopes with PKCE', async () => {
  const f = fixture(); const token = await f.browser();
  const before = await f.service.status(token);
  assert.match(before.csrfToken, /^[a-f0-9]{64}$/); assert.notEqual(before.csrfToken, token);
  await assert.rejects(f.service.validateCsrf(token, token), { code: 'csrf_invalid' });
  await f.service.validateCsrf(token, before.csrfToken);
  for (const provider of ['twitch', 'discord']) {
    const url = new URL((await f.service.startOAuth(token, provider)).authorizationUrl);
    assert.equal(url.searchParams.get('scope'), provider === 'discord' ? 'identify' : '');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.match(url.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.equal(url.searchParams.get('redirect_uri'), `https://bot.example/auth/viewer/${provider}/callback`);
    assert.ok(!JSON.stringify([...f.db.rows.values()]).includes(url.searchParams.get('state')));
  }
  assert.ok(!JSON.stringify([...f.db.rows.values()]).includes(token));
  assert.equal(f.service.cookieName, '__Host-qwert_viewer_link'); assert.equal(f.service.secureCookie, true);
});

test('OAuth verification survives a service restart and provider tokens never enter durable records', async () => {
  const f = fixture(); const token = await f.browser();
  const url = new URL((await f.service.startOAuth(token, 'twitch')).authorizationUrl);
  const restarted = createViewerLinkService(f.baseOptions);
  await restarted.completeOAuth(token, 'twitch', { state: url.searchParams.get('state'), code: 'test-code' });
  await f.connect(token, 'discord', restarted);
  const linked = await f.confirm(token, restarted);
  assert.equal(linked.twitchId, '12345'); assert.equal(linked.discordId, '123456789012345678');
  assert.equal((await restarted.getLinkByTwitch('12345')).id, linked.id);
  const stored = JSON.stringify([...f.db.rows.values()]);
  assert.doesNotMatch(stored, /test-twitch-access|test-discord-access|test-unused-refresh|test-twitch-secret|test-discord-secret|test-code/);
  for (const request of f.fetches) { assert.equal(request.request.redirect, 'error'); assert.equal(request.request.maxResponseBytes, 65536); }
});

test('wrong browser or provider cannot consume a valid state; completed state cannot replay', async () => {
  const f = fixture(); const token = await f.browser(); const stranger = await f.browser();
  const url = new URL((await f.service.startOAuth(token, 'twitch')).authorizationUrl);
  const query = { state: url.searchParams.get('state'), code: 'test-code' };
  await assert.rejects(f.service.completeOAuth(stranger, 'twitch', query), { code: 'state_invalid' });
  await assert.rejects(f.service.completeOAuth(token, 'discord', { ...query, iss: 'https://discord.com' }), { code: 'state_invalid' });
  assert.equal(f.fetches.length, 0);
  await f.service.completeOAuth(token, 'twitch', query);
  assert.equal(f.fetches.length, 3);
  await assert.rejects(f.service.completeOAuth(token, 'twitch', query), { code: 'state_invalid' });
  assert.equal(f.fetches.length, 3);
});

test('new OAuth attempt supersedes the old attempt and expired states are rejected before provider calls', async () => {
  const f = fixture(); const token = await f.browser();
  const first = new URL((await f.service.startOAuth(token, 'twitch')).authorizationUrl).searchParams.get('state');
  const second = new URL((await f.service.startOAuth(token, 'twitch')).authorizationUrl).searchParams.get('state');
  await assert.rejects(f.service.completeOAuth(token, 'twitch', { state: first, code: 'test-code' }), { code: 'state_invalid' });
  f.advance(STATE_MS + 1);
  await assert.rejects(f.service.completeOAuth(token, 'twitch', { state: second, code: 'test-code' }), { code: 'state_invalid' });
  assert.equal(f.fetches.length, 0);
});

test('denial, issuer mismatch, and malformed callback fields never make token requests', async () => {
  for (const patch of [{ error: 'attacker-controlled-secret' }, { iss: 'https://evil.example' }, { iss: undefined }, { code: ['code'] }]) {
    const f = fixture(); const token = await f.browser();
    const state = new URL((await f.service.startOAuth(token, 'discord')).authorizationUrl).searchParams.get('state');
    await assert.rejects(f.service.completeOAuth(token, 'discord', { state, code: 'test-code', iss: 'https://discord.com', ...patch }),
      (error) => !error.message.includes('attacker-controlled-secret'));
    assert.equal(f.fetches.length, 0);
  }
});

test('Twitch token client, authenticated user, and expiry are independently verified', async () => {
  for (const validation of [
    { client_id: 'wrong-client', user_id: '12345', login: 'viewer', scopes: [], expires_in: 3600 },
    { client_id: 'test_twitch_client', user_id: '999', login: 'viewer', scopes: [], expires_in: 3600 },
    { client_id: 'test_twitch_client', user_id: '12345', login: 'viewer', scopes: [], expires_in: 0 },
    { client_id: 'test_twitch_client', user_id: null, login: null, scopes: [], expires_in: 3600 }
  ]) {
    const f = fixture(); const token = await f.browser();
    f.overrides['https://id.twitch.tv/oauth2/validate'] = () => f.response(validation);
    await assert.rejects(f.connect(token, 'twitch'), { code: 'identity_invalid' });
    assert.equal((await f.service.status(token)).twitch, null);
  }
});

test('Discord application, identify permission, expiry, and user identity must all agree', async () => {
  for (const patch of [{ application: { id: '111111111111111111' } }, { scopes: [] },
    { expires: '2000-01-01' }, { user: { id: '999999999999999999', username: 'other' } },
    { user: { id: '123456789012345678', username: 'viewer', bot: true } }]) {
    const f = fixture(); const token = await f.browser();
    f.overrides['https://discord.com/api/v10/oauth2/@me'] = () => f.response({ application: { id: f.baseOptions.discordClientId },
      scopes: ['identify'], expires: new Date(f.now() + 3600000).toISOString(), user: f.users.discord, ...patch });
    await assert.rejects(f.connect(token, 'discord'), { code: 'identity_invalid' });
    assert.equal((await f.service.status(token)).discord, null);
  }
});

test('provider failures and malformed token responses expose only safe errors', async () => {
  for (const handler of [() => { throw new Error('access_token=secret-leak'); },
    () => ({ ok: false, status: 500, json: async () => ({ error: 'secret-leak' }) }),
    () => ({ ok: true, status: 200, json: async () => ({ access_token: 'secret-leak', token_type: 'bad' }) })]) {
    const f = fixture(); const token = await f.browser();
    f.overrides['https://id.twitch.tv/oauth2/token'] = handler;
    await assert.rejects(f.connect(token, 'twitch'), (error) => !error.message.includes('secret-leak'));
  }
});

test('confirmation needs two fresh identities and the exact reviewed pair; repeated confirmation is idempotent', async () => {
  const f = fixture(); const token = await f.browser(); await f.connect(token, 'twitch');
  await assert.rejects(f.service.confirm(token, { confirmed: true, reviewToken: 'a'.repeat(64) }), { code: 'session_expired' });
  await f.connect(token, 'discord');
  const state = await f.service.status(token);
  await assert.rejects(f.service.confirm(token, { confirmed: false, reviewToken: state.reviewToken }), { code: 'stale_review' });
  const link = await f.service.confirm(token, { confirmed: true, reviewToken: state.reviewToken });
  assert.equal((await f.service.confirm(token, { confirmed: true, reviewToken: state.reviewToken })).id, link.id);
  assert.equal((await f.service.listLinks()).length, 1);
  assert.equal(f.changes.length, 1);
  assert.equal((await f.service.status(token)).link.id, link.id);
});

test('an OAuth account switch invalidates a previous review token', async () => {
  const f = fixture(); const token = await f.browser(); await f.connectBoth(token);
  const old = (await f.service.status(token)).reviewToken;
  f.users.discord = { id: '223456789012345678', username: 'another', displayName: 'Another' };
  await f.connect(token, 'discord');
  await assert.rejects(f.service.confirm(token, { confirmed: true, reviewToken: old }), { code: 'stale_review' });
  assert.equal((await f.service.listLinks()).length, 0);
});

test('expired identity proofs and sessions cannot confirm or unlink accounts', async () => {
  const f = fixture(); const token = await f.browser(); await f.connectBoth(token);
  const reviewToken = (await f.service.status(token)).reviewToken;
  f.advance(IDENTITY_MS + 1);
  assert.equal((await f.service.status(token)).twitch, null);
  await assert.rejects(f.service.confirm(token, { confirmed: true, reviewToken }), { code: 'session_expired' });
  f.advance(SESSION_MS);
  await assert.rejects(f.service.startOAuth(token, 'twitch'), { code: 'session_expired' });
});

test('one-to-one identity conflicts never overwrite active links, including concurrent manual inserts', async () => {
  const f = fixture();
  const otherDiscord = { id: '223456789012345678', username: 'other', displayName: 'Other' };
  const results = await Promise.allSettled([
    f.service.saveManualLink(f.users), f.service.saveManualLink({ twitch: f.users.twitch, discord: otherDiscord })
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.code, 'link_conflict');
  const active = (await f.service.listLinks())[0];
  await assert.rejects(f.service.saveManualLink({ twitch: { id: '777', login: 'other', displayName: 'Other' },
    discord: active.discord }), { code: 'link_conflict' });
  assert.equal((await f.service.listLinks()).length, 1);
});

test('unlink keeps both old identities and revision for cleanup; relinking creates a distinct mapping', async () => {
  const f = fixture(); const first = await f.service.saveManualLink(f.users);
  const retired = await f.service.unlinkLink(first.id);
  assert.equal(retired.status, 'unlinked'); assert.equal(retired.revision, 2); assert.equal(retired.revisionId, first.revisionId);
  assert.equal((await f.service.unlinkLink(first.id)).revision, 2);
  assert.equal(await f.service.getLinkByTwitch(first.twitchId), null);
  const next = await f.service.saveManualLink(f.users);
  assert.notEqual(next.id, first.id); assert.notEqual(next.revisionId, first.revisionId);
  const all = await f.service.listLinks({ includeRetired: true });
  assert.equal(all.length, 2); assert.equal(all.find((row) => row.id === first.id).discordId, first.discordId);
});

test('a freshly verified linked identity can unlink its exact mapping, while another viewer cannot', async () => {
  const f = fixture(); const linked = await f.service.saveManualLink(f.users); const token = await f.browser();
  f.users.twitch = { id: '777', login: 'other', displayName: 'Other' };
  await f.connect(token, 'twitch');
  await assert.rejects(f.service.unlink(token, { confirmed: true, linkId: linked.id }), { code: 'link_forbidden' });
  await f.connect(token, 'discord');
  assert.equal((await f.service.status(token)).link.id, linked.id);
  const retired = await f.service.unlink(token, { confirmed: true, linkId: linked.id });
  assert.equal(retired.status, 'unlinked');
  assert.equal((await f.service.unlink(token, { confirmed: true, linkId: linked.id })).id, linked.id);
  const state = await f.service.status(token); assert.equal(state.twitch, null); assert.equal(state.discord, null);
});

test('a lost confirmation response can be recovered, but replay cannot recreate an unlinked mapping', async () => {
  const f = fixture(); const token = await f.browser(); await f.connectBoth(token);
  const reviewToken = (await f.service.status(token)).reviewToken;
  const original = f.db.insertOne; let failed = false;
  f.db.insertOne = async (row, options) => {
    const result = await original(row, options);
    if (row.kind === 'viewer_link' && !failed) { failed = true; throw new Error('lost Mongo acknowledgment'); }
    return result;
  };
  await assert.rejects(f.service.confirm(token, { confirmed: true, reviewToken }), /lost Mongo/);
  const recovered = await f.service.confirm(token, { confirmed: true, reviewToken });
  assert.equal((await f.service.listLinks()).length, 1);
  await f.service.unlinkLink(recovered.id);
  await assert.rejects(f.service.confirm(token, { confirmed: true, reviewToken }), { code: 'stale_review' });
  assert.equal((await f.service.listLinks()).length, 0);
});

test('an uncommitted confirmation is not blindly retried after a crash; a fresh review can proceed', async () => {
  const f = fixture(); const token = await f.browser(); await f.connectBoth(token);
  const reviewToken = (await f.service.status(token)).reviewToken;
  const original = f.db.insertOne;
  f.db.insertOne = async (row, options) => { if (row.kind === 'viewer_link') throw new Error('stopped before insert'); return original(row, options); };
  await assert.rejects(f.service.confirm(token, { confirmed: true, reviewToken }), /stopped/);
  f.db.insertOne = original;
  await assert.rejects(f.service.confirm(token, { confirmed: true, reviewToken }), { code: 'stale_review' });
  assert.equal((await f.service.listLinks()).length, 0);
  assert.equal((await f.confirm(token)).status, 'active');
});

test('logout closes the browser session, rejects pending OAuth, and preserves saved account links', async () => {
  const f = fixture(); const token = await f.browser(); await f.connectBoth(token); const link = await f.confirm(token);
  const state = new URL((await f.service.startOAuth(token, 'discord')).authorizationUrl).searchParams.get('state');
  await f.service.logout(token);
  await assert.rejects(f.service.completeOAuth(token, 'discord', { state, code: 'test-code', iss: 'https://discord.com' }), { code: 'session_expired' });
  assert.equal((await f.service.getLinkById(link.id)).status, 'active');
  assert.equal((await f.service.status(token)).csrfToken, null);
});

test('link worker notification failure does not undo a durable link or turn it into a false failure', async () => {
  const f = fixture({ serviceOptions: { onLinkChanged: async () => { throw new Error('worker busy'); } } });
  const saved = await f.service.saveManualLink(f.users);
  assert.equal(saved.status, 'active');
  assert.equal((await f.service.unlinkLink(saved.id)).status, 'unlinked');
});

test('a callback completing after logout cannot restore the browser identity', async () => {
  const f = fixture(); const token = await f.browser();
  let entered; let release;
  const waiting = new Promise((resolve) => { entered = resolve; });
  f.overrides['https://api.twitch.tv/helix/users'] = async () => {
    entered(); await new Promise((resolve) => { release = resolve; });
    return f.response({ data: [{ id: '12345', login: 'viewer', display_name: 'Viewer' }] });
  };
  const callback = f.connect(token, 'twitch');
  await waiting; await f.service.logout(token); release();
  await assert.rejects(callback, { code: 'state_invalid' });
  assert.equal((await f.service.status(token)).twitch, null);
});

test('a callback completing after a newer connection attempt cannot overwrite the new attempt', async () => {
  const f = fixture(); const token = await f.browser();
  let entered; let release;
  const waiting = new Promise((resolve) => { entered = resolve; });
  f.overrides['https://api.twitch.tv/helix/users'] = async () => {
    entered(); await new Promise((resolve) => { release = resolve; });
    return f.response({ data: [{ id: '12345', login: 'viewer', display_name: 'Viewer' }] });
  };
  const old = f.connect(token, 'twitch');
  await waiting;
  const newer = new URL((await f.service.startOAuth(token, 'twitch')).authorizationUrl).searchParams.get('state');
  release(); await assert.rejects(old, { code: 'state_invalid' });
  assert.equal((await f.service.status(token)).twitch, null);
  delete f.overrides['https://api.twitch.tv/helix/users'];
  await f.service.completeOAuth(token, 'twitch', { state: newer, code: 'new-code' });
  assert.equal((await f.service.status(token)).twitch.id, '12345');
});

test('runtime ownership lost during OAuth prevents durable identity assignment', async () => {
  let owned = true;
  const f = fixture({ serviceOptions: { assertMutation: async () => { if (!owned) throw new Error('standby'); } } });
  const token = await f.browser();
  f.overrides['https://api.twitch.tv/helix/users'] = async () => {
    owned = false; return f.response({ data: [{ id: '12345', login: 'viewer', display_name: 'Viewer' }] });
  };
  await assert.rejects(f.connect(token, 'twitch'), /standby/);
  assert.equal((await f.service.status(token)).twitch, null);
});

test('the status page flags two independently linked identities without exposing either as the chosen pair', async () => {
  const f = fixture(); const token = await f.browser();
  await f.service.saveManualLink({ twitch: f.users.twitch,
    discord: { id: '223456789012345678', username: 'other', displayName: 'Other' } });
  await f.service.saveManualLink({ twitch: { id: '777', login: 'other', displayName: 'Other' }, discord: f.users.discord });
  await f.connectBoth(token);
  const result = await f.service.status(token);
  assert.equal(result.conflict, true); assert.equal(result.link, null);
  await assert.rejects(f.confirm(token), { code: 'link_conflict' });
  assert.equal((await f.service.listLinks()).length, 2);
});

test('scope-free Twitch viewer tokens can omit scopes or return null without weakening identity verification', async () => {
  for (const scopes of [undefined, null, []]) {
    const f = fixture(); const token = await f.browser();
    f.overrides['https://id.twitch.tv/oauth2/validate'] = () => f.response({ client_id: f.baseOptions.twitchClientId,
      user_id: f.users.twitch.id, login: f.users.twitch.login, expires_in: 3600, ...(scopes === undefined ? {} : { scopes }) });
    const user = await f.connect(token, 'twitch');
    assert.equal(user.id, f.users.twitch.id);
    assert.equal((await f.service.status(token)).twitch.id, f.users.twitch.id);
    assert.ok(f.fetches.some((request) => request.url.endsWith('/helix/users')));
  }
});

test('a scope-free app token or mismatched user is still rejected', async () => {
  for (const patch of [{ user_id: undefined, login: undefined }, { user_id: '99999' }, { client_id: 'other-client' }, { expires_in: 0 }, { scopes: 'invalid' }, { scopes: [123] }]) {
    const f = fixture(); const token = await f.browser();
    f.overrides['https://id.twitch.tv/oauth2/validate'] = () => f.response({ client_id: f.baseOptions.twitchClientId,
      user_id: f.users.twitch.id, login: f.users.twitch.login, expires_in: 3600, scopes: null, ...patch });
    await assert.rejects(f.connect(token, 'twitch'), { code: 'identity_invalid' });
    assert.equal((await f.service.status(token)).twitch, null);
  }
});

test('failed OAuth requests identify the stage and HTTP status without exposing response bodies or credentials', async () => {
  for (const [url, stage] of [['https://id.twitch.tv/oauth2/token', 'token_exchange'], ['https://id.twitch.tv/oauth2/validate', 'token_validation'], ['https://api.twitch.tv/helix/users', 'account_lookup']]) {
    const f = fixture(); const token = await f.browser();
    f.overrides[url] = () => f.response({ error: 'private-provider-response', access_token: 'private-token' }, 401);
    await assert.rejects(f.connect(token, 'twitch'), (error) => {
      assert.deepEqual(error.oauthDiagnostic, { stage, reason: 'http_error', httpStatus: 401 });
      assert.doesNotMatch(JSON.stringify(error) + error.message, /private-provider-response|private-token|test-twitch-secret/);
      return true;
    });
  }
});
