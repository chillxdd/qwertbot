'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const { createVipInfoCommandManager, VIP_INFO_COOLDOWN_MS } = require('../services/vipInfoCommand');

function fixture(options = {}) {
  let clock = Date.parse('2026-12-10T20:00:00Z');
  let nextRateAt = 0;
  let gateFault = null;
  let runtimeActive = true;
  const reads = [], sends = [], reservations = [], logs = [];
  const gate = { async tryReserve(spacing) {
    reservations.push(spacing);
    if (gateFault) throw gateFault;
    if (clock < nextRateAt) return false;
    nextRateAt = clock + spacing;
    return true;
  } };
  const getViewerVipInfo = async (userId) => {
    reads.push(userId);
    return { type: 'temporary', isVip: true, userId, status: 'active', tracked: true,
      remainingSeconds: 3601, expiresAt: new Date(clock + 3601000), checkedAt: new Date(clock), sources: [] };
  };
  const constructor = { channelName: 'test', now: () => clock, rateGate: gate,
    getVipManager: () => ({ getViewerVipInfo }),
    sendMessage: async (channel, text) => { sends.push({ channel, text }); return { method: 'test' }; },
    operationContext: { async assertOperation() { if (!runtimeActive) throw Object.assign(new Error('lost lease'), { cancelled: true }); } },
    logger: { warn(...args) { logs.push(args); } }, ...options };
  const manager = createVipInfoCommandManager(constructor);
  const request = (overrides = {}) => ({ channel: '#TEST', rawMessage: '!vipinfo', displayName: 'Alice',
    tags: { username: 'alice', 'user-id': '123', 'room-id': '99' }, ...overrides });
  return { manager, reads, sends, reservations, logs, gate, constructor, request,
    run: (overrides) => manager.handleMessage(request(overrides)),
    advance(ms) { clock += ms; }, setGateFault(value) { gateFault = value; },
    deactivate() { runtimeActive = false; } };
}

test('VIP info is self-only, uses the immutable author id, and renders a read-only response', async () => {
  const f = fixture();
  const result = await f.run({ rawMessage: '!VIPINFO @another_viewer' });
  assert.equal(VIP_INFO_COOLDOWN_MS, 5000);
  assert.deepEqual(f.reads, ['123']);
  assert.deepEqual(f.reservations, [5000]);
  assert.equal(result.matched, true);
  assert.equal(result.executed, true);
  assert.equal(result.responded, true);
  assert.equal(result.excludeProfileBehavior, true);
  assert.equal(f.sends[0].channel, 'test');
  assert.match(f.sends[0].text, /^@alice, Temporary VIP: 1 hour 1 second remaining\./);
  assert.doesNotMatch(f.sends[0].text, /another_viewer/);
  assert.equal(f.manager.consumeOwnResponse(f.sends[0].text), true);
  assert.equal(f.manager.consumeOwnResponse(f.sends[0].text), false);
});

test('one five-second cooldown applies to all users and moderators with silent suppression', async () => {
  const f = fixture();
  await f.run();
  for (const mod of [true, false]) {
    const result = await f.run({ tags: { username: 'bob', 'user-id': '456', mod, badges: { broadcaster: '1' } } });
    assert.equal(result.reason, 'cooldown');
    assert.equal(result.responded, false);
  }
  f.advance(4999);
  assert.equal((await f.run()).reason, 'cooldown');
  f.advance(1);
  assert.equal((await f.run({ tags: { username: 'bob', 'user-id': '456' } })).responded, true);
  assert.deepEqual(f.reads, ['123', '456']);
  assert.equal(f.sends.length, 2);
  assert.deepEqual(f.reservations, [5000, 5000]);
});

test('concurrent calls and a second manager share one admission slot', async () => {
  const f = fixture();
  const second = createVipInfoCommandManager(f.constructor);
  const results = await Promise.all(Array.from({ length: 40 }, (_, index) =>
    (index % 2 ? second : f.manager).handleMessage(f.request({ tags: { username: `user${index}`, 'user-id': String(1000 + index) } }))));
  assert.equal(results.filter((result) => result.responded).length, 1);
  assert.equal(f.reads.length, 1);
  assert.equal(f.sends.length, 1);
  // A recreated manager still consults the persisted/shared gate, not a fresh
  // process-local timer, so a restart cannot immediately admit another call.
  const recreated = createVipInfoCommandManager(f.constructor);
  assert.equal((await recreated.handleMessage(f.request())).reason, 'cooldown');
  assert.equal(f.sends.length, 1);
  f.advance(5000);
  assert.equal((await recreated.handleMessage(f.request())).responded, true);
});

test('a slow lookup cannot create an in-process pile-up after its admission window', async () => {
  let unblock, started;
  const entered = new Promise((resolve) => { started = resolve; });
  const f = fixture({ getVipManager: () => ({ async getViewerVipInfo(userId) {
    started();
    await new Promise((resolve) => { unblock = resolve; });
    return { type: 'none', isVip: false, userId, status: 'none' };
  } }) });
  const pending = f.run();
  await entered;
  f.advance(10000);
  assert.equal((await f.run()).reason, 'cooldown');
  assert.equal(f.reservations.length, 1);
  unblock();
  assert.equal((await pending).responded, true);
});

test('wrong channels, missing identities, shared-chat guests, and timers do not consume a slot or query', async () => {
  const f = fixture();
  const invalid = [
    { channel: 'other' }, { channel: undefined }, { tags: { username: 'alice' } },
    { tags: { username: 'alice', 'user-id': 'Alice' } }, { tags: { username: 'alice', 'user-id': '123', 'room-id': '99', 'source-room-id': '98' } },
    { tags: { username: 'alice', 'user-id': '123', 'source-room-id': '98' } },
    { systemInvocation: true }
  ];
  for (const value of invalid) assert.equal((await f.run(value)).responded, false);
  assert.equal((await f.run({ rawMessage: '!notvipinfo' })).matched, false);
  assert.equal(f.reservations.length, 0);
  assert.equal(f.reads.length, 0);
  assert.equal(f.sends.length, 0);
  assert.equal((await f.run({ tags: { username: 'alice', 'user-id': '123', 'room-id': '99', 'source-room-id': '99' } })).responded, true);
});

test('provider errors, unavailable managers, and mismatched identities use the truthful unavailable template', async () => {
  for (const getVipManager of [
    () => null,
    () => { throw new Error('secret connection error'); },
    () => ({ async getViewerVipInfo() { throw new Error('private access token'); } }),
    () => ({ async getViewerVipInfo() { return { type: 'none', isVip: null }; } }),
    () => ({ async getViewerVipInfo() { return { type: 'permanent', isVip: true, userId: '999' }; } })
  ]) {
    const f = fixture({ getVipManager });
    const result = await f.run();
    assert.equal(result.variant, 'unavailable');
    assert.equal(result.responded, true);
    assert.match(f.sends[0].text, /could not confirm your VIP status/);
    assert.doesNotMatch(f.sends[0].text, /secret|private|token|Permanent VIP|do not currently have VIP/);
    assert.equal((await f.run()).reason, 'cooldown');
  }
});

test('all configured type variants are selected independently and settings errors never override a mute', async () => {
  for (const type of ['none', 'temporary', 'stream_session', 'permanent', 'booster', 'unknown']) {
    const callbacks = [];
    const f = fixture({ getVipManager: () => ({ async getViewerVipInfo(userId) {
      return { type, userId, isVip: type === 'none' ? false : type === 'unknown' ? null : true,
        status: type === 'none' ? 'none' : type === 'unknown' ? 'unknown' : 'active',
        sessionStatus: 'live', boosterStatus: 'active' };
    } }), getNativeCommandResponse: async (...args) => { callbacks.push(args); return ''; } });
    const result = await f.run();
    assert.equal(result.reason, 'empty_response');
    assert.equal(result.executed, true);
    assert.equal(f.sends.length, 0);
    assert.equal(callbacks[0][0], 'vipinfo');
    assert.equal(callbacks[0][1], type === 'unknown' ? 'unavailable' : type);
    assert.equal(callbacks[0][2].user, 'alice');
  }
  for (const getNativeCommandResponse of [async () => { throw new Error('settings offline'); }, async () => undefined]) {
    const f = fixture({ getNativeCommandResponse });
    assert.equal((await f.run()).reason, 'response_settings_unavailable');
    assert.equal(f.sends.length, 0);
  }
});

test('rendered callback output still receives final command-injection and Unicode bounds protection', async () => {
  for (const output of ['/ban victim', '\u200B .timeout victim']) {
    const f = fixture({ getNativeCommandResponse: async () => output });
    assert.equal((await f.run()).reason, 'empty_response');
    assert.equal(f.sends.length, 0);
  }
  const f = fixture({ getNativeCommandResponse: async () => `reply\n${'😀'.repeat(900)}` });
  await f.run();
  assert.equal(Array.from(f.sends[0].text).length, 450);
  assert.doesNotMatch(f.sends[0].text, /[\r\n\uD800-\uDFFF]/u);
});

test('runtime or durable gate failure keeps the command silent and does not call the VIP provider', async () => {
  for (const runtime of [true, false]) {
    const f = fixture();
    if (runtime) f.deactivate(); else f.setGateFault(new Error('Mongo disconnected'));
    assert.equal((await f.run()).reason, 'cooldown_unavailable');
    assert.equal(f.reads.length, 0);
    assert.equal(f.sends.length, 0);
    const attempts = f.reservations.length;
    await f.run();
    assert.equal(f.reservations.length, attempts);
  }
});

test('loss of ownership before sending and uncertain sends cannot cause a second send attempt', async () => {
  let checks = 0;
  const f = fixture({ operationContext: { async assertOperation() {
    if (++checks === 2) throw Object.assign(new Error('lost ownership'), { cancelled: true });
  } } });
  assert.equal((await f.run()).reason, 'native_command_error');
  assert.equal(f.sends.length, 0);
  let attempts = 0;
  const failure = fixture({ sendMessage: async () => { attempts += 1; throw new Error('socket closed after dispatch'); } });
  assert.equal((await failure.run()).reason, 'native_command_error');
  assert.equal((await failure.run()).reason, 'cooldown');
  assert.equal(attempts, 1);
});

function loadModule(relative, replacements) {
  const id = require.resolve(relative), oldLoad = Module._load, oldCache = require.cache[id];
  delete require.cache[id];
  Module._load = function (request, parent) {
    if (parent?.filename === id && Object.hasOwn(replacements, request)) return replacements[request];
    return oldLoad.apply(this, arguments);
  };
  try { return require(relative); }
  finally { Module._load = oldLoad; delete require.cache[id]; if (oldCache) require.cache[id] = oldCache; }
}

function handlerFixture(f, extra = {}) {
  const recorded = [], behaviors = [], aiCalls = [], loreCalls = [];
  const { createTwitchMessageHandler } = loadModule('../services/twitchMessageHandler', {
    './viewerProfiles': { async syncViewerIdentity() {}, async setViewerProfileOptOut() {},
      async recordViewerCommandUsage(...args) { behaviors.push(args); } },
    './loreDirectives': { parseLoreDirective() { loreCalls.push('parse'); return { matched: false }; },
      async tryHandleLoreDirective() { loreCalls.push('handle'); return { matched: false }; }, consumeOwnResponse: () => false }
  });
  const recap = { getStatus: () => ({ streamLive: true }),
    recordChatMessage: (...args) => { recorded.push(['chat', ...args]); return true; },
    recordBotContextMessage: (...args) => recorded.push(['bot', ...args]) };
  const handler = createTwitchMessageHandler({ getRecapManager: () => recap,
    getCustomCommandManager: () => null, getChatTimerManager: () => null,
    getBotPersonalityManager: () => ({
      parseTaggedQuestion(message) { aiCalls.push(['parse', message]); return 'question'; },
      async handleTaggedQuestion(args) { aiCalls.push(['handle', args]); return { matched: false }; }, consumeOwnResponse: () => false
    }), getVipInfoCommandManager: () => f.manager,
    sendMessage: f.constructor.sendMessage, botUsername: 'bot', summaryPrefix: '[recap]', ...extra });
  return { handler, recorded, behaviors, aiCalls, loreCalls };
}

test('canonical VIP info bypasses AI/lore and both command and reply remain outside recap/profile learning', async () => {
  const f = fixture(), h = handlerFixture(f);
  await h.handler.handleMessage('test', f.request().tags, '!vipinfo @bot why?');
  assert.equal(f.sends.length, 1);
  assert.equal(h.aiCalls.length, 0);
  assert.equal(h.loreCalls.length, 0);
  assert.equal(h.recorded.length, 0);
  assert.equal(h.behaviors.length, 0);
  await h.handler.handleMessage('test', { username: 'bot', 'user-id': '999', 'display-name': 'Bot' }, f.sends[0].text);
  assert.equal(h.recorded.length, 0);
});

function aliasDatabase() {
  const rows = new Map(['!mystatus', '!mystatus2', '!nested'].map((trigger) => [trigger, {
    _id: trigger, channelName: 'test', name: trigger, trigger, normalizedTrigger: trigger,
    triggerType: 'command', triggers: [{ triggerType: 'command', trigger, normalizedTrigger: trigger }],
    responses: [trigger === '!nested' ? '!mystatus' : '!vipinfo $(query)'], responseMode: 'equal',
    sendAs: 'custom_command', enabled: true, userLevel: 'everyone', probability: 100,
    cooldownSeconds: 0, counter: 0, lastResponseIndex: -1
  }]));
  const lean = (value) => ({ lean: async () => structuredClone(value), sort() { return this; } });
  const update = (row, patch) => {
    Object.assign(row, patch.$set || {});
    for (const [key, value] of Object.entries(patch.$inc || {})) row[key] = (row[key] || 0) + value;
  };
  return { rows, find: () => lean([...rows.values()]),
    findOneAndUpdate(filter, patch) { const row = rows.get(filter._id); if (row) update(row, patch); return lean(row || null); },
    async updateOne(filter, patch) { const row = rows.get(filter._id); if (row) update(row, patch); }
  };
}

test('real custom aliases delegate to the native handler with original identity, shared cooldown and system guard', async () => {
  const f = fixture();
  const db = aliasDatabase();
  const api = loadModule('../services/customCommands', {
    '../models/CustomCommand': db,
    '../models/CustomCommandSettings': { findOne: () => ({ lean: async () => ({ globalCooldownSeconds: 0 }) }) },
    './twitchFollowers': { getFollowInfo: async () => ({}), formatFollowAge: () => '', formatFollowDate: () => '' },
    './twitchChannels': { getGameInfo: async () => ({ foundUser: true, gameName: 'Pokemon' }) }
  });
  let custom;
  const h = handlerFixture(f, { getCustomCommandManager: () => custom, getBotPersonalityManager: () => null });
  const nativeCalls = [];
  custom = api.createCustomCommandManager({ channelName: 'test', sendMessage: async () => { throw new Error('alias must not send directly'); },
    runNativeCommand: async (payload) => {
      nativeCalls.push(payload);
      return h.handler.handleNativeCommand({ channel: 'test', ...payload });
    } });
  await custom.initialize();
  assert.equal(api.RESERVED_COMMANDS.has('!vipinfo'), true);
  assert.throws(() => api.validateAndNormalizeInput({ name: 'Bad override', triggerType: 'command', trigger: '!vipinfo', responses: ['text'] }), /reserved/);
  const tags = f.request().tags;
  await h.handler.handleMessage('test', tags, '!nested');
  assert.deepEqual(f.reads, ['123']);
  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0].tags, tags);
  assert.equal(nativeCalls[0].displayName, 'alice');
  assert.equal(h.behaviors.length, 0);
  assert.equal(h.recorded.length, 0);
  assert.equal((await f.run()).reason, 'cooldown');
  const second = await custom.handleMessage({ rawMessage: '!mystatus2 @unrelated', displayName: 'Moderator',
    tags: { username: 'moderator', 'user-id': '444', mod: true, badges: { broadcaster: '1' } } });
  assert.equal(second.responded, false);
  assert.equal(second.reason, 'cooldown');
  assert.equal(second.excludeProfileBehavior, true);
  f.advance(5000);
  const timer = await custom.handleMessage({ rawMessage: '!mystatus', displayName: 'Alice', tags, systemInvocation: true });
  assert.equal(timer.responded, false);
  assert.equal(timer.reason, 'system_invocation');
  assert.deepEqual(f.reads, ['123']);
  const outsider = await custom.handleMessage({ rawMessage: '!mystatus2', displayName: 'Guest',
    tags: { username: 'guest', 'user-id': '555', 'room-id': '99', 'source-room-id': '98' } });
  assert.equal(outsider.responded, false);
  assert.deepEqual(f.reads, ['123']);
  await custom.handleMessage({ rawMessage: '!mystatus2 @other', displayName: 'Bob', tags: { username: 'bob', 'user-id': '456' } });
  assert.deepEqual(f.reads, ['123', '456']);
  assert.equal(f.sends.length, 2);
});

test('VIP info uses an independent durable 5-second rate budget and registers no YouTube command', () => {
  const gates = [];
  const api = loadModule('../services/vipInfoCommand', {
    './reliability/rateGate': { createRateGate(config) { gates.push(config); return { tryReserve: async () => false }; } }
  });
  api.createVipInfoCommandManager({ channelName: '#TEST' });
  assert.deepEqual(gates, [{ key: 'qwertbot-vipinfo:test', limit: 1, windowMs: 5000 }]);
  const youtube = fs.readFileSync(path.join(__dirname, '../services/youtubeCommands.js'), 'utf8');
  assert.doesNotMatch(youtube, /vipinfo/i);
});
