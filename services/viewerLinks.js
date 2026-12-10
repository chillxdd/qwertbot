'use strict';

const { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { collection, WRITE_OPTIONS, isDuplicate } = require('./reliability/store');
const context = require('./reliability/context');
const { fetchWithTimeout } = require('./httpClient');

const SESSION_MS = 30 * 60 * 1000;
const IDENTITY_MS = 15 * 60 * 1000;
const STATE_MS = 10 * 60 * 1000;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const LINK_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const PROVIDERS = Object.freeze(['twitch', 'discord']);
const CALLBACK_PATHS = Object.freeze({ twitch: '/auth/viewer/twitch/callback', discord: '/auth/viewer/discord/callback' });

function problem(code, message, status = 400) { return Object.assign(new Error(message), { code, status }); }
// Diagnostic fields are fixed labels and numeric HTTP statuses only. Never attach
// the provider's response body, OAuth code, token, user identity or credentials.
function oauthProblem(stage, reason, code, message, status = 400, httpStatus = null) {
  return Object.assign(problem(code, message, status), { oauthDiagnostic: { stage, reason, httpStatus } });
}
function identityAt(stage, provider, raw) {
  try { return identity(provider, raw); }
  catch (_) { throw oauthProblem(stage, 'invalid_identity', 'identity_invalid', 'The provider did not return a valid account identity.'); }
}
function hash(value) { return createHash('sha256').update(String(value)).digest('hex'); }
function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length > 512 || b.length > 512) return false;
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function time(value) { const result = new Date(value || 0).getTime(); return Number.isFinite(result) ? result : 0; }
function text(value, limit = 100) { return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, limit) : ''; }
function identity(provider, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw problem('identity_invalid', 'The provider did not return a valid account identity.');
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!(provider === 'discord' ? /^\d{16,22}$/ : /^\d{1,25}$/).test(id)) throw problem('identity_invalid', 'The provider did not return a valid account ID.');
  if (provider === 'twitch') {
    const login = text(raw.login, 25).toLowerCase();
    if (!/^[a-z0-9_]{1,25}$/.test(login)) throw problem('identity_invalid', 'Twitch did not return a valid account name.');
    return { id, login, displayName: text(raw.displayName ?? raw.display_name, 100) || login };
  }
  const username = text(raw.username, 100);
  if (!username || raw.bot === true || raw.system === true) throw problem('identity_invalid', 'Connect a personal Discord account.');
  return { id, username, displayName: text(raw.displayName ?? raw.global_name, 100) || username };
}
function publicLink(row) {
  if (!row) return null;
  return { id: row.id, revisionId: row.revisionId, revision: Number(row.revision || 1),
    channelName: row.channelName, twitchId: row.twitchId, discordId: row.discordId,
    twitch: identity('twitch', row.twitch), discord: identity('discord', row.discord),
    status: row.status, source: row.source, createdAt: row.createdAt, updatedAt: row.updatedAt,
    unlinkedAt: row.unlinkedAt || null };
}
function trustedBase(value) {
  try {
    const url = new URL(String(value || '').trim());
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password ||
      url.search || url.hash || !['', '/'].includes(url.pathname)) return null;
    return url;
  } catch (_) { return null; }
}

function createViewerLinkService({ channelName, publicBaseUrl = process.env.PUBLIC_BASE_URL,
  twitchClientId = process.env.TWITCH_CLIENT_ID, twitchClientSecret = process.env.TWITCH_CLIENT_SECRET,
  discordClientId = process.env.DISCORD_CLIENT_ID, discordClientSecret = process.env.DISCORD_CLIENT_SECRET,
  getCollection = collection, now = Date.now, fetchImpl = fetchWithTimeout,
  onLinkChanged = null, assertMutation = context.assertOperation } = {}) {
  const channel = text(channelName, 25).toLowerCase();
  if (!/^[a-z0-9_]{1,25}$/.test(channel)) throw new Error('Viewer account linking requires a configured Twitch channel.');
  const base = trustedBase(publicBaseUrl);
  const client = {
    twitch: { id: text(twitchClientId, 128), secret: typeof twitchClientSecret === 'string' ? twitchClientSecret.trim() : '' },
    discord: { id: text(discordClientId, 128), secret: typeof discordClientSecret === 'string' ? discordClientSecret.trim() : '' }
  };
  const secureCookie = base?.protocol === 'https:';
  const cookieName = secureCookie ? '__Host-qwert_viewer_link' : 'qwert_viewer_link';
  const idFor = (kind, value) => `viewer-link:${channel}:${kind}:${value}`;
  const sessionId = (token) => idFor('session', hash(token));
  const stateId = (token) => idFor('state', hash(token));
  const secretFor = (token, label) => createHmac('sha256', token).update(`${channel}:${label}`).digest('hex');
  const guard = async () => { await assertMutation(); };
  function configuration() {
    const twitchReady = Boolean(base && /^[A-Za-z0-9_-]{3,128}$/.test(client.twitch.id) && client.twitch.secret && client.twitch.secret.length <= 4096);
    const discordReady = Boolean(base && /^\d{16,22}$/.test(client.discord.id) && client.discord.secret && client.discord.secret.length <= 4096);
    return { ready: twitchReady && discordReady, twitchReady, discordReady,
      publicUrl: base ? `${base.origin}/link-accounts` : '',
      callbackUrls: base ? Object.fromEntries(PROVIDERS.map((provider) => [provider, `${base.origin}${CALLBACK_PATHS[provider]}`])) : {} };
  }
  async function initialize() {
    const db = getCollection();
    await db.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0, name: 'reliability_retention' });
    await db.createIndex({ kind: 1, channelName: 1, twitchId: 1 }, { name: 'viewer_link_active_twitch', unique: true,
      partialFilterExpression: { kind: 'viewer_link', status: 'active' } });
    await db.createIndex({ kind: 1, channelName: 1, discordId: 1 }, { name: 'viewer_link_active_discord', unique: true,
      partialFilterExpression: { kind: 'viewer_link', status: 'active' } });
    await db.createIndex({ kind: 1, channelName: 1, status: 1, createdAt: 1 }, { name: 'viewer_link_history' });
  }
  async function readSession(token) {
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
    return getCollection().findOne({ _id: sessionId(token), kind: 'viewer_link_session', channelName: channel,
      status: 'active', expiresAt: { $gt: new Date(now()) } }, { maxTimeMS: 5000 });
  }
  async function getSession(token, { create = false } = {}) {
    const existing = await readSession(token);
    if (existing) return { token, created: false, session: existing };
    if (!create) throw problem('session_expired', 'This account-link session expired. Refresh the page and connect again.', 401);
    if (!base) return { token: '', created: false, session: null };
    await guard();
    const freshToken = randomBytes(32).toString('hex');
    const session = { _id: sessionId(freshToken), kind: 'viewer_link_session', channelName: channel, status: 'active',
      createdAt: new Date(now()), expiresAt: new Date(now() + SESSION_MS), purgeAt: new Date(now() + SESSION_MS),
      reviewVersion: randomUUID(), twitch: null, discord: null, pending: {} };
    await getCollection().insertOne(session, WRITE_OPTIONS);
    return { token: freshToken, created: true, session };
  }
  function freshIdentity(session, provider) {
    const value = session?.[provider];
    if (!value || time(value.verifiedAt) < now() - IDENTITY_MS || time(value.verifiedAt) > now() + 5000) return null;
    return identity(provider, value);
  }
  async function getLinkById(id) {
    if (typeof id !== 'string' || !LINK_ID_PATTERN.test(id)) return null;
    return publicLink(await getCollection().findOne({ _id: idFor('link', id), kind: 'viewer_link', channelName: channel }, { maxTimeMS: 5000 }));
  }
  async function getLinkByTwitch(id) {
    if (typeof id !== 'string' || !/^\d{1,25}$/.test(id)) return null;
    return publicLink(await getCollection().findOne({ kind: 'viewer_link', channelName: channel, twitchId: id, status: 'active' }, { maxTimeMS: 5000 }));
  }
  async function getLinkByDiscord(id) {
    if (typeof id !== 'string' || !/^\d{16,22}$/.test(id)) return null;
    return publicLink(await getCollection().findOne({ kind: 'viewer_link', channelName: channel, discordId: id, status: 'active' }, { maxTimeMS: 5000 }));
  }
  async function listLinks({ includeRetired = false } = {}) {
    const rows = await getCollection().find({ kind: 'viewer_link', channelName: channel,
      ...(includeRetired ? {} : { status: 'active' }) }, { maxTimeMS: 5000 }).sort({ createdAt: 1, _id: 1 }).limit(10001).toArray();
    if (rows.length > 10000) throw problem('unavailable', 'Account-link history requires pagination before it can be reconciled safely.', 503);
    return rows.map(publicLink);
  }
  async function status(token) {
    const session = await readSession(token);
    const twitch = freshIdentity(session, 'twitch'); const discord = freshIdentity(session, 'discord');
    const [byTwitch, byDiscord] = await Promise.all([twitch ? getLinkByTwitch(twitch.id) : null, discord ? getLinkByDiscord(discord.id) : null]);
    const conflict = Boolean(byTwitch && byDiscord && byTwitch.id !== byDiscord.id);
    return { configuration: configuration(), csrfToken: session ? secretFor(token, 'csrf') : null,
      reviewToken: session && twitch && discord ? secretFor(token, `review:${session.reviewVersion}`) : null,
      twitch, discord, link: conflict ? null : byTwitch || byDiscord || null, conflict,
      message: conflict ? 'These accounts belong to different existing links. Unlink the old mapping before linking a different pair.' : '',
      sessionExpiresAt: session?.expiresAt || null };
  }
  async function validateCsrf(token, supplied) {
    const session = await readSession(token);
    if (!session) throw problem('session_expired', 'This account-link session expired. Refresh the page and connect again.', 401);
    if (!TOKEN_PATTERN.test(String(supplied || '')) || !same(supplied, secretFor(token, 'csrf'))) {
      throw problem('csrf_invalid', 'Refresh the page before trying this action again.', 403);
    }
    return session;
  }
  function providerReady(provider) {
    if (!PROVIDERS.includes(provider)) throw problem('provider_invalid', 'Choose Twitch or Discord.');
    if (!configuration()[`${provider}Ready`]) throw problem('configuration_missing', 'Account linking is not configured for this provider yet.', 503);
  }
  async function startOAuth(token, provider) {
    providerReady(provider);
    const session = await readSession(token);
    if (!session) throw problem('session_expired', 'Refresh the page before connecting an account.', 401);
    const rawState = randomBytes(32).toString('hex');
    const codeVerifier = randomBytes(32).toString('base64url');
    const redirectUri = configuration().callbackUrls[provider];
    await guard();
    await getCollection().insertOne({ _id: stateId(rawState), kind: 'viewer_link_state', channelName: channel,
      provider, sessionId: session._id, clientId: client[provider].id, redirectUri, codeVerifier,
      createdAt: new Date(now()), expiresAt: new Date(now() + STATE_MS), purgeAt: new Date(now() + STATE_MS) }, WRITE_OPTIONS);
    const updated = await getCollection().updateOne({ _id: session._id, status: 'active', expiresAt: { $gt: new Date(now()) } },
      { $set: { [`pending.${provider}`]: stateId(rawState), [provider]: null, reviewVersion: randomUUID() } }, WRITE_OPTIONS);
    if (updated.matchedCount !== 1) throw problem('session_expired', 'Refresh the page before connecting an account.', 401);
    const params = new URLSearchParams({ client_id: client[provider].id, redirect_uri: redirectUri, response_type: 'code',
      scope: provider === 'discord' ? 'identify' : '', state: rawState,
      code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'), code_challenge_method: 'S256',
      ...(provider === 'twitch' ? { force_verify: 'true' } : { prompt: 'consent' }) });
    return { authorizationUrl: `${provider === 'twitch' ? 'https://id.twitch.tv/oauth2/authorize' : 'https://discord.com/oauth2/authorize'}?${params}` };
  }
  async function requestJson(stage, url, options = {}) {
    let response;
    try {
      response = await fetchImpl(url, { ...options, redirect: 'error', timeoutMs: 15000, maxResponseBytes: 65536 });
    } catch (_) { throw oauthProblem(stage, 'network_error', 'provider_unavailable', 'The identity provider could not be reached. Connect again in a moment.', 503); }
    const httpStatus = Number.isInteger(response?.status) && response.status >= 100 && response.status <= 599 ? response.status : null;
    if (!response?.ok) {
      const temporary = httpStatus === 429 || httpStatus >= 500;
      throw oauthProblem(stage, 'http_error', temporary ? 'provider_unavailable' : 'identity_invalid',
        temporary ? 'The identity provider is temporarily unavailable. Connect again in a moment.' : 'The identity provider could not verify this account. Connect again.',
        temporary ? 503 : 400, httpStatus);
    }
    try {
      const value = await response.json();
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('shape');
      return value;
    } catch (_) { throw oauthProblem(stage, 'invalid_json', 'identity_invalid', 'The identity provider returned an invalid response. Connect again.', 400, httpStatus); }
  }
  async function verifiedIdentity(provider, code, state) {
    const form = new URLSearchParams({ client_id: client[provider].id, client_secret: client[provider].secret,
      grant_type: 'authorization_code', code, redirect_uri: state.redirectUri, code_verifier: state.codeVerifier });
    const result = await requestJson('token_exchange', provider === 'twitch' ? 'https://id.twitch.tv/oauth2/token' : 'https://discord.com/api/oauth2/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    // Tokens exist only in this invocation. They are never written to session,
    // account-link, broadcaster, or bot OAuth records, nor returned to the UI.
    const token = typeof result.access_token === 'string' ? result.access_token : '';
    if (!token || token.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(token) ||
      String(result.token_type || '').toLowerCase() !== 'bearer' || !Number.isFinite(Number(result.expires_in)) || !(Number(result.expires_in) > 0)) {
      throw oauthProblem('token_exchange', 'invalid_token', 'identity_invalid', 'The identity provider did not return a valid user authorization.');
    }
    if (provider === 'twitch') {
      const validation = await requestJson('token_validation', 'https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${token}` } });
      if (validation.client_id !== client.twitch.id) {
        throw oauthProblem('token_validation', 'client_mismatch', 'identity_invalid', 'Twitch authorization did not match this application.');
      }
      if (!Number.isFinite(Number(validation.expires_in)) || !(Number(validation.expires_in) > 0)) {
        throw oauthProblem('token_validation', 'invalid_expiry', 'identity_invalid', 'Twitch authorization has an invalid expiry.');
      }
      // Viewer linking requests no Twitch scopes. A null or omitted scope list
      // cannot invalidate an otherwise verified user token. Still reject bad
      // non-empty shapes, and require the authenticated user ID and login below.
      if (validation.scopes != null && (!Array.isArray(validation.scopes) || !validation.scopes.every((scope) => typeof scope === 'string'))) {
        throw oauthProblem('token_validation', 'invalid_scopes', 'identity_invalid', 'Twitch returned an invalid scope list.');
      }
      const validated = identityAt('token_validation', 'twitch', { id: validation.user_id, login: validation.login });
      const data = await requestJson('account_lookup', 'https://api.twitch.tv/helix/users', { headers: { Authorization: `Bearer ${token}`, 'Client-Id': client.twitch.id } });
      if (!Array.isArray(data.data) || data.data.length !== 1) throw oauthProblem('account_lookup', 'invalid_identity', 'identity_invalid', 'Twitch did not return one authenticated viewer.');
      const user = identityAt('account_lookup', 'twitch', data.data[0]);
      if (user.id !== validated.id || user.login !== validated.login) throw oauthProblem('account_lookup', 'identity_mismatch', 'identity_invalid', 'Twitch identity verification did not match.');
      return user;
    }
    const authorization = await requestJson('token_validation', 'https://discord.com/api/v10/oauth2/@me', { headers: { Authorization: `Bearer ${token}` } });
    if (authorization.application?.id !== client.discord.id) {
      throw oauthProblem('token_validation', 'client_mismatch', 'identity_invalid', 'Discord authorization did not match this application.');
    }
    if (!Array.isArray(authorization.scopes) || !authorization.scopes.includes('identify')) {
      throw oauthProblem('token_validation', 'invalid_scopes', 'identity_invalid', 'Discord did not grant the identify permission.');
    }
    if (time(authorization.expires) <= now()) {
      throw oauthProblem('token_validation', 'invalid_expiry', 'identity_invalid', 'Discord authorization has an invalid expiry.');
    }
    const authorizedUser = identityAt('token_validation', 'discord', authorization.user);
    const user = identityAt('account_lookup', 'discord', await requestJson('account_lookup', 'https://discord.com/api/v10/users/@me', { headers: { Authorization: `Bearer ${token}` } }));
    if (user.id !== authorizedUser.id) throw oauthProblem('account_lookup', 'identity_mismatch', 'identity_invalid', 'Discord identity verification did not match.');
    return user;
  }
  async function completeOAuth(token, provider, query = {}) {
    providerReady(provider);
    const session = await readSession(token);
    if (!session) throw problem('session_expired', 'This account-link session expired. Start again.', 401);
    if (typeof query.state !== 'string' || !TOKEN_PATTERN.test(query.state)) throw problem('state_invalid', 'The account connection request is invalid or expired.');
    await guard();
    const state = await getCollection().findOneAndDelete({ _id: stateId(query.state), kind: 'viewer_link_state', channelName: channel,
      provider, sessionId: session._id, expiresAt: { $gt: new Date(now()) } }, { ...WRITE_OPTIONS, includeResultMetadata: false });
    if (!state || state.clientId !== client[provider].id || state.redirectUri !== configuration().callbackUrls[provider] ||
      session.pending?.[provider] !== state._id) throw problem('state_invalid', 'The account connection request is invalid, expired, or already used.');
    if (query.error !== undefined) throw problem('denied', 'Account connection was canceled.');
    if (provider === 'discord' && query.iss !== 'https://discord.com') throw oauthProblem('callback', 'issuer_mismatch', 'identity_invalid', 'Discord authorization came from an unexpected issuer.');
    if (provider === 'twitch' && query.iss !== undefined && query.iss !== 'https://id.twitch.tv/oauth2') throw oauthProblem('callback', 'issuer_mismatch', 'identity_invalid', 'Twitch authorization came from an unexpected issuer.');
    if (typeof query.code !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(query.code)) throw oauthProblem('callback', 'invalid_code', 'identity_invalid', 'The authorization code is missing or invalid.');
    const user = await verifiedIdentity(provider, query.code, state);
    await guard();
    const updated = await getCollection().updateOne({ _id: session._id, status: 'active', expiresAt: { $gt: new Date(now()) },
      [`pending.${provider}`]: state._id }, { $set: { [provider]: { ...user, verifiedAt: new Date(now()) }, reviewVersion: randomUUID() },
      $unset: { [`pending.${provider}`]: '' } }, WRITE_OPTIONS);
    if (updated.matchedCount !== 1) throw problem('state_invalid', 'This browser started a newer connection or signed out. Connect again.');
    return user;
  }
  async function notify(row) {
    if (typeof onLinkChanged !== 'function') return;
    // The durable record is authoritative; a failed wakeup must not undo it or
    // claim the saved link failed. The reconciliation worker also polls history.
    try { await onLinkChanged(publicLink(row)); } catch (_) {}
  }
  async function createLink(twitch, discord, { source, actor, confirmationKey = '' } = {}) {
    const [byTwitch, byDiscord] = await Promise.all([getLinkByTwitch(twitch.id), getLinkByDiscord(discord.id)]);
    if (byTwitch || byDiscord) {
      if (byTwitch && byTwitch.id === byDiscord?.id && byTwitch.twitchId === twitch.id && byTwitch.discordId === discord.id) return byTwitch;
      throw problem('link_conflict', 'One of these accounts is already linked to another account. Unlink that mapping first; existing VIP cleanup will remain tracked.', 409);
    }
    const id = randomUUID();
    const row = { _id: idFor('link', id), kind: 'viewer_link', channelName: channel, id,
      revisionId: randomUUID(), revision: 1, status: 'active', source, twitchId: twitch.id, discordId: discord.id,
      twitch, discord, actor: text(actor, 100), confirmationKey,
      createdAt: new Date(now()), updatedAt: new Date(now()), unlinkedAt: null };
    await guard();
    try { await getCollection().insertOne(row, WRITE_OPTIONS); }
    catch (error) {
      if (!isDuplicate(error)) throw error;
      const existing = await getLinkByTwitch(twitch.id);
      if (existing?.discordId === discord.id) return existing;
      throw problem('link_conflict', 'One of these accounts was linked elsewhere. Refresh the page and review the existing mapping.', 409);
    }
    await notify(row);
    return publicLink(row);
  }
  async function confirm(token, { confirmed, reviewToken } = {}) {
    if (confirmed !== true || typeof reviewToken !== 'string' || !TOKEN_PATTERN.test(reviewToken)) {
      throw problem('stale_review', 'Review both connected accounts and explicitly confirm this link.');
    }
    const session = await readSession(token);
    if (!session) throw problem('session_expired', 'Refresh the page and connect both accounts again.', 401);
    const confirmationKey = hash(`${session._id}:${reviewToken}`);
    if (session.lastConfirmationKey === confirmationKey) {
      const existing = session.lastConfirmedLinkId ? await getLinkById(session.lastConfirmedLinkId)
        : publicLink(await getCollection().findOne({ kind: 'viewer_link', channelName: channel, confirmationKey }, { maxTimeMS: 5000 }));
      if (existing?.status === 'active') return existing;
      // Never create on replay: a lost response followed by an explicit unlink
      // must not silently recreate a retired mapping.
      throw problem('stale_review', 'This confirmation was already used. Refresh and review the current accounts before trying again.', 409);
    }
    const twitch = freshIdentity(session, 'twitch'); const discord = freshIdentity(session, 'discord');
    if (!twitch || !discord) throw problem('session_expired', 'Connect both accounts again before confirming. Account verification lasts 15 minutes.', 401);
    if (!same(reviewToken, secretFor(token, `review:${session.reviewVersion}`))) throw problem('stale_review', 'The connected accounts changed. Refresh and review both accounts before confirming.', 409);
    await guard();
    const consumed = await getCollection().updateOne({ _id: session._id, status: 'active', reviewVersion: session.reviewVersion,
      expiresAt: { $gt: new Date(now()) }, 'twitch.verifiedAt': { $gte: new Date(now() - IDENTITY_MS) },
      'discord.verifiedAt': { $gte: new Date(now() - IDENTITY_MS) } },
    { $set: { reviewVersion: randomUUID(), lastConfirmationKey: confirmationKey, lastConfirmedLinkId: null } }, WRITE_OPTIONS);
    if (consumed.matchedCount !== 1) throw problem('stale_review', 'The connected accounts changed. Refresh and review them again.', 409);
    const link = await createLink(twitch, discord, { source: 'viewer', actor: 'verified_viewer', confirmationKey });
    await guard();
    await getCollection().updateOne({ _id: session._id, lastConfirmationKey: confirmationKey }, { $set: { lastConfirmedLinkId: link.id } }, WRITE_OPTIONS);
    return link;
  }
  async function saveManualLink(input = {}, { actor = 'authenticated_webui' } = {}) {
    return createLink(identity('twitch', input.twitch), identity('discord', input.discord), { source: 'manual', actor });
  }
  async function unlinkLink(id, { actor = 'authenticated_webui', reason = 'manual' } = {}) {
    if (typeof id !== 'string' || !LINK_ID_PATTERN.test(id)) throw problem('link_invalid', 'A valid account-link ID is required.');
    const row = await getCollection().findOne({ _id: idFor('link', id), kind: 'viewer_link', channelName: channel }, { maxTimeMS: 5000 });
    if (!row) throw problem('link_missing', 'This account link was not found.', 404);
    if (row.status === 'unlinked') return publicLink(row);
    await guard();
    await getCollection().updateOne({ _id: row._id, status: 'active' }, { $set: { status: 'unlinked', unlinkedAt: new Date(now()),
      updatedAt: new Date(now()), unlinkActor: text(actor, 100), unlinkReason: text(reason, 100) }, $inc: { revision: 1 } }, WRITE_OPTIONS);
    const updated = await getCollection().findOne({ _id: row._id }, { maxTimeMS: 5000 });
    await notify(updated);
    return publicLink(updated);
  }
  async function unlink(token, { confirmed, linkId } = {}) {
    if (confirmed !== true) throw problem('link_invalid', 'Explicit confirmation is required before unlinking accounts.');
    const session = await readSession(token);
    if (!session) throw problem('session_expired', 'Connect a linked account again before unlinking.', 401);
    const link = await getLinkById(linkId);
    if (!link) throw problem('link_missing', 'This account link was not found.', 404);
    if (link.status === 'unlinked' && session.lastUnlinkedLinkId === link.id) return link;
    const twitch = freshIdentity(session, 'twitch'); const discord = freshIdentity(session, 'discord');
    if (twitch?.id !== link.twitchId && discord?.id !== link.discordId) throw problem('link_forbidden', 'Connect one of the accounts in this link before unlinking it.', 403);
    const retired = await unlinkLink(link.id, { actor: 'verified_viewer', reason: 'viewer_unlinked' });
    await guard();
    await getCollection().updateOne({ _id: session._id, status: 'active' }, { $set: { twitch: null, discord: null, pending: {},
      reviewVersion: randomUUID(), lastUnlinkedLinkId: link.id } }, WRITE_OPTIONS);
    return retired;
  }
  async function logout(token) {
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return;
    await guard();
    await getCollection().updateOne({ _id: sessionId(token), kind: 'viewer_link_session', channelName: channel },
      { $set: { status: 'closed', twitch: null, discord: null, pending: {}, reviewVersion: randomUUID(), expiresAt: new Date(now()), purgeAt: new Date(now()) } }, WRITE_OPTIONS);
  }

  return { initialize, configuration, listLinks, getLinkByTwitch, getLinkByDiscord, getLinkById, saveManualLink, unlinkLink,
    getSession, status, validateCsrf, startOAuth, completeOAuth, confirm, unlink, logout,
    cookieName, secureCookie, publicOrigin: base?.origin || '', sessionLifetimeMs: SESSION_MS };
}

module.exports = { createViewerLinkService, CALLBACK_PATHS, SESSION_MS, IDENTITY_MS, STATE_MS };
