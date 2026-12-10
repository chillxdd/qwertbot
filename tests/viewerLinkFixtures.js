'use strict';

const { createViewerLinkService } = require('../services/viewerLinks');
const clone = (value) => value === undefined ? undefined : structuredClone(value);
const get = (value, path) => path.split('.').reduce((item, key) => item?.[key], value);
function set(value, path, target, remove = false) {
  const keys = path.split('.'); const leaf = keys.pop();
  let parent = value;
  for (const key of keys) parent = parent[key] && typeof parent[key] === 'object' ? parent[key] : (parent[key] = {});
  if (remove) delete parent[leaf]; else parent[leaf] = clone(target);
}
function matches(row, query) {
  return Object.entries(query).every(([key, expected]) => {
    const actual = get(row, key);
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      return Object.entries(expected).every(([operator, operand]) => operator === '$gt' ? actual > operand :
        operator === '$gte' ? actual >= operand : operator === '$in' ? operand.includes(actual) : actual === expected);
    }
    return actual instanceof Date && expected instanceof Date ? actual.getTime() === expected.getTime() : actual === expected;
  });
}
function memoryCollection() {
  const rows = new Map(); const indexes = [];
  function unique(row, excluding = '') {
    for (const other of rows.values()) {
      if (other._id === excluding) continue;
      if (other._id === row._id || (row.kind === 'viewer_link' && other.kind === 'viewer_link' && row.channelName === other.channelName &&
        row.status === 'active' && other.status === 'active' && (row.twitchId === other.twitchId || row.discordId === other.discordId))) {
        throw Object.assign(new Error('duplicate key'), { code: 11000 });
      }
    }
  }
  return {
    rows, indexes,
    async createIndex(keys, options) { indexes.push({ keys, options }); return options.name; },
    async insertOne(row) { unique(row); rows.set(row._id, clone(row)); return { insertedId: row._id }; },
    async findOne(query) { return clone([...rows.values()].find((row) => matches(row, query)) || null); },
    async findOneAndDelete(query) {
      const row = [...rows.values()].find((value) => matches(value, query));
      if (!row) return null;
      rows.delete(row._id); return clone(row);
    },
    async updateOne(query, update) {
      const existing = [...rows.values()].find((row) => matches(row, query));
      if (!existing) return { matchedCount: 0, modifiedCount: 0 };
      const row = clone(existing);
      for (const [key, value] of Object.entries(update.$set || {})) set(row, key, value);
      for (const key of Object.keys(update.$unset || {})) set(row, key, null, true);
      for (const [key, value] of Object.entries(update.$inc || {})) set(row, key, Number(get(row, key) || 0) + value);
      unique(row, row._id); rows.set(row._id, row);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    find(query) {
      let rowsOut = [...rows.values()].filter((row) => matches(row, query));
      const cursor = {
        sort(fields) { rowsOut.sort((a, b) => { for (const [key, direction] of Object.entries(fields)) {
          if (a[key] < b[key]) return -direction; if (a[key] > b[key]) return direction;
        } return 0; }); return cursor; },
        limit(number) { rowsOut = rowsOut.slice(0, number); return cursor; },
        async toArray() { return clone(rowsOut); }
      };
      return cursor;
    }
  };
}
function fixture(options = {}) {
  const db = options.db || memoryCollection();
  let currentTime = Date.parse('2026-12-10T12:00:00Z');
  const fetches = []; const changes = []; const overrides = {};
  const users = {
    twitch: { id: '12345', login: 'viewer', displayName: 'Viewer' },
    discord: { id: '123456789012345678', username: 'discordviewer', displayName: 'Discord Viewer' }
  };
  const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => clone(data) });
  const baseOptions = { channelName: 'generalqwert', publicBaseUrl: 'https://bot.example',
    twitchClientId: 'test_twitch_client', twitchClientSecret: 'test-twitch-secret',
    discordClientId: '987654321098765432', discordClientSecret: 'test-discord-secret',
    getCollection: () => db, now: () => currentTime, assertMutation: async () => {},
    onLinkChanged: async (link) => changes.push(clone(link)),
    fetchImpl: async (url, request) => {
      fetches.push({ url, request });
      if (overrides[url]) return overrides[url](url, request);
      if (url.endsWith('/oauth2/token')) return response({ access_token: url.includes('twitch') ? 'test-twitch-access' : 'test-discord-access',
        refresh_token: 'test-unused-refresh', token_type: 'bearer', expires_in: 3600, scope: url.includes('twitch') ? [] : 'identify' });
      if (url.endsWith('/validate')) return response({ client_id: baseOptions.twitchClientId,
        user_id: users.twitch.id, login: users.twitch.login, scopes: [], expires_in: 3600 });
      if (url.endsWith('/helix/users')) return response({ data: [{ id: users.twitch.id, login: users.twitch.login, display_name: users.twitch.displayName }] });
      if (url.endsWith('/oauth2/@me')) return response({ application: { id: baseOptions.discordClientId }, scopes: ['identify'],
        expires: new Date(currentTime + 3600000).toISOString(), user: { ...users.discord, global_name: users.discord.displayName } });
      if (url.endsWith('/users/@me')) return response({ ...users.discord, global_name: users.discord.displayName });
      throw new Error('Unexpected mock URL');
    }, ...options.serviceOptions };
  const service = createViewerLinkService(baseOptions);
  async function browser() { return (await service.getSession('', { create: true })).token; }
  async function connect(token, provider, targetService = service) {
    const start = await targetService.startOAuth(token, provider);
    const query = { state: new URL(start.authorizationUrl).searchParams.get('state'), code: 'test-code',
      ...(provider === 'discord' ? { iss: 'https://discord.com' } : {}) };
    return targetService.completeOAuth(token, provider, query);
  }
  async function connectBoth(token, targetService = service) { await connect(token, 'twitch', targetService); await connect(token, 'discord', targetService); }
  async function confirm(token, targetService = service) {
    return targetService.confirm(token, { confirmed: true, reviewToken: (await targetService.status(token)).reviewToken });
  }
  return { db, service, baseOptions, users, fetches, overrides, changes, response, browser, connect, connectBoth, confirm,
    now: () => currentTime, advance: (ms) => { currentTime += ms; } };
}

module.exports = { fixture, memoryCollection };
