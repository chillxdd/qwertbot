'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDiscordBoosterVipManager, settingsPatch, NOTICE_LIFETIME_MS } = require('../services/discordBoosterVips');
const { DEFAULT_BOOSTER_RESPONSES, validateBoosterResponses, renderBoosterResponse } = require('../services/boosterResponses');

const clone = (value) => value == null ? value : structuredClone(value);
const GUILD = '111111111111111111';
const OTHER_GUILD = '222222222222222222';
const DISCORD = '333333333333333333';
const ROLE = '444444444444444444';
function fixture() {
  const clock = { value: Date.parse('2026-12-10T12:00:00Z') };
  const records = new Map(); const calls = []; const sources = new Map(); const transitions = [];
  const notices = []; const ledger = new Map(); const faults = {}; const badges = new Map();
  const store = { async initialize() {},
    async get(kind, id) { return clone(records.get(`${kind}:${id}`) || null); },
    async set(kind, id, value) { records.set(`${kind}:${id}`, { ...records.get(`${kind}:${id}`), ...clone(value), id }); return this.get(kind, id); },
    async insert(kind, id, value) { if (!records.has(`${kind}:${id}`)) await this.set(kind, id, value); return this.get(kind, id); },
    async list(kind, fields = {}, { limit = 1000 } = {}) {
      return [...records.entries()].filter(([key, row]) => key.startsWith(`${kind}:`) &&
        Object.entries(fields).every(([field, value]) => row[field] === value)).slice(0, limit).map(([, row]) => clone(row));
    }
  };
  const link = { id: 'link-1', revisionId: 'revision-1', revision: 1, status: 'active', twitchId: '123', discordId: DISCORD,
    twitch: { id: '123', login: 'viewer', displayName: 'Viewer' }, discord: { id: DISCORD, username: 'viewer.discord' } };
  const links = [link];
  const viewerLinks = { configuration: () => ({ ready: true, twitchReady: true, discordReady: true, publicUrl: 'https://bot.example/link-accounts' }),
    async listLinks({ includeRetired = false } = {}) { return clone(links.filter((row) => includeRetired || row.status === 'active')); },
    async getLinkById(id) { return clone(links.find((row) => row.id === id) || null); },
    async getLinkByTwitch(id) { return clone(links.find((row) => row.twitchId === id && row.status === 'active') || null); },
    async getLinkByDiscord(id) { return clone(links.find((row) => row.discordId === id && row.status === 'active') || null); },
    async saveManualLink(value) { calls.push(['saveManualLink', clone(value)]); return { discordId: value.discord.id }; },
    async unlinkLink(id) { links.find((row) => row.id === id).status = 'unlinked'; calls.push(['unlink', id]); }
  };
  const members = new Map([[DISCORD, { id: DISCORD, username: 'viewer.discord', displayName: 'Discord Viewer', bot: false,
    roles: [ROLE], premiumSince: new Date(clock.value - 10000).toISOString(), hasPremiumSince: true }]]);
  const discordApi = {
    ready: () => true,
    async getGuild(id) { calls.push(['guild', id]); if (faults.guild) await faults.guild(id); return { id, name: 'Qwert Server' }; },
    async getRoles(id) { calls.push(['roles', id]); if (faults.roles) await faults.roles(id); return [ROLE]; },
    async getMember(guild, id) { calls.push(['member', guild, id]); if (faults.member) await faults.member(guild, id); return clone(members.get(id) || null); },
    async listMembersPage(guild, options) { calls.push(['page', guild, clone(options)]); if (faults.page) return faults.page(guild, options); return clone([...members.values()]); }
  };
  const gateway = { online: true, memberTracking: true };
  const discordBot = { status: () => gateway,
    setMemberTracking(value, options) { calls.push(['tracking', value, options]); gateway.memberTracking = value; },
    onGuildEvent(listener) { this.listener = listener; return () => { this.listener = null; }; }
  };
  const shared = { responses: { enabled: true } };
  const vipManager = {
    async getSettings() { return clone(shared); },
    async getBoosterEntitlements() { return clone([...sources.values()]); },
    async syncBoosterEntitlement(input) {
      calls.push(['sync', clone(input)]);
      sources.set(input.sourceId, { ...sources.get(input.sourceId), ...clone(input), active: input.eligible, state: input.eligible ? 'active' : 'inactive' });
      return sources.get(input.sourceId);
    },
    async setBoosterPaused(id, paused) { calls.push(['pause', id, paused]); for (const source of sources.values()) if (source.twitchUserId === id) source.paused = paused; },
    async getBoosterTransitions() { return clone(transitions.filter((row) => !row.acknowledgedAt)); },
    async ackBoosterTransition(id) { transitions.find((row) => row.id === id).acknowledgedAt = new Date(clock.value); }
  };
  const twitchApi = {
    async resolveUser(login) { calls.push(['resolve', login]); return { id: '777', login, display_name: 'Twitch Viewer' }; },
    async getVip(id) { if (faults.vip) await faults.vip(id); return clone(badges.get(id) || null); }
  };
  const base = { channelName: 'qwert', vipManager, viewerLinks, discordApi, discordBot, twitchApi,
    getBroadcasterId: async () => '99', store, now: () => clock.value,
    withLock: async (_key, fn) => fn({ async assertOwned() {} }),
    operationContext: { async assertOperation() { if (faults.guard) await faults.guard(); }, runOperation: (fn) => fn(), detached: (fn) => fn() },
    logger: { warn() {} },
    sendResponseNotice: async (notice) => {
      if (!await notice.beforeSend()) throw Object.assign(new Error('obsolete'), { deliveryState: 'NOT_SENT', noticeObsolete: true });
      if (faults.send) await faults.send(notice);
      const payload = { ...notice }; delete payload.beforeSend; notices.push(payload);
      ledger.set(notice.key, { state: 'sent' });
    },
    getResponseNoticeStatus: async (key) => ledger.get(key)
  };
  let manager = createDiscordBoosterVipManager(base);
  return { manager, base, calls, clock, records, sources, store, link, links, members, faults, gateway, discordBot,
    transitions, notices, ledger, shared, badges,
    async enable(extra = {}) { await this.manager.updateSettings({ enabled: true, guildId: GUILD, ...extra });
      this.manager.poke({ discordUserId: DISCORD }); },
    advance(ms) { clock.value += ms; },
    restart() { this.manager.quiesce(); manager = createDiscordBoosterVipManager(base); this.manager = manager; return manager; },
    transition(type = 'granted', id = 'transition-1') {
      const row = { id, type, twitchUserId: '123', username: 'viewer', displayName: 'Viewer', broadcasterId: '99',
        guildId: GUILD, discordUserId: DISCORD, sourceId: [...sources.keys()][0], confirmedAt: new Date(clock.value) };
      transitions.push(row); return row;
    }
  };
}

test('Booster settings are strict and response patches preserve existing values', async () => {
  for (const value of [{ enabled: 'true' }, { guildId: 123 }, { removalGraceMinutes: -1 }, { syncIntervalMinutes: 0 },
    { syncIntervalMinutes: 1.5 }, { generation: 40 }, { arbitrary: true }]) assert.throws(() => settingsPatch(value));
  const f = fixture(); assert.equal((await f.manager.getSettings()).enabled, false);
  await assert.rejects(f.manager.updateSettings({ enabled: true }), /Server ID/);
  await f.enable({ responses: { granted: 'Welcome {user}!' } });
  await f.manager.updateSettings({ responses: { enabled: true } });
  const saved = await f.manager.getSettings();
  assert.equal(saved.responses.granted, 'Welcome {user}!'); assert.equal(saved.responses.removed, DEFAULT_BOOSTER_RESPONSES.removed);
});

test('verified boost grants a distinct durable source using the immutable link revision', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle();
  const source = [...f.sources.values()][0];
  assert.equal(source.sourceId, `${GUILD}:revision-1:2`); assert.equal(source.twitchUserId, '123');
  assert.equal(source.eligible, true); assert.equal(source.reason, 'active_server_boost');
  const state = await f.manager.getState(); assert.equal(state.members[0].boosting, true);
  assert.deepEqual(state.members[0].sourceLabels, ['Booster VIP']); assert.equal(state.connection.guildFound, true);
});

test('Discord errors are unknown, retain the previous entitlement, and observe retry cooldown', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle();
  f.advance(600001); f.manager.poke({ discordUserId: DISCORD }); f.faults.member = async () => { throw Object.assign(new Error('Discord is rate limited.'), { code: 'DISCORD_RATE_LIMITED', retryAfterMs: 120000 }); };
  await f.manager.cycle(); const callCount = f.calls.filter(([kind]) => kind === 'member').length;
  assert.equal([...f.sources.values()][0].eligible, true);
  let state = await f.manager.getState(); assert.equal(state.members[0].boosting, null); assert.match(state.members[0].error, /rate limited/);
  f.manager.poke({ discordUserId: DISCORD }); await f.manager.cycle();
  assert.equal(f.calls.filter(([kind]) => kind === 'member').length, callCount);
  f.advance(120001); delete f.faults.member; await f.manager.cycle();
  state = await f.manager.getState(); assert.equal(state.members[0].boosting, true); assert.equal(state.members[0].error, '');
});

test('a confirmed member departure retires eligibility but an inaccessible guild never does', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle();
  f.members.delete(DISCORD); f.advance(600001); f.manager.poke({ discordUserId: DISCORD });
  f.faults.guild = async () => { throw Object.assign(new Error('Server unavailable.'), { code: 'DISCORD_GUILD_UNAVAILABLE' }); };
  await f.manager.cycle(); assert.equal([...f.sources.values()][0].eligible, true);
  delete f.faults.guild; f.advance(30001); await f.manager.cycle();
  assert.equal([...f.sources.values()][0].eligible, false); assert.equal([...f.sources.values()][0].reason, 'left_server');
});

test('an incomplete member response cannot be interpreted as loss of a boost', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle();
  f.advance(600001); f.manager.poke({ discordUserId: DISCORD }); f.members.get(DISCORD).hasPremiumSince = false; f.members.get(DISCORD).roles = [];
  f.base.discordApi.getRoles = async () => [];
  await f.manager.cycle(); assert.equal([...f.sources.values()][0].eligible, true);
  assert.equal((await f.manager.getState()).members[0].boosting, null);
});

test('unlink, disable, and guild change irreversibly retire their own source generations', async () => {
  for (const action of ['unlink', 'disable', 'guild']) {
    const f = fixture(); await f.enable(); await f.manager.cycle(); const old = [...f.sources.keys()][0];
    if (action === 'unlink') await f.manager.unlink(f.link.id);
    if (action === 'disable') await f.manager.updateSettings({ enabled: false });
    if (action === 'guild') await f.manager.updateSettings({ guildId: OTHER_GUILD });
    await f.manager.cycle();
    assert.equal(f.sources.get(old).retired, true); assert.equal(f.sources.get(old).eligible, false);
    assert.equal(f.sources.get(old).reason, action === 'unlink' ? 'account_unlinked' : action === 'disable' ? 'feature_disabled' : 'guild_changed');
    f.restart(); await f.manager.cycle();
    assert.equal(f.calls.filter(([kind, input]) => kind === 'sync' && input.sourceId === old && input.retired).length, 1);
  }
});

test('re-enabling creates a new source without reviving retired settings', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle(); const old = [...f.sources.keys()][0];
  await f.manager.updateSettings({ enabled: false }); await f.manager.cycle();
  await f.manager.updateSettings({ enabled: true }); await f.manager.requestSync(); await f.manager.cycle();
  assert.equal(f.sources.get(old).retired, true);
  assert.ok([...f.sources.values()].some((row) => row.sourceId !== old && row.eligible));
});

test('an unlink during Discord verification discards the stale positive before core sync', async () => {
  const f = fixture(); await f.enable();
  f.faults.member = async () => { f.link.status = 'unlinked'; };
  await f.manager.cycle(); assert.equal(f.sources.size, 0);
});

test('grant preflight rejects an unlinked or superseded source', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle(); const source = clone([...f.sources.values()][0]);
  assert.equal(await f.manager.canGrant({ source }), true);
  f.link.status = 'unlinked'; assert.equal(await f.manager.canGrant({ source }), false);
  f.link.status = 'active'; f.link.revisionId = 'new-revision'; assert.equal(await f.manager.canGrant({ source }), false);
});

test('physical removal needs fresh negative evidence, never an outage or a resumed boost', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle();
  assert.equal(await f.manager.canRemove({ userId: '123' }), false);
  f.faults.member = async () => { throw new Error('network'); };
  assert.equal(await f.manager.canRemove({ userId: '123' }), false);
  delete f.faults.member; f.members.delete(DISCORD);
  assert.equal(await f.manager.canRemove({ userId: '123' }), true);
  f.link.status = 'unlinked'; f.faults.guild = async () => { throw new Error('offline'); };
  assert.equal(await f.manager.canRemove({ userId: '123' }), true);
});

test('a newly linked active boost blocks removal of a previous link benefit', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle();
  f.link.revisionId = 'replacement';
  assert.equal(await f.manager.canRemove({ userId: '123' }), false);
});

test('manual account links use server-resolved IDs and reject bots or missing members', async () => {
  const f = fixture(); await f.enable();
  await f.manager.addManualLink({ discordUserId: DISCORD, twitchUsername: '@Example' });
  const input = f.calls.find(([kind]) => kind === 'saveManualLink')[1];
  assert.equal(input.twitch.id, '777'); assert.equal(input.twitch.login, 'example'); assert.equal(input.discord.id, DISCORD);
  f.members.get(DISCORD).bot = true;
  await assert.rejects(f.manager.addManualLink({ discordUserId: DISCORD, twitchUsername: 'viewer' }), /personal/);
});

test('discovery lists unlinked boosters without assigning their Twitch identity or VIP', async () => {
  const f = fixture(); f.links.length = 0; await f.enable(); await f.manager.requestSync(); await f.manager.cycle();
  const state = await f.manager.getState(); assert.equal(state.unlinkedBoosters.length, 1);
  assert.equal(state.unlinkedBoosters[0].discordUserId, DISCORD); assert.equal(f.sources.size, 0);
});

test('failed discovery does not convert an incomplete member list into lost VIPs', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle();
  f.advance(600001); f.manager.poke({ discordUserId: DISCORD }); await f.manager.requestSync(); f.faults.page = async () => { throw Object.assign(new Error('Enable Server Members Intent.'), { code: 'DISCORD_ACCESS_DENIED' }); };
  await f.manager.cycle(); assert.equal([...f.sources.values()][0].eligible, true);
  assert.match((await f.manager.getState()).lastError, /Server Members Intent/);
});

test('pause and resume are explicit per Twitch account and queue fresh verification', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle();
  await f.manager.setPaused('123', true); assert.equal((await f.manager.getState()).members[0].paused, true);
  await f.manager.setPaused('123', false); assert.equal((await f.manager.getState()).members[0].paused, false);
  await assert.rejects(f.manager.setPaused('123', 'false'));
});

test('Booster messages are muted by default and enabling later cannot replay muted outcomes', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle(); f.transition(); f.badges.set('123', {});
  await f.manager.cycle(); assert.equal(f.notices.length, 0);
  assert.equal((await f.store.get('booster_notice', 'transition-1')).status, 'muted');
  await f.manager.updateSettings({ responses: { enabled: true } }); await f.manager.cycle();
  assert.equal(f.notices.length, 0);
});

test('confirmed grant notice is durable, uses configured variables, and is never duplicated after restart', async () => {
  const f = fixture(); await f.enable({ responses: { enabled: true, granted: '{user} • {discord_user} • {server}' } });
  await f.manager.cycle(); f.transition(); f.badges.set('123', {}); await f.manager.cycle();
  assert.equal(f.notices.length, 1); assert.equal(f.notices[0].text, 'viewer • viewer.discord • Qwert Server');
  f.restart(); await f.manager.cycle(); assert.equal(f.notices.length, 1);
});

test('shared master mute and outdated or no-longer-true notices suppress chat sends', async () => {
  for (const mode of ['master', 'old', 'noBadge']) {
    const f = fixture(); await f.enable({ responses: { enabled: true } }); await f.manager.cycle(); f.transition();
    if (mode !== 'noBadge') f.badges.set('123', {});
    if (mode === 'master') f.shared.responses.enabled = false;
    if (mode === 'old') f.advance(NOTICE_LIFETIME_MS + 1);
    await f.manager.cycle(); assert.equal(f.notices.length, 0);
  }
});

test('an ambiguous chat send is quarantined and never retried automatically', async () => {
  const f = fixture(); await f.enable({ responses: { enabled: true } }); await f.manager.cycle(); f.transition(); f.badges.set('123', {});
  let attempts = 0; f.faults.send = async () => { attempts++; throw new Error('socket disconnected after send'); };
  await f.manager.cycle(); f.advance(60000); await f.manager.cycle();
  assert.equal(attempts, 1); assert.equal((await f.store.get('booster_notice', 'transition-1')).status, 'review');
});

test('known-unsent rate limited notices retry with the same key and no duplicate transition', async () => {
  const f = fixture(); await f.enable({ responses: { enabled: true } }); await f.manager.cycle(); f.transition(); f.badges.set('123', {});
  f.faults.send = async () => { throw Object.assign(new Error('waiting'), { deliveryState: 'NOT_SENT', retryable: true, retryAfterMs: 60000 }); };
  await f.manager.cycle(); assert.equal((await f.store.get('booster_notice', 'transition-1')).status, 'pending');
  delete f.faults.send; f.advance(60001); await f.manager.cycle(); assert.equal(f.notices.length, 1);
});

test('response templates are single-line, limited, token-safe, and never become Twitch commands', () => {
  assert.equal(validateBoosterResponses({ granted: 'Hi\n{user}' }).granted, 'Hi {user}');
  for (const granted of ['/vip user', '.ban user', '{secret}', '{user', '😀'.repeat(501)]) assert.throws(() => validateBoosterResponses({ granted }));
  assert.equal(renderBoosterResponse({ enabled: true, granted: '{display_name}' }, 'granted', { display_name: '/vip attacker' }), '');
  assert.equal(renderBoosterResponse({ enabled: true, granted: '{user}' }, 'granted', { user: '/vip attacker' }), 'viewer');
});

test('idle maintenance never polls Discord even after the legacy fallback interval', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle();
  const reads = () => f.calls.filter(([kind]) => ['guild', 'roles', 'member', 'page'].includes(kind)).length;
  const before = reads(); f.advance(30000); await f.manager.cycle(); assert.equal(reads(), before);
  f.advance(600000); await f.manager.cycle(); assert.equal(reads(), before);
});

test('a durable verification cooldown survives restart and blocks new grants', async () => {
  const f = fixture(); await f.enable(); await f.manager.cycle(); const source = [...f.sources.values()][0];
  f.advance(600001); f.manager.poke({ discordUserId: DISCORD }); f.faults.member = async () => { throw Object.assign(new Error('Cooldown'), { code: 'DISCORD_RATE_LIMITED', retryAfterMs: 120000 }); };
  await f.manager.cycle(); delete f.faults.member; f.restart();
  assert.equal(await f.manager.canGrant({ source }), false);
  f.advance(120001); assert.equal(await f.manager.canGrant({ source }), true);
});

test('blanking a Booster outcome mutes its unsent queued notice', async () => {
  const f = fixture(); await f.enable({ responses: { enabled: true } }); await f.manager.cycle(); f.transition(); f.badges.set('123', {});
  f.faults.send = async () => { throw Object.assign(new Error('waiting'), { deliveryState: 'NOT_SENT', retryable: true }); };
  await f.manager.cycle();
  await f.manager.updateSettings({ responses: { granted: '' } }); delete f.faults.send; f.advance(30000);
  await f.manager.cycle(); assert.equal(f.notices.length, 0);
  assert.equal((await f.store.get('booster_notice', 'transition-1')).status, 'suppressed');
});

async function streamFixture() {
  const f = fixture();
  f.state = { streamStateInitialized: true, streamLive: true, currentStreamId: 's1', logicalStreamStartedAt: f.clock.value };
  f.base.getStreamStatus = () => f.state;
  f.base.expectsLiveNotice = () => true;
  f.restart();
  await f.manager.updateSettings({ enabled: true, guildId: GUILD });
  f.checked = () => f.calls.filter(([name]) => name === 'member').map(call => call[2]);
  f.open = async id => {
    Object.assign(f.state, { streamLive: true, currentStreamId: id, logicalStreamStartedAt: f.clock.value });
    await f.manager.onlineReady(id);
    await f.manager.cycle();
  };
  return f;
}

test('live notification gates opening, restart and reconnect preserve it, end only checks holders', async () => {
  const f = await streamFixture();
  f.links.push({ ...f.link, id: 'link-2', revisionId: 'r2', twitchId: '456', discordId: OTHER_GUILD });
  await f.manager.cycle();
  assert.deepEqual(f.checked(), []);
  await f.open('s1');
  assert.deepEqual(f.checked(), [DISCORD, OTHER_GUILD]);
  f.members.set(OTHER_GUILD, { ...f.members.get(DISCORD), id: OTHER_GUILD });
  f.members.delete(DISCORD);
  f.advance(3600000);
  f.restart();
  await f.manager.cycle();
  f.state.streamReconnecting = true;
  await f.manager.cycle();
  f.state.streamReconnecting = false;
  await f.manager.cycle();
  assert.equal(f.checked().length, 2);
  Object.assign(f.state, { streamLive: false, currentStreamId: '', lastStreamLifecycleEventType: 'offline',
    lastEndedStreamId: 's1', lastStreamEndedAt: f.clock.value });
  await f.manager.cycle();
  await f.manager.cycle();
  assert.deepEqual(f.checked(), [DISCORD, OTHER_GUILD, DISCORD]);
  assert.equal([...f.sources.values()].some(x => x.active), false);
});

test('a new link checks only that member, loss during live waits until next opening', async () => {
  const f = await streamFixture();
  await f.open('s1');
  f.advance(600000);
  f.links.push({ ...f.link, id: 'link-2', revisionId: 'r2', twitchId: '456', discordId: OTHER_GUILD, createdAt: new Date(f.clock.value) });
  f.members.set(OTHER_GUILD, { ...f.members.get(DISCORD), id: OTHER_GUILD });
  f.manager.poke({ discordUserId: OTHER_GUILD });
  await f.manager.cycle();
  assert.deepEqual(f.checked(), [DISCORD, OTHER_GUILD]);
  assert.equal([...f.sources.values()].filter(x => x.active).length, 2);
  f.members.delete(DISCORD);
  f.manager.poke({ discordUserId: DISCORD });
  await f.manager.cycle();
  assert.equal([...f.sources.values()][0].active, true);
  f.advance(86400000);
  await f.open('s2');
  assert.equal([...f.sources.values()][0].active, false);
  assert.equal([...f.sources.values()][0].removalGraceMinutes, 0);
});

test('a 3000 second cooldown defers work and delayed opening cannot remove a badge', async () => {
  const f = await streamFixture();
  await f.open('s1');
  f.advance(86400000);
  f.members.clear();
  f.faults.member = () => { throw Object.assign(new Error('limited'), {code:'DISCORD_RATE_LIMITED',retryAfterMs:3000000}); };
  await f.open('s2');
  f.advance(2999999);
  f.restart();
  await f.manager.cycle();
  assert.equal(f.checked().length, 2);
  delete f.faults.member;
  f.advance(2);
  await f.manager.cycle();
  assert.equal(f.checked().length, 3);
  assert.equal([...f.sources.values()][0].active, true);
});

test('offline manual loss gets one targeted recheck when its grace expires', async () => {
  const f = fixture();
  await f.enable();
  await f.manager.cycle();
  f.advance(1000);
  f.members.clear();
  const original = f.base.vipManager.syncBoosterEntitlement;
  const removalAt = new Date(f.clock.value + 300000);
  f.base.vipManager.syncBoosterEntitlement = async input => ({ ...await original(input), removalAt });
  f.manager.poke({ discordUserId: DISCORD });
  await f.manager.cycle();
  f.restart();
  f.advance(299999);
  await f.manager.cycle();
  assert.equal(f.calls.filter(c => c[0] === 'member').length, 2);
  f.advance(1);
  await f.manager.cycle();
  f.advance(600000);
  await f.manager.cycle();
  assert.equal(f.calls.filter(c => c[0] === 'member').length, 3);
});
