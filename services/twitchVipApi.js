'use strict';

// VIPs and channel-point rewards belong to the broadcaster. Never fall back to
// the bot token: moderator status does not grant these API permissions.
const API_ROOT = 'https://api.twitch.tv/helix/';
const REQUIRED_SCOPES = ['channel:manage:vips', 'channel:manage:redemptions'];
const READ_VIPS = ['channel:read:vips', 'channel:manage:vips'];
const READ_REWARDS = ['channel:read:redemptions', 'channel:manage:redemptions'];
const REWARD_FIELDS = ['title', 'prompt', 'cost', 'is_enabled', 'background_color',
  'is_max_per_stream_enabled', 'max_per_stream', 'is_max_per_user_per_stream_enabled',
  'max_per_user_per_stream', 'is_global_cooldown_enabled', 'global_cooldown_seconds'];

class TwitchVipApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'TwitchVipApiError';
    this.status = options.status || 502;
    this.httpStatus = this.status;
    this.code = options.code || 'TWITCH_VIP_API_ERROR';
    this.deliveryState = options.deliveryState || 'NOT_SENT';
    this.outcomeUnknown = this.deliveryState === 'UNKNOWN';
    this.retryable = options.retryable === true;
    this.retryAfterMs = Math.max(0, Number(options.retryAfterMs) || 0);
    this.reauthorizationRequired = options.reauthorizationRequired === true;
    this.cancelled = options.cancelled === true;
  }
}

function invalid(message) {
  return new TwitchVipApiError(message, { status: 400, code: 'VIP_VALIDATION_ERROR' });
}

function identifier(value, name, numeric = false) {
  const id = String(value || '').trim();
  if (!(numeric ? /^\d{1,25}$/ : /^[a-zA-Z0-9_-]{1,128}$/).test(id)) {
    throw invalid(`A valid ${name} is required.`);
  }
  return id;
}

function rewardBody(input, { creating = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Reward settings are required.');
  const body = {};
  for (const key of REWARD_FIELDS) if (Object.hasOwn(input, key)) body[key] = input[key];
  if (!creating && Object.hasOwn(input, 'is_paused')) body.is_paused = input.is_paused;
  if (creating || Object.hasOwn(body, 'title')) {
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 45) {
      throw invalid('Reward title must contain 1 to 45 characters.');
    }
    body.title = body.title.trim();
  }
  if (creating || Object.hasOwn(body, 'cost')) {
    if (!Number.isSafeInteger(body.cost) || body.cost < 1 || body.cost > 1000000000) {
      throw invalid('Reward cost must be a whole number from 1 to 1,000,000,000 points.');
    }
  }
  if (Object.hasOwn(body, 'prompt') && (typeof body.prompt !== 'string' || body.prompt.length > 200)) {
    throw invalid('Reward description must be at most 200 characters.');
  }
  if (Object.hasOwn(body, 'background_color') && body.background_color !== '' && !/^#[a-fA-F0-9]{6}$/.test(body.background_color)) {
    throw invalid('Reward color must be a six-digit hex color.');
  }
  for (const key of ['is_enabled', 'is_paused', 'is_max_per_stream_enabled', 'is_max_per_user_per_stream_enabled', 'is_global_cooldown_enabled']) {
    if (Object.hasOwn(body, key) && typeof body[key] !== 'boolean') throw invalid(`${key} must be true or false.`);
  }
  for (const key of ['max_per_stream', 'max_per_user_per_stream', 'global_cooldown_seconds']) {
    if (Object.hasOwn(body, key) && (!Number.isSafeInteger(body[key]) || body[key] < 1 || body[key] > 2147483647)) {
      throw invalid(`${key} must be a positive whole number.`);
    }
  }
  // A queued UNFULFILLED redemption can be refunded; an automatically fulfilled
  // redemption cannot. The redeemer's Twitch ID, never text input, receives VIP.
  body.should_redemptions_skip_request_queue = false;
  body.is_user_input_required = false;
  return body;
}

function retryDelay(response, nowMs) {
  const header = response?.headers?.get?.('Retry-After');
  let delay = 0;
  if (header != null && header !== '') {
    const seconds = Number(header);
    delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - nowMs;
  }
  const resetSeconds = Number(response?.headers?.get?.('Ratelimit-Reset'));
  if (Number.isFinite(resetSeconds) && resetSeconds > 0) delay = Math.max(delay, resetSeconds * 1000 - nowMs);
  return Math.max(1000, Number.isFinite(delay) ? delay : 0);
}

function responseError(response, operation, mutating, nowMs) {
  const status = Number(response.status) || 502;
  const options = { status, code: 'TWITCH_REQUEST_REJECTED', deliveryState: 'NOT_SENT' };
  let message = `Twitch rejected ${operation.replace(/_/g, ' ')} (HTTP ${status}).`;
  if (status === 401) {
    message = 'Twitch broadcaster authorization needs to be renewed in Diagnostics.';
    Object.assign(options, { code: 'TWITCH_AUTH_REQUIRED', reauthorizationRequired: true });
  } else if (status === 403) {
    message = operation === 'get_stream' ? 'Twitch denied stream status access. Reauthorize the configured broadcaster in Diagnostics.'
      : operation.includes('reward') || operation.includes('redemption')
      ? 'Twitch denied reward access. Channel Points require an eligible broadcaster, and only the app that created a reward can manage its requests.'
      : 'Twitch denied VIP access. Reauthorize the configured broadcaster in Diagnostics.';
    options.code = 'TWITCH_ACCESS_DENIED';
  } else if (status === 409 && operation === 'add_vip') {
    message = 'The channel has no available VIP slots.';
    options.code = 'TWITCH_VIP_SLOTS_FULL';
  } else if (status === 422 && operation === 'add_vip') {
    message = 'Twitch could not add VIP: this viewer is already a VIP or is a moderator.';
    options.code = 'TWITCH_VIP_INELIGIBLE';
  } else if (status === 422 && operation === 'remove_vip') {
    message = 'This viewer is no longer a VIP on Twitch.';
    options.code = 'TWITCH_NOT_VIP';
  } else if (status === 400 && operation === 'add_vip') {
    message = 'Twitch could not add VIP. The viewer may be banned or otherwise ineligible.';
    options.code = 'TWITCH_VIP_INELIGIBLE';
  } else if (status === 404) {
    message = operation === 'update_redemption'
      ? 'The reward request was not found among unfulfilled requests. Check its current Twitch status.'
      : 'The requested Twitch viewer, reward, or redemption could not be found.';
    options.code = 'TWITCH_NOT_FOUND';
  } else if (status === 429) {
    message = 'Twitch is rate limiting VIP or reward requests. The operation will need to wait before retrying.';
    Object.assign(options, { code: 'TWITCH_RATE_LIMITED', retryable: true,
      retryAfterMs: Math.max(operation === 'add_vip' || operation === 'remove_vip' ? 10000 : 1000,
        retryDelay(response, nowMs)) });
  } else if (status >= 500 || status === 408) {
    message = mutating
      ? 'Twitch did not confirm the change. Its current status must be checked before retrying.'
      : 'Twitch is temporarily unavailable. Try again shortly.';
    Object.assign(options, { code: 'TWITCH_UNAVAILABLE', retryable: true,
      deliveryState: mutating ? 'UNKNOWN' : 'NOT_SENT' });
  }
  return new TwitchVipApiError(message, options);
}

function createTwitchVipApi(options = {}) {
  // Dependencies are lazy so the adapter can be exercised without connecting to
  // MongoDB, acquiring real OAuth credentials, or making external requests.
  const getStoredAuth = options.getStoredAuth || (() => require('./twitchBroadcasterAuth').getStoredBroadcasterAuth());
  const refreshAuth = options.refreshAuth || (() => require('./twitchBroadcasterAuth').refreshBroadcasterToken());
  const fetchImpl = options.fetchImpl || ((...args) => require('./httpClient').fetchWithTimeout(...args));
  const assertOperation = options.assertOperation || (() => require('./reliability/context').assertOperation());
  const getBroadcasterId = options.getBroadcasterId || (() => '');
  const getClientId = options.getClientId || (() => String(process.env.TWITCH_CLIENT_ID || '').trim());
  const now = options.now || Date.now;

  async function authRecord(requiredAny = [], { refreshExpired = true } = {}) {
    const expectedId = String(await getBroadcasterId() || '').trim();
    let auth = await getStoredAuth();
    if (!expectedId || !auth?.accessToken || String(auth.twitchUserId || '') !== expectedId) {
      throw new TwitchVipApiError('Authorize the configured Twitch broadcaster in Diagnostics before managing VIPs or rewards.', {
        status: 401, code: 'TWITCH_AUTH_REQUIRED', reauthorizationRequired: true
      });
    }
    const check = (candidate) => {
      if (!candidate?.accessToken || String(candidate.twitchUserId || '') !== expectedId) {
        throw new TwitchVipApiError('The saved Twitch authorization does not match the configured broadcaster. Reauthorize in Diagnostics.', {
          status: 401, code: 'TWITCH_CHANNEL_MISMATCH', reauthorizationRequired: true
        });
      }
      if (requiredAny.length && !requiredAny.some((scope) => (candidate.scopes || []).includes(scope))) {
        throw new TwitchVipApiError(`The broadcaster must authorize ${requiredAny.join(' or ')} in Diagnostics.`, {
          status: 403, code: 'TWITCH_SCOPE_REQUIRED', reauthorizationRequired: true
        });
      }
      return candidate;
    };
    check(auth);
    const expiresAt = auth.expiresAt ? new Date(auth.expiresAt).getTime() : NaN;
    if (refreshExpired && Number.isFinite(expiresAt) && expiresAt <= now() + 60000 && auth.refreshToken) {
      auth = await refreshSafely();
    }
    return check(auth);
  }

  async function refreshSafely() {
    try { return await refreshAuth(); }
    catch (error) {
      const needsAuth = error.reauthorizationRequired === true || [400, 401, 403].includes(Number(error.status));
      throw new TwitchVipApiError(needsAuth
        ? 'Twitch broadcaster authorization needs to be renewed in Diagnostics.'
        : 'Could not refresh Twitch broadcaster authorization. Try again shortly.', {
        status: needsAuth ? 401 : 503, code: needsAuth ? 'TWITCH_AUTH_REQUIRED' : 'TWITCH_AUTH_UNAVAILABLE',
        reauthorizationRequired: needsAuth, retryable: !needsAuth,
        cancelled: error.cancelled === true
      });
    }
  }

  async function getAuthorizationStatus() {
    let auth = null;
    let expectedId = '';
    try { expectedId = String(await getBroadcasterId() || '').trim(); auth = await getStoredAuth(); }
    catch (_) {
      return { ready: false, authorized: false, stored: false, broadcasterId: '', username: '', scopes: [],
        missingScopes: [...REQUIRED_SCOPES], canManageVips: false, canManageRewards: false,
        error: 'Broadcaster authorization could not be loaded.' };
    }
    const stored = Boolean(auth?.accessToken);
    const authorized = Boolean(stored && expectedId && String(auth.twitchUserId || '') === expectedId);
    const scopes = Array.isArray(auth?.scopes) ? auth.scopes.filter((scope) => typeof scope === 'string') : [];
    const missingScopes = REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope));
    const ready = authorized && !missingScopes.length && Boolean(getClientId());
    return { ready, authorized, stored, broadcasterId: expectedId, username: String(auth?.username || ''), scopes,
      missingScopes, canManageVips: authorized && scopes.includes('channel:manage:vips'),
      canManageRewards: authorized && scopes.includes('channel:manage:redemptions'),
      error: ready ? '' : (!authorized ? 'Authorize the configured broadcaster in Diagnostics.'
        : missingScopes.length ? `Reauthorize the broadcaster in Diagnostics to add ${missingScopes.join(', ')}.`
          : 'TWITCH_CLIENT_ID is not configured.') };
  }

  function unconfirmed(operation, mutating, cause, detail = '') {
    return new TwitchVipApiError(mutating
      ? `Twitch did not confirm ${operation.replace(/_/g, ' ')}. Check the current status before retrying.`
      : operation === 'get_stream' && detail
        ? `Could not verify the Twitch stream: ${detail}. Try again shortly.`
        : 'Could not read the Twitch response. Try again shortly.', {
      status: 502, code: 'TWITCH_RESPONSE_UNCONFIRMED', retryable: cause?.cancelled !== true,
      deliveryState: mutating && cause?.deliveryState !== 'NOT_SENT' ? 'UNKNOWN' : 'NOT_SENT',
      cancelled: cause?.cancelled === true
    });
  }

  async function request({ path, operation, method = 'GET', query = {}, body, scopes = [], includeBroadcaster = true,
    noContent = false, expectedBroadcasterId = '', expectedStatus = null }) {
    const clientId = getClientId();
    if (!clientId) throw new TwitchVipApiError('TWITCH_CLIENT_ID is not configured.', { status: 503, code: 'TWITCH_CONFIG_REQUIRED' });
    let auth = await authRecord(scopes);
    const mutating = !['GET', 'HEAD'].includes(method);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (expectedBroadcasterId && String(auth.twitchUserId) !== expectedBroadcasterId) {
        throw new TwitchVipApiError('The configured broadcaster changed during the stream check. Try again.', {
          status: 409, code: 'TWITCH_CHANNEL_MISMATCH', retryable: true
        });
      }
      const url = new URL(path, API_ROOT);
      if (includeBroadcaster) url.searchParams.set('broadcaster_id', identifier(auth.twitchUserId, 'broadcaster ID', true));
      for (const [key, value] of Object.entries(query)) {
        for (const item of (Array.isArray(value) ? value : [value])) {
          if (item !== undefined && item !== null && item !== '') url.searchParams.append(key, String(item));
        }
      }
      // Check runtime ownership immediately before every external mutation,
      // including a retry after a definite 401 response.
      if (mutating) {
        try { await assertOperation(); }
        catch (error) {
          if (!error.deliveryState) error.deliveryState = 'NOT_SENT';
          throw error;
        }
      }
      let response;
      try {
        response = await fetchImpl(url.toString(), { method,
          headers: { Authorization: `Bearer ${auth.accessToken}`, 'Client-Id': clientId,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      } catch (error) {
        throw unconfirmed(operation, mutating, error,
          error?.cancelled ? 'request canceled' : error?.timedOut ? 'request timed out' : 'network or response-read failure');
      }
      if (response.status === 401 && attempt === 0 && auth.refreshToken) {
        await refreshSafely();
        auth = await authRecord(scopes, { refreshExpired: false });
        continue;
      }
      if (!response.ok) throw responseError(response, operation, mutating, now());
      if (expectedStatus !== null && response.status !== expectedStatus) {
        throw unconfirmed(operation, mutating, undefined, `unexpected success status HTTP ${Number(response.status) || 0}`);
      }
      if (noContent) {
        if (response.status !== 204) throw unconfirmed(operation, mutating);
        return true;
      }
      let data;
      try { data = await response.json(); }
      catch (error) { throw unconfirmed(operation, mutating, error, 'invalid JSON response'); }
      if (!data || !Array.isArray(data.data)) throw unconfirmed(operation, mutating, undefined, 'missing or invalid data array');
      return data;
    }
    throw new TwitchVipApiError('Twitch broadcaster authorization needs to be renewed in Diagnostics.', {
      status: 401, code: 'TWITCH_AUTH_REQUIRED', reauthorizationRequired: true
    });
  }

  async function allPages(args) {
    const result = [];
    const visited = new Set();
    let after = '';
    // Do not silently return a truncated list: that could mistake an existing
    // VIP for a new grant. Twitch ordinarily ends with an empty final page.
    for (let page = 0; page < 1000; page += 1) {
      const body = await request({ ...args, query: { ...args.query, after } });
      result.push(...body.data);
      const cursor = body.pagination?.cursor;
      if (!body.data.length || !cursor) return result;
      if (typeof cursor !== 'string' || visited.has(cursor)) {
        throw new TwitchVipApiError('Twitch returned a repeated or invalid pagination cursor. The list could not be loaded completely.', {
          code: 'TWITCH_PAGINATION_ERROR', retryable: true
        });
      }
      visited.add(cursor); after = cursor;
    }
    throw new TwitchVipApiError('The Twitch list exceeded the pagination safety limit. No complete list was returned.', {
      code: 'TWITCH_PAGINATION_LIMIT', retryable: false
    });
  }

  async function listVips() {
    return allPages({ path: 'channels/vips', operation: 'list_vips', scopes: READ_VIPS, query: { first: 100 } });
  }
  async function getStream() {
    const owner = String(await getBroadcasterId() || '').trim();
    if (!/^\d{1,25}$/u.test(owner)) {
      throw new TwitchVipApiError('Authorize the configured broadcaster in Diagnostics before checking its stream session.', {
        status: 401, code: 'TWITCH_AUTH_REQUIRED', reauthorizationRequired: true
      });
    }
    // The broadcaster's own user token also includes streams excluded from
    // public discovery. An app-token fallback could falsely look offline.
    const body = await request({ path: 'streams', operation: 'get_stream', includeBroadcaster: false,
      query: { user_id: owner }, expectedBroadcasterId: owner, expectedStatus: 200 });
    if (String(await getBroadcasterId() || '') !== owner) {
      throw new TwitchVipApiError('The configured broadcaster changed during the stream check. Try again.', {
        status: 409, code: 'TWITCH_CHANNEL_MISMATCH', retryable: true
      });
    }
    // A cursor does not invalidate a verified live row for this broadcaster.
    // Do not page through it or infer offline from an empty, paginated result:
    // ambiguous data must not trigger session VIP removal.
    if (body.data.length > 1) throw unconfirmed('get_stream', false, undefined, 'multiple streams for one broadcaster');
    if (!body.data.length) {
      if (body.pagination?.cursor) throw unconfirmed('get_stream', false, undefined, 'empty stream list with a pagination cursor');
      return null;
    }
    const row = body.data[0];
    const timestamp = row?.started_at;
    const rfc3339 = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;
    const day = typeof timestamp === 'string' ? timestamp.slice(0, 10) : '';
    const calendarDay = new Date(`${day}T00:00:00.000Z`);
    if (!row || typeof row.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(row.id)) {
      throw unconfirmed('get_stream', false, undefined, 'missing or invalid stream ID');
    }
    if (row.user_id !== owner) throw unconfirmed('get_stream', false, undefined, 'broadcaster ID does not match');
    if (row.type !== 'live') throw unconfirmed('get_stream', false, undefined, 'unexpected stream type');
    if (typeof timestamp !== 'string' || !rfc3339.test(timestamp) ||
      !Number.isFinite(Date.parse(timestamp)) || !Number.isFinite(calendarDay.getTime()) || calendarDay.toISOString().slice(0, 10) !== day) {
      throw unconfirmed('get_stream', false, undefined, 'missing or invalid stream start time');
    }
    return row;
  }
  async function getVip(userId) {
    const id = identifier(userId, 'viewer ID', true);
    const body = await request({ path: 'channels/vips', operation: 'get_vip', scopes: READ_VIPS, query: { user_id: id } });
    if (body.data.some((row) => String(row?.user_id || '') !== id)) throw unconfirmed('get_vip', false);
    return body.data[0] || null;
  }
  async function addVip(userId) {
    return request({ path: 'channels/vips', operation: 'add_vip', method: 'POST', noContent: true,
      scopes: ['channel:manage:vips'], query: { user_id: identifier(userId, 'viewer ID', true) } });
  }
  async function removeVip(userId) {
    return request({ path: 'channels/vips', operation: 'remove_vip', method: 'DELETE', noContent: true,
      scopes: ['channel:manage:vips'], query: { user_id: identifier(userId, 'viewer ID', true) } });
  }
  async function resolveUser(username) {
    const login = String(username || '').trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{1,25}$/.test(login)) throw invalid('Enter a valid Twitch username.');
    const body = await request({ path: 'users', operation: 'resolve_user', query: { login }, includeBroadcaster: false });
    const user = body.data.find((row) => String(row?.login || '').toLowerCase() === login);
    if (!user?.id) throw new TwitchVipApiError('That Twitch username was not found.', { status: 404, code: 'TWITCH_USER_NOT_FOUND' });
    return user;
  }
  async function listRewards({ onlyManageable = true } = {}) {
    const body = await request({ path: 'channel_points/custom_rewards', operation: 'list_rewards', scopes: READ_REWARDS,
      query: { only_manageable_rewards: onlyManageable === true } });
    return body.data;
  }
  async function createReward(input) {
    const body = await request({ path: 'channel_points/custom_rewards', operation: 'create_reward', method: 'POST',
      scopes: ['channel:manage:redemptions'], body: rewardBody(input, { creating: true }) });
    const row = body.data[0];
    if (!row?.id || row.should_redemptions_skip_request_queue !== false) throw unconfirmed('create_reward', true);
    return row;
  }
  async function updateReward(rewardId, input) {
    const id = identifier(rewardId, 'reward ID');
    const body = await request({ path: 'channel_points/custom_rewards', operation: 'update_reward', method: 'PATCH',
      scopes: ['channel:manage:redemptions'], query: { id }, body: rewardBody(input) });
    const row = body.data.find((value) => String(value?.id || '') === id);
    if (!row || row.should_redemptions_skip_request_queue !== false) throw unconfirmed('update_reward', true);
    return row;
  }
  async function listRedemptions(rewardId, { status = 'UNFULFILLED', ids = [] } = {}) {
    const reward = identifier(rewardId, 'reward ID');
    if (!Array.isArray(ids) || ids.length > 50) throw invalid('Up to 50 redemption IDs may be requested.');
    if (!['UNFULFILLED', 'FULFILLED', 'CANCELED'].includes(status)) throw invalid('Invalid redemption status.');
    const args = { path: 'channel_points/custom_rewards/redemptions', operation: 'list_redemptions', scopes: READ_REWARDS,
      query: { reward_id: reward, ...(ids.length ? { id: ids.map((id) => identifier(id, 'redemption ID')) }
        : { status, first: 50, sort: 'OLDEST' }) } };
    return ids.length ? (await request(args)).data : allPages(args);
  }
  async function getRedemption(rewardId, redemptionId) {
    const id = identifier(redemptionId, 'redemption ID');
    const reward = identifier(rewardId, 'reward ID');
    const rows = await listRedemptions(reward, { ids: [id] });
    const row = rows.find((value) => String(value?.id || '') === id);
    if (!row) throw new TwitchVipApiError('The Twitch redemption could not be found.', { status: 404, code: 'TWITCH_NOT_FOUND' });
    if (String(row.reward?.id || '') !== reward || !['UNFULFILLED', 'FULFILLED', 'CANCELED'].includes(row.status)
      || (row.broadcaster_id != null
      && String(row.broadcaster_id) !== String(await getBroadcasterId() || ''))) {
      throw unconfirmed('get_redemption', false);
    }
    return row;
  }
  async function updateRedemption(rewardId, redemptionId, status) {
    const id = identifier(redemptionId, 'redemption ID');
    const reward = identifier(rewardId, 'reward ID');
    if (!['FULFILLED', 'CANCELED'].includes(status)) throw invalid('A redemption may only be fulfilled or canceled.');
    const body = await request({ path: 'channel_points/custom_rewards/redemptions', operation: 'update_redemption', method: 'PATCH',
      scopes: ['channel:manage:redemptions'], query: { reward_id: reward, id }, body: { status } });
    const row = body.data.find((value) => String(value?.id || '') === id && String(value?.reward?.id || '') === reward);
    if (!row || row.status !== status || (row.broadcaster_id != null
      && String(row.broadcaster_id) !== String(await getBroadcasterId() || ''))) {
      throw unconfirmed('update_redemption', true);
    }
    return row;
  }

  return { getAuthorizationStatus, getStream, listVips, getVip, addVip, removeVip, resolveUser,
    listRewards, createReward, updateReward, listRedemptions, getRedemption, updateRedemption };
}

module.exports = { createTwitchVipApi, TwitchVipApiError, REQUIRED_SCOPES };
