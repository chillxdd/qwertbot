'use strict';

const { fetchWithTimeout } = require('./httpClient');

const API = 'https://discord.com/api/v10';
const SNOWFLAKE = /^\d{16,22}$/;
function failure(message, code = 'DISCORD_UNAVAILABLE', extra = {}) {
  return Object.assign(new Error(message), { code, status: 503, ...extra });
}
function snowflake(value, label = 'Discord ID') {
  if (typeof value !== 'string' || !SNOWFLAKE.test(value)) {
    throw failure(`${label} must be a numeric Discord ID.`, 'BOOSTER_VALIDATION_ERROR', { status: 400 });
  }
  return value;
}
function memberIdentity(member, expectedId) {
  if (!member || !member.user || typeof member.user.id !== 'string' || !SNOWFLAKE.test(member.user.id) ||
    (expectedId && member.user.id !== expectedId) || !Array.isArray(member.roles) ||
    member.roles.some((role) => typeof role !== 'string' || !SNOWFLAKE.test(role))) {
    throw failure('Discord returned incomplete member information. VIP status was left unchanged.');
  }
  if (Object.hasOwn(member, 'premium_since') && member.premium_since !== null &&
    (typeof member.premium_since !== 'string' || !Number.isFinite(Date.parse(member.premium_since)))) {
    throw failure('Discord returned an invalid boosting status. VIP status was left unchanged.');
  }
  return {
    id: member.user.id,
    username: typeof member.user.username === 'string' ? member.user.username.slice(0, 100) : member.user.id,
    displayName: typeof member.user.global_name === 'string' ? member.user.global_name.slice(0, 100) : '',
    bot: member.user.bot === true,
    roles: member.roles,
    premiumSince: member.premium_since,
    hasPremiumSince: Object.hasOwn(member, 'premium_since')
  };
}

// Only Discord's tagged Booster role counts. A custom role with the same name
// cannot confer VIP. The separate `managed` flag describes integrations; the
// documented Booster identity is the premium_subscriber tag, present as null.
function boosterRoleIds(roles) {
  if (!Array.isArray(roles) || roles.some((role) => !role || typeof role.id !== 'string' || !SNOWFLAKE.test(role.id) ||
    (role.tags && Object.hasOwn(role.tags, 'premium_subscriber') && role.tags.premium_subscriber !== null))) {
    throw failure('Discord returned incomplete server roles. VIP status was left unchanged.');
  }
  return roles.filter((role) => role.tags &&
    Object.hasOwn(role.tags, 'premium_subscriber')).map((role) => role.id);
}
function boostingStatus(member, roleIds) {
  if (!member) return false;
  if (member.bot) return false;
  if (member.hasPremiumSince && member.premiumSince !== null) return true;
  if (Array.isArray(roleIds) && roleIds.some((id) => member.roles.includes(id))) return true;
  if (member.hasPremiumSince && member.premiumSince === null) return false;
  if (Array.isArray(roleIds) && roleIds.length) return false;
  // An optional field omitted from a partial payload is not proof that a
  // viewer stopped boosting, especially while a guild has no cached roles.
  return null;
}

function createDiscordMemberApi({ token = process.env.DISCORD_BOT_TOKEN,
  fetchImpl = fetchWithTimeout, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  getExternalRetryAfter = () => 0, onRateLimit = () => {} } = {}) {
  const botToken = typeof token === 'string' ? token.trim() : '';
  let blockedUntil = 0;
  let lastRequestAt = 0;
  let tail = Promise.resolve();
  const ready = () => Boolean(botToken);
  function retryAfter() { return Math.max(0, blockedUntil - now(), Number(getExternalRetryAfter()) || 0); }
  async function request(path, { memberId = '' } = {}) {
    const work = tail.catch(() => {}).then(async () => {
      if (!botToken) throw failure('Configure DISCORD_BOT_TOKEN before enabling Booster VIP.', 'DISCORD_NOT_CONFIGURED');
      const wait = retryAfter();
      if (wait > 0) throw failure('Discord is rate limited. Verification will retry after its cooldown.', 'DISCORD_RATE_LIMITED', { retryAfterMs: wait });
      const spacing = 125 - (now() - lastRequestAt);
      if (spacing > 0) await sleep(spacing);
      lastRequestAt = now();
      let response;
      try {
        response = await fetchImpl(`${API}${path}`, { method: 'GET', redirect: 'error',
          headers: { Authorization: `Bot ${botToken}` }, timeoutMs: 10000, maxResponseBytes: 4 * 1024 * 1024 });
      } catch (_) { throw failure('Discord could not be reached. Existing VIP benefits were left unchanged.'); }
      let payload;
      try { payload = await response.json(); }
      catch (_) {
        if (response.status === 429) payload = null;
        else throw failure('Discord returned an unreadable response. Existing VIP benefits were left unchanged.');
      }
      if (response.status === 429) {
        const seconds = [payload?.retry_after, response.headers?.get?.('retry-after'), response.headers?.get?.('x-ratelimit-reset-after')]
          .map(Number).filter((value) => Number.isFinite(value) && value >= 0);
        const waitMs = Math.max(1000, ...seconds.map((value) => Math.ceil(value * 1000))) + 250;
        blockedUntil = Math.max(blockedUntil, now() + waitMs);
        onRateLimit({ retryAfterMs: waitMs, global: payload?.global === true || response.headers?.get?.('x-ratelimit-global') === 'true' });
        throw failure('Discord is rate limited. Verification will retry after its cooldown.', 'DISCORD_RATE_LIMITED', { retryAfterMs: waitMs });
      }
      if (response.status === 404 && memberId && payload?.code === 10007) return null;
      if (!response.ok) {
        const code = response.status === 401 ? 'DISCORD_BAD_TOKEN' : response.status === 403 ? 'DISCORD_ACCESS_DENIED'
          : response.status === 404 ? 'DISCORD_GUILD_UNAVAILABLE' : 'DISCORD_UNAVAILABLE';
        const message = response.status === 401 ? 'The Discord bot token was rejected. Check Diagnostics and reconnect the bot.'
          : response.status === 403 ? 'Discord denied access. Check bot membership and Server Members Intent.'
          : response.status === 404 ? 'The configured Discord server is unavailable to this bot.'
          : 'Discord verification failed. Existing VIP benefits were left unchanged.';
        throw failure(message, code);
      }
      if (response.headers?.get?.('x-ratelimit-remaining') === '0') {
        const reset = Number(response.headers.get('x-ratelimit-reset-after'));
        if (Number.isFinite(reset) && reset > 0) blockedUntil = Math.max(blockedUntil, now() + Math.ceil(reset * 1000) + 250);
      }
      return payload;
    });
    tail = work.catch(() => {});
    return work;
  }
  return {
    ready, retryAfter,
    async getGuild(guildId) {
      snowflake(guildId, 'Discord Server ID');
      const data = await request(`/guilds/${guildId}`);
      if (!data || data.id !== guildId || typeof data.name !== 'string') throw failure('Discord returned an unexpected server.');
      return { id: data.id, name: data.name.slice(0, 100) };
    },
    async getRoles(guildId) {
      snowflake(guildId, 'Discord Server ID');
      return boosterRoleIds(await request(`/guilds/${guildId}/roles`));
    },
    async getMember(guildId, userId) {
      snowflake(guildId, 'Discord Server ID'); snowflake(userId, 'Discord Member ID');
      const raw = await request(`/guilds/${guildId}/members/${userId}`, { memberId: userId });
      return raw === null ? null : memberIdentity(raw, userId);
    },
    async listMembersPage(guildId, { after = '', limit = 1000 } = {}) {
      snowflake(guildId, 'Discord Server ID');
      if (after) snowflake(after, 'Discord page cursor');
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw failure('Invalid Discord member page size.', 'BOOSTER_VALIDATION_ERROR', { status: 400 });
      const query = new URLSearchParams({ limit: String(limit), ...(after ? { after } : {}) });
      const data = await request(`/guilds/${guildId}/members?${query}`);
      if (!Array.isArray(data) || data.length > limit) throw failure('Discord returned an invalid member page.');
      return data.map((member) => memberIdentity(member));
    }
  };
}

module.exports = { createDiscordMemberApi, boostingStatus, boosterRoleIds, memberIdentity, snowflake };
