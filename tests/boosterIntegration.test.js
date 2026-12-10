'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDiscordBotService } = require('../services/discordBot');
const { createDiscordMemberApi } = require('../services/discordMembers');
const { createDiscordBoosterVipManager } = require('../services/discordBoosterVips');
const { fixture: linkFixture } = require('./viewerLinkFixtures');

const GUILD = '111111111111111111';
const DISCORD = '123456789012345678';
const ROLE = '333333333333333333';
const clone = (value) => structuredClone(value);

async function fixture(t) {
  const links = linkFixture(); const viewerLinks = links.service;
  const link = await viewerLinks.saveManualLink(links.users);
  let currentTime = links.now();
  const rows = new Map(); const sources = new Map(); const calls = []; const sockets = [];
  const faults = {};
  let member = { user: { id: DISCORD, username: 'discordviewer', global_name: 'Discord Viewer' },
    roles: [ROLE], premium_since: new Date(currentTime - 1000).toISOString() };
  const store = {
    async initialize() {}, async get(kind, id) { return clone(rows.get(`${kind}:${id}`) || null); },
    async set(kind, id, value) { rows.set(`${kind}:${id}`, { ...rows.get(`${kind}:${id}`), ...clone(value), id }); return this.get(kind, id); },
    async insert(kind, id, value) { if (!rows.has(`${kind}:${id}`)) await this.set(kind, id, value); return this.get(kind, id); },
    async list(kind, query = {}, { limit = 1000 } = {}) { return [...rows.entries()]
      .filter(([key, row]) => key.startsWith(`${kind}:`) && Object.entries(query).every(([field, value]) => row[field] === value))
      .slice(0, limit).map(([, row]) => clone(row)); }
  };
  const reply = (data, status = 200) => ({ ok: status >= 200 && status < 300, status,
    headers: { get: () => null }, json: async () => clone(data) });
  const discordApi = createDiscordMemberApi({ token: 'mock-bot-token', now: () => currentTime,
    sleep: async (ms) => { currentTime += ms; }, fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith(`/guilds/${GUILD}`)) return reply({ id: GUILD, name: 'Community' });
      if (url.endsWith('/roles')) {
        if (faults.roles) throw new Error('Discord unavailable');
        return reply([{ id: ROLE, managed: true, tags: { premium_subscriber: null } }]);
      }
      if (url.includes('/members?')) return reply([]);
      if (url.endsWith(`/members/${DISCORD}`)) {
        if (faults.member) throw new Error('Discord unavailable');
        if (faults.onMember) await faults.onMember();
        return member ? reply(member) : reply({ code: 10007 }, 404);
      }
      throw new Error('Unexpected mocked Discord URL');
    } });
  class Socket {
    constructor() { this.readyState = 1; this.listeners = {}; sockets.push(this); }
    addEventListener(name, listener) { this.listeners[name] = listener; }
    send() {}
    close(code = 1000) { this.readyState = 3; this.listeners.close?.({ code, reason: '' }); }
    packet(value) { this.listeners.message?.({ data: JSON.stringify(value) }); }
  }
  const discordBot = createDiscordBotService({ token: 'mock-bot-token', WebSocketImpl: Socket, random: () => 0.5, now: () => currentTime });
  const vipManager = {
    async getSettings() { return { responses: { enabled: false } }; },
    async getBoosterEntitlements() { return clone([...sources.values()]); },
    async syncBoosterEntitlement(source) { sources.set(source.sourceId, { ...clone(source), active: source.eligible, state: 'active' }); },
    async getBoosterTransitions() { return []; }, async ackBoosterTransition() {}
  };
  const manager = createDiscordBoosterVipManager({ channelName: 'generalqwert', viewerLinks, discordApi, discordBot, vipManager,
    twitchApi: { async getVip() { return null; } }, getBroadcasterId: async () => '999',
    store, now: () => currentTime, withLock: async (_key, action) => action({ async assertOwned() {} }),
    operationContext: { async assertOperation() {}, runOperation: (action) => action(), detached: (action) => action() }, logger: { warn() {} } });
  t.after(async () => { await manager.stop(); discordBot.stopPresence(); discordBot.setMemberTracking(false); });
  await manager.updateSettings({ enabled: true, guildId: GUILD });
  await manager.start();
  sockets[0].packet({ op: 10, d: { heartbeat_interval: 45000 } });
  sockets[0].packet({ op: 0, t: 'READY', s: 1, d: { session_id: 'mock-session', user: { id: '444444444444444444', username: 'QwertBot' } } });
  await manager.cycle();
  async function event(type, data = {}) {
    sockets[sockets.length - 1].packet({ op: 0, t: type, s: 2, d: data });
    // The listener loads its configured guild before marking that member dirty.
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  }
  return { manager, viewerLinks, link, sources, calls, faults, event,
    setMember: (value) => { member = value; },
    inactive: () => { member = { ...member, roles: [], premium_since: null }; },
    active: () => { member = { ...member, roles: [ROLE], premium_since: new Date(currentTime - 1000).toISOString() }; },
    advance: (ms) => { currentTime += ms; } };
}

test('real Gateway member event wakes the reconciler before polling is due and ignores other guilds', async (t) => {
  const f = await fixture(t);
  assert.equal([...f.sources.values()][0].eligible, true);
  f.advance(1000); f.inactive();
  await f.event('GUILD_MEMBER_UPDATE', { guild_id: '999999999999999999', user: { id: DISCORD } });
  await f.manager.cycle();
  assert.equal([...f.sources.values()][0].eligible, true);
  await f.event('GUILD_MEMBER_UPDATE', { guild_id: GUILD, user: { id: DISCORD } });
  await f.manager.cycle();
  assert.equal([...f.sources.values()][0].eligible, false);
});

test('Gateway RESUMED causes fresh member reconciliation after missed events', async (t) => {
  const f = await fixture(t); f.advance(1000); f.inactive();
  await f.event('RESUMED', {}); await f.manager.cycle();
  assert.equal([...f.sources.values()][0].eligible, false);
});

test('fresh grant preflight refuses stale positive eligibility when Discord is unavailable or the boost ended', async (t) => {
  const f = await fixture(t); const source = clone([...f.sources.values()][0]);
  assert.equal(await f.manager.canGrant({ source }), true);
  f.faults.member = true;
  assert.equal(await f.manager.canGrant({ source }), false);
  assert.equal([...f.sources.values()][0].eligible, true);
  delete f.faults.member; f.inactive();
  assert.equal(await f.manager.canGrant({ source }), false);
  f.active(); assert.equal(await f.manager.canGrant({ source }), true);
});

test('a verified link retired while the fresh Discord check is in flight cannot authorize a new VIP', async (t) => {
  const f = await fixture(t); const source = clone([...f.sources.values()][0]);
  f.faults.onMember = () => f.viewerLinks.unlinkLink(f.link.id);
  assert.equal(await f.manager.canGrant({ source }), false);
  assert.equal((await f.viewerLinks.getLinkById(f.link.id)).status, 'unlinked');
  assert.equal((await f.viewerLinks.listLinks({ includeRetired: true })).length, 1);
});
