'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { normalizeInterResponseDelay, sequenceDelayMs } = require('../shared/commandSequence');
const { createYouTubeDeliveryQueue } = require('../services/youtubeDeliveryQueue');

// Exercise real managers, with only external services/persistence substituted.
function fakeCommands(initial) {
  const records = new Map(initial.map((record) => [String(record._id), structuredClone(record)]));
  const lean = (value) => ({ lean: async () => structuredClone(value), sort() { return this; } });
  const apply = (record, update) => {
    for (const [key, value] of Object.entries(update.$inc || {})) record[key] = Number(record[key] || 0) + value;
    Object.assign(record, update.$set || {});
  };
  return {
    records,
    find: () => lean([...records.values()]),
    findOneAndUpdate: (filter, update) => {
      const record = records.get(String(filter._id));
      if (!record || (filter.enabled && record.enabled === false)) return lean(null);
      apply(record, update);
      return lean(record);
    },
    updateOne: async (filter, update) => {
      const record = records.get(String(filter._id));
      if (record && (!filter.counter || record.counter > 0)) apply(record, update);
    }
  };
}

function loadManager(relative, replacements) {
  const id = require.resolve(relative);
  const originalLoad = Module._load;
  const originalCache = require.cache[id];
  delete require.cache[id];
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === id && Object.hasOwn(replacements, request)) return replacements[request];
    return originalLoad.apply(this, arguments);
  };
  try { return require(relative); }
  finally {
    Module._load = originalLoad;
    delete require.cache[id];
    if (originalCache) require.cache[id] = originalCache;
  }
}

function command(trigger, responses, overrides = {}) {
  return { _id: trigger, name: trigger, trigger, normalizedTrigger: trigger, triggerType: 'command',
    triggers: [{ triggerType: 'command', trigger, normalizedTrigger: trigger }], responses,
    responseMode: 'all', enabled: true, userLevel: 'everyone', probability: 100,
    cooldownSeconds: 0, counter: 0, lastResponseIndex: -1, sendAs: 'chat', ...overrides };
}

async function twitchFixture(commands, { global = 0, ...options } = {}) {
  const db = fakeCommands(commands);
  const api = loadManager('../services/customCommands', {
    '../models/CustomCommand': db,
    '../models/CustomCommandSettings': { findOne: () => ({ lean: async () => ({ globalCooldownSeconds: global }) }) },
    './twitchFollowers': { getFollowInfo: async () => ({}), formatFollowAge: () => '', formatFollowDate: () => '' },
    './twitchChannels': { getGameInfo: async () => ({ foundUser: true, gameName: 'Pokemon' }) },
    './sourceRecords': { isSharedChatGuest: () => false }
  });
  const events = [];
  const manager = api.createCustomCommandManager({ channelName: 'test',
    sendMessage: async (channel, text, opts) => { events.push(['chat', text, opts]); return { method: 'test' }; },
    sendAnnouncement: async (text, opts) => { events.push(['announcement', text, opts]); return { method: 'announcement' }; },
    sleep: async (ms) => { events.push(['delay', ms]); }, ...options });
  await manager.initialize();
  return { manager, api, db, events, run: (message, extra = {}) => manager.handleMessage({ rawMessage: message, displayName: 'Alice', tags: {}, ...extra }) };
}

test('Twitch all mode keeps exact order, independent initial delay, one counter and one global cooldown', async () => {
  const { run, db, events } = await twitchFixture([command('!all', ['first $(user) $(count)', 'second $(query) $(count)', 'third $(count)'], { responseDelaySeconds: 2, interResponseDelaySeconds: 1.5, avoidImmediateRepeat: true })], { global: 5 });
  const result = await run('!all hello world');
  assert.equal(result.responsesCompleted, 3);
  assert.deepEqual(events, [['delay', 2000], ['chat', 'first Alice 1', undefined], ['delay', 1500], ['chat', 'second hello world 1', undefined], ['delay', 1500], ['chat', 'third 1', undefined]]);
  assert.equal(db.records.get('!all').counter, 1);
  assert.equal(db.records.get('!all').lastResponseIndex, -1);
  assert.equal((await run('!all')).reason, 'global_cooldown');
});

test('Twitch order mode uses a single invocation lock even if cooldown is zero', async () => {
  let resume, started;
  const entered = new Promise((resolve) => { started = resolve; });
  const fixture = await twitchFixture([command('!all', ['one', 'two']), command('!other', ['other'])], {
    sleep: async () => { started(); await new Promise((resolve) => { resume = resolve; }); }
  });
  const running = fixture.run('!all');
  await entered;
  assert.equal((await fixture.run('!all')).reason, 'sequence_in_progress');
  assert.equal((await fixture.run('!other')).reason, 'global_cooldown');
  resume();
  assert.equal((await running).responsesCompleted, 2);
});

test('Twitch ordered replies preserve parent and announcements preserve color', async () => {
  const { run, events } = await twitchFixture([command('!reply', ['r1', 'r2'], { sendAs: 'reply' }), command('!announce', ['a1', 'a2'], { sendAs: 'announcement', announcementColor: 'purple' })]);
  await run('!reply', { tags: { id: 'message-id' } });
  await run('!announce');
  assert.deepEqual(events, [['chat', 'r1', { replyParentMessageId: 'message-id' }], ['delay', 1000], ['chat', 'r2', { replyParentMessageId: 'message-id' }], ['announcement', 'a1', { color: 'purple' }], ['delay', 1000], ['announcement', 'a2', { color: 'purple' }]]);
});

test('Twitch ordered aliases run custom and built-in commands without bypassing target permissions or cooldowns', async () => {
  const nativeCalls = [];
  const fixture = await twitchFixture([
    command('!chain', ['!public $(query)', '!mod', '!last', '!public again', '!chain', '!tail'], { sendAs: 'custom_command' }),
    command('!public', ['public $(query)'], { responseMode: 'equal', cooldownSeconds: 60 }),
    command('!mod', ['secret'], { userLevel: 'moderator' }),
    command('!tail', ['tail1', 'tail2'])
  ], { global: 5, runNativeCommand: async (args) => {
    nativeCalls.push(args);
    return { matched: args.rawMessage === '!last', responded: true, executed: true, message: 'last' };
  } });
  const result = await fixture.run('!chain bob');
  assert.equal(result.responsesCompleted, 3);
  assert.equal(result.partial, true);
  assert.deepEqual(fixture.events.filter((event) => event[0] === 'chat').map((event) => event[1]), ['public bob', 'tail1', 'tail2']);
  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0].rawMessage, '!last');
  assert.deepEqual(nativeCalls[0].tags, {});
  assert.equal(fixture.db.records.get('!chain').counter, 1);
  assert.equal(fixture.db.records.get('!public').counter, 1);
  assert.equal(fixture.db.records.get('!mod').counter, 0);
});

test('Twitch legacy weighted/If Else/equal modes still choose exactly one response', async () => {
  const { run, events } = await twitchFixture([
    command('!weighted', ['wrong', 'right'], { responseMode: 'weighted', responseWeights: [0, 1] }),
    command('!if', ['matched', 'else'], { responseMode: 'ifelse', responseConditions: ['bob', ''] }),
    command('!equal', ['a', 'b'], { responseMode: 'equal', lastResponseIndex: 0, avoidImmediateRepeat: true })
  ]);
  await run('!weighted'); await run('!if bob'); await run('!if nope'); await run('!equal');
  assert.deepEqual(events.map((event) => event[1]), ['right', 'matched', 'else', 'b']);
});

test('Twitch partial send failure stops sequence and counts successful invocation once', async () => {
  const messages = [];
  const { run, db } = await twitchFixture([command('!all', ['one', 'two', 'three'])], { sendMessage: async (_, text) => { messages.push(text); if (text === 'two') throw Error('delivery failure'); } });
  const result = await run('!all');
  assert.deepEqual(messages, ['one', 'two']);
  assert.equal(result.responsesCompleted, 1);
  assert.equal(result.partial, true);
  assert.equal(db.records.get('!all').counter, 1);
});

test('Twitch order settings round trip and delay validation', async () => {
  const { api } = await twitchFixture([]);
  const normalized = api.validateAndNormalizeInput({ name: 'Ordered', trigger: '!all', triggerType: 'command', responses: ['A', 'B'], responseMode: 'all', probability: 100, avoidImmediateRepeat: true });
  assert.equal(normalized.responseMode, 'all');
  assert.equal(normalized.interResponseDelaySeconds, 1);
  assert.equal(normalized.avoidImmediateRepeat, false);
  assert.deepEqual(api.commandToClient({ ...normalized, _id: '1' }).responses, ['A', 'B']);
  assert.equal(normalizeInterResponseDelay(1.25), 1.25);
  assert.equal(sequenceDelayMs({}), 1000);
  for (const bad of [0, 31, -1, 'abc']) assert.throws(() => normalizeInterResponseDelay(bad), /Delay between responses/);
});

async function youtubeFixture(initial, options = {}) {
  const commands = initial.map((item) => ({ ...item, triggers: [item.trigger] }));
  const db = fakeCommands(commands);
  const { createYouTubeCommandManager } = loadManager('../services/youtubeCommands', {
    '../models/YouTubeCustomCommand': db,
    '../models/YouTubeCustomCommandSettings': { findOne: () => ({ lean: async () => ({ globalCooldownSeconds: options.global ?? 0 }) }) },
    '../models/YouTubeNativeCommandConfig': { findOne: () => ({ lean: async () => null }) },
    '../config/app': { YOUTUBE_COMMANDS_URL: 'https://example.com/commands' }
  });
  const events = [];
  const manager = createYouTubeCommandManager({ channelKey: 'test',
    sleep: async (ms) => events.push(['delay', ms]),
    sendMessage: async (chat, text) => { events.push(['single', chat, text]); return { sent: true }; },
    sendSequence: async (chat, texts, opts) => { events.push(['sequence', chat, texts, opts]); return { sent: true, sentCount: texts.length }; }, ...options });
  await manager.reload();
  return { db, manager, events, run: (message, chat = 'chat1', author = { displayName: 'Alice' }) => manager.handleTextMessage({ liveChatId: chat, message, author }) };
}

test('YouTube mode sends one ordered batch, uses the same counter and leaves weighted mode alone', async () => {
  const { run, db, events } = await youtubeFixture([
    command('!all', ['first $(user) $(count)', 'second $(query) $(count)', 'third'], { responseDelaySeconds: 2, interResponseDelaySeconds: 1.5 }),
    command('!weighted', ['only', 'wrong'], { responseMode: 'weighted', responseWeights: [1, 0] })
  ]);
  const result = await run('!all hello');
  assert.equal(result.responsesCompleted, 3);
  assert.deepEqual(events, [['delay', 2000], ['sequence', 'chat1', ['first Alice 1', 'second hello 1', 'third'], { delayMs: 1500 }]]);
  assert.equal(db.records.get('!all').counter, 1);
  await run('!weighted');
  assert.deepEqual(events[2], ['single', 'chat1', 'only']);
});

test('YouTube ordered invocation locks only its own chat and applies cooldown after completion', async () => {
  let release, started;
  const entered = new Promise((resolve) => { started = resolve; });
  const { run } = await youtubeFixture([command('!all', ['one', 'two'], { cooldownSeconds: 60 })], { global: 5, sendSequence: async (chat, texts) => {
    if (chat === 'chat1') { started(); await new Promise((resolve) => { release = resolve; }); }
    return { sent: true, sentCount: texts.length };
  } });
  const running = run('!all'); await entered;
  assert.equal((await run('!all')).reason, 'sequence-in-progress');
  assert.equal((await run('!all', 'chat2')).responsesCompleted, 2);
  release(); await running;
  assert.equal((await run('!all')).reason, 'global-cooldown');
});

test('YouTube queue preserves exact order and delays across reconnects and retry', async (t) => {
  let now = 10000, state = 'connected', rejectNext = true;
  const attempts = [], confirmed = [];
  const queue = createYouTubeDeliveryQueue({ now: () => now, getWorkerState: () => state, warn: () => {}, sendNow: async (_, text) => {
    attempts.push([text, now]);
    if (text === 'B' && rejectNext) { rejectNext = false; throw Object.assign(Error('transient'), { status: 429 }); }
    confirmed.push(text);
    return {};
  } });
  t.after(() => queue.clearAll());
  const pending = queue.deliverSequence('chat1', ['A', 'B', 'C'], { delayMs: 2000 });
  await new Promise(setImmediate);
  assert.deepEqual(confirmed, ['A']);
  now += 1999; await queue.flush('chat1'); assert.deepEqual(confirmed, ['A']);
  now += 1; state = 'reconnecting'; await queue.flush('chat1'); assert.deepEqual(confirmed, ['A']);
  state = 'connected'; await queue.flush('chat1'); assert.deepEqual(attempts.map((x) => x[0]), ['A', 'B']);
  now += 29999; await queue.flush('chat1'); assert.deepEqual(confirmed, ['A']);
  now += 1; await queue.flush('chat1'); assert.deepEqual(confirmed, ['A', 'B']);
  now += 2000; await queue.flush('chat1');
  const result = await pending;
  assert.deepEqual(confirmed, ['A', 'B', 'C']);
  assert.equal(result.sentCount, 3);
  assert.equal(result.partial, false);
});

test('YouTube queue stops remaining messages on permanent failure or disabled chat', async (t) => {
  let now = 10000, state = 'connected';
  const messages = [];
  const queue = createYouTubeDeliveryQueue({ now: () => now, getWorkerState: () => state, warn: () => {}, sendNow: async (_, text) => {
    messages.push(text); if (text === 'B') throw Object.assign(Error('quota or forbidden'), { status: 403 });
  } });
  t.after(() => queue.clearAll());
  const pending = queue.deliverSequence('chat1', ['A', 'B', 'C']);
  await new Promise(setImmediate); now += 1000; await queue.flush('chat1');
  assert.equal((await pending).sentCount, 1);
  assert.deepEqual(messages, ['A', 'B']);
  state = 'reconnecting';
  const queued = queue.deliverSequence('chat2', ['D', 'E']);
  queue.dropChatKind('chat2', 'command');
  assert.equal((await queued).reason, 'delivery-disabled');
});
