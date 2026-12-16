'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTemporaryVipManager, normalizeDuration, normalizeEntitlement, normalizeReward, normalizeSettings, rewardBody, VERIFICATION_MAX_AGE_MS, NOTICE_LIFETIME_MS, MAX_ELIGIBILITY_HISTORY } = require('../services/temporaryVips');
const { DEFAULT_VIP_RESPONSES } = require('../services/vipResponses');
const { createTwitchVipApi } = require('../services/twitchVipApi');
const legacyClaimedFirst = require('./fixtures/v37.9.1-first-claimed.json');

const clone = (value) => value == null ? value : structuredClone(value);
const apiError = (message, status, extra = {}) => Object.assign(new Error(message), { status, deliveryState: 'NOT_SENT', ...extra });
function memoryStore(clock) {
  const docs = new Map();
  const key = (kind, id) => `${kind}:${id}`;
  function matches(doc, fields) {
    return Object.entries(fields).every(([field, expected]) => {
      if (field === '$or') return expected.some((condition) => matches(doc, condition));
      if (field === '$and') return expected.every((condition) => matches(doc, condition));
      if (field.startsWith('$')) throw new Error(`Unsupported test query operator: ${field}`);
      const actual = doc[field];
      if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
        return Object.entries(expected).every(([operator, value]) => {
          if (operator === '$in') return value.some((entry) => entry == null ? actual == null : entry === actual);
          if (operator === '$lte') return actual != null && +new Date(actual) <= +new Date(value);
          if (operator === '$lt') return actual != null && +new Date(actual) < +new Date(value);
          if (operator === '$gte') return actual != null && +new Date(actual) >= +new Date(value);
          if (operator === '$gt') return actual != null && +new Date(actual) > +new Date(value);
          throw new Error(`Unsupported test query operator: ${operator}`);
        });
      }
      return expected instanceof Date ? actual != null && +new Date(actual) === +expected :
        expected === null ? actual == null : actual === expected;
    });
  }
  return {
    docs, fault: null, async initialize() {},
    async count(kind, fields) { return (await this.list(kind, fields, { limit: Infinity })).length; },
    async get(kind, id) { return clone(docs.get(key(kind, id)) || null); },
    async insert(kind, id, value) {
      if (!docs.has(key(kind, id))) docs.set(key(kind, id), { ...clone(value), id, createdAt: new Date(clock.value), updatedAt: new Date(clock.value) });
      return this.get(kind, id);
    },
    async set(kind, id, value) {
      if (this.fault) await this.fault('before', kind, id, value);
      docs.set(key(kind, id), { createdAt: new Date(clock.value), ...docs.get(key(kind, id)), ...clone(value), id, updatedAt: new Date(clock.value) });
      if (this.fault) await this.fault('after', kind, id, value);
      return this.get(kind, id);
    },
    async list(kind, fields = {}, { limit = 1000, sort = { createdAt: 1 } } = {}) {
      const rows = [...docs.entries()].filter(([id, row]) => id.startsWith(`${kind}:`) && matches(row, fields)).map(([, row]) => clone(row));
      rows.sort((a, b) => {
        for (const [field, direction] of Object.entries(sort)) {
          const order = a[field] == null ? (b[field] == null ? 0 : -1) : b[field] == null ? 1 :
            (a[field] > b[field]) - (a[field] < b[field]);
          if (order) return order * direction;
        }
        return 0;
      });
      return rows.slice(0, limit);
    }
  };
}
async function fixture(options = {}) {
  const clock = { value: Date.parse('2026-12-09T12:00:00Z') };
  const store = memoryStore(clock);
  const collectionTimers = options.collectionTimers ? options.collectionTimers(clock) : {};
  const vips = new Map();
  const rewards = new Map();
  const requests = new Map();
  const calls = [];
  const faults = {};
  const notices = [];
  const noticeLedger = new Map();
  const stream = { value: options.stream || null };
  const user = (id) => ({ user_id: id, user_login: `viewer${id}`, user_name: `Viewer${id}` });
  async function before(method, ...args) {
    calls.push([method, ...clone(args)]);
    if (faults[method]) return faults[method](...args);
  }
  const api = {
    async getStream() { await before('getStream'); return clone(stream.value); },
    async getAuthorizationStatus() { await before('auth'); return { ready: true, authorized: true, stored: true, broadcasterId: '99', scopes: ['channel:manage:vips', 'channel:manage:redemptions'], missingScopes: [], canManageVips: true, canManageRewards: true }; },
    async listVips() { await before('listVips'); return clone([...vips.values()]); },
    async getVip(id) { await before('getVip', id); return clone(vips.get(id) || null); },
    async addVip(id) { await before('addVip', id); if (vips.has(id)) throw apiError('Already VIP', 422); vips.set(id, user(id)); return true; },
    async removeVip(id) { await before('removeVip', id); vips.delete(id); return true; },
    async resolveUser(login) { await before('resolveUser', login); return { id: '11', login, display_name: login }; },
    async listRewards() { await before('listRewards'); return clone([...rewards.values()]); },
    async createReward(body) { await before('createReward', body); const row = { id: `reward${rewards.size + 1}`, ...clone(body) }; rewards.set(row.id, row); return clone(row); },
    async updateReward(id, body) { await before('updateReward', id, body); const row = { ...rewards.get(id), ...clone(body), id }; rewards.set(id, row); return clone(row); },
    async listRedemptions(id) { await before('listRedemptions', id); return clone([...requests.values()].filter((row) => row.reward.id === id && row.status === 'UNFULFILLED')); },
    async getRedemption(rewardId, id) { await before('getRedemption', rewardId, id); const row = requests.get(id); if (!row) throw apiError('Unknown redemption', 404); return clone(row); },
    async updateRedemption(rewardId, id, status) { await before('updateRedemption', rewardId, id, status); const row = requests.get(id); if (!row || row.status !== 'UNFULFILLED') throw apiError('Not unfulfilled', 404); row.status = status; return clone(row); }
  };
  const lockTails = new Map();
  const withLock = (key, fn) => {
    const next = (lockTails.get(key) || Promise.resolve()).catch(() => {}).then(() => fn({ async assertOwned() {} }));
    lockTails.set(key, next);
    return next;
  };
  const operationContext = { async assertOperation() {}, runOperation: (fn) => fn(), detached: (fn) => fn() };
  const managerOptions = { channelName: 'test', getBroadcasterId: options.getBroadcasterId || (async () => '99'), api, store,
    now: () => clock.value, withLock, operationContext, logger: { warn() {} },
    ...collectionTimers,
    canGrantBoosterVip: async (input) => faults.canGrantBoosterVip ? faults.canGrantBoosterVip(input) : true,
    canRemoveBoosterVip: async (input) => faults.canRemoveBoosterVip ? faults.canRemoveBoosterVip(input) : true,
    sendResponseNotice: async (notice) => {
      const safe = { ...notice }; delete safe.beforeSend;
      calls.push(['sendResponseNotice', clone(safe)]);
      if (faults.sendResponseNotice) await faults.sendResponseNotice(notice);
      if (notice.beforeSend && !await notice.beforeSend()) throw apiError('Obsolete notice', 409, { noticeObsolete: true });
      notices.push(clone(safe));
      noticeLedger.set(notice.key, { state: 'sent', sentAt: new Date(clock.value) });
      return { sent: true };
    },
    getResponseNoticeStatus: async (key) => {
      if (faults.getResponseNoticeStatus) await faults.getResponseNoticeStatus(key);
      return clone(noticeLedger.get(key) || null);
    }
  };
  let manager = createTemporaryVipManager(managerOptions);
  const duration = options.duration || { durationAmount: 7, durationUnit: 'days', durationSeconds: 604800 };
  await store.insert('reward', 'reward1', { rewardId: 'reward1', broadcasterId: '99', title: '7 Day VIP', cost: 50000, prompt: '', enabled: true, paused: false,
    ...(options.responses ? { responses: options.responses } : {}), ...(options.responseMode ? { responseMode: options.responseMode } : {}),
    ...(duration.vipType === 'stream_session' ? { maxPerStream: options.maxPerStream ?? 1 } : {}), ...duration });
  rewards.set('reward1', { id: 'reward1', title: '7 Day VIP', cost: 50000, prompt: '', is_enabled: true, is_paused: false, should_redemptions_skip_request_queue: false });
  function event(id = 'redeem1', userId = '11', timestamp = new Date(clock.value)) {
    const row = { id, broadcaster_user_id: '99', broadcaster_id: '99', user_id: userId,
      user_login: `viewer${userId}`, user_name: `Viewer${userId}`, status: 'UNFULFILLED', redeemed_at: timestamp.toISOString(),
      reward: { id: 'reward1', title: '7 Day VIP', cost: 50000 } };
    requests.set(id, clone(row));
    return row;
  }
  return { clock, store, vips, rewards, requests, calls, faults, api, user, event, manager, notices, noticeLedger, stream, collectionTimers,
    live(id = '100', startedAt = clock.value - 1000) { stream.value = { id, user_id: '99', type: 'live', started_at: new Date(startedAt).toISOString() }; return stream.value; },
    offline() { stream.value = null; },
    restart() { manager.quiesce(); manager = createTemporaryVipManager(managerOptions); this.manager = manager; return manager; },
    count(method) { return calls.filter((call) => call[0] === method).length; } };
}

const enabledResponses = () => ({ ...DEFAULT_VIP_RESPONSES, enabled: true });
const oneMinute = () => ({ durationAmount: 1, durationUnit: 'minutes', durationSeconds: 60 });
async function streamFixture(options = {}) {
  const f = await fixture({ ...options, duration: { vipType: 'stream_session', durationAmount: null, durationUnit: null, durationSeconds: null } });
  f.live();
  return f;
}
async function deployedLegacyFirst(downtimeMs = 90000) {
  // This fixture was produced by the actual v37.9.1 manager and serialized
  // before the refactor. Restore BSON dates, not prior-process object references.
  const saved = JSON.parse(JSON.stringify(legacyClaimedFirst), (_key, value) =>
    value && typeof value === 'object' && Object.keys(value).length === 1 && typeof value.$date === 'string'
      ? new Date(value.$date) : value);
  const f = await fixture();
  f.clock.value = saved.clock + downtimeMs;
  f.stream.value = saved.stream;
  for (const [map, entries] of [[f.store.docs, saved.documents], [f.vips, saved.twitchVips],
    [f.rewards, saved.twitchRewards], [f.requests, saved.twitchRequests]]) {
    map.clear();
    for (const [key, value] of entries) map.set(key, value);
  }
  const upstream = f.api.getStream;
  const streamApi = createTwitchVipApi({
    getBroadcasterId: async () => '99', getClientId: () => 'test-app',
    getStoredAuth: async () => ({ twitchUserId: '99', accessToken: 'test-token' }),
    fetchImpl: async () => {
      const live = await upstream();
      return new Response(JSON.stringify({ data: live ? [live] : [], pagination: live ? { cursor: 'IA' } : {} }), { status: 200 });
    },
    now: () => f.clock.value
  });
  f.api.getStream = streamApi.getStream;
  return { ...f, legacy: saved.expected };
}
// Lifecycle tests explicitly wait out First's real collection gate. Race tests
// below call the raw APIs and drive the clock themselves so no ordering is hidden.
async function collectedRedemption(f, event = f.event()) {
  const initial = await f.manager.handleRedemption(event);
  const deadline = +new Date(initial.firstCollectionEndsAt || 0);
  if (initial.status !== 'pending' || deadline <= f.clock.value) return initial;
  assert.equal(deadline - f.clock.value <= 2000, true, 'only the First collection delay is advanced');
  f.clock.value = deadline;
  return f.manager.handleRedemption(event);
}
function controlledCollectionTimers(clock) {
  const tasks = new Set();
  return {
    setCollectionTimeout(fn, delay) {
      const task = { fn, at: clock.value + delay, unref() { return this; } };
      tasks.add(task);
      return task;
    },
    clearCollectionTimeout(task) { tasks.delete(task); },
    deadlines() { return [...tasks].map((task) => task.at).sort((a, b) => a - b); },
    advance(ms) {
      clock.value += ms;
      for (const task of [...tasks].sort((a, b) => a.at - b.at)) {
        if (task.at > clock.value || !tasks.delete(task)) continue;
        task.fn();
      }
    }
  };
}
async function drainScheduledWork() {
  // Let the real setImmediate wake and all promise-only fake API calls finish;
  // never invoke maintenance here, since that would conceal a missing timer.
  for (let index = 0; index < 3; index++) await new Promise((resolve) => setImmediate(resolve));
}
async function syncBooster(f, eligible = true, overrides = {}) {
  if (!Object.hasOwn(overrides, 'observedAt')) f.clock.value += 1;
  return f.manager.syncBoosterEntitlement({ sourceId: '100000000000000001:link-a:1', guildId: '100000000000000001',
    discordUserId: '200000000000000001', twitchUserId: '11', username: 'viewer11', displayName: 'Viewer11',
    eligible, observedAt: new Date(f.clock.value), removalGraceMinutes: 0, ...overrides });
}
async function legacyConfirmedChange(f, { id = 'redeem2', mode = 'extend', phase = 'confirmed' } = {}) {
  const previous = await f.store.get('grant', '11');
  await f.manager.acceptRedemption(f.event(id));
  await f.store.set('redemption', id, { status: 'granting', phase, mode, baseRevision: previous.revision,
    baseGrantLastOperationId: previous.lastOperationId, grantedAt: previous.grantedAt, previousExpiresAt: previous.expiresAt,
    plannedExpiresAt: mode === 'upgrade' ? null : new Date(+previous.expiresAt + 604800000),
    vipType: mode === 'upgrade' ? 'permanent' : 'temporary', durationAmount: mode === 'upgrade' ? null : 7,
    durationUnit: mode === 'upgrade' ? null : 'days', durationSeconds: mode === 'upgrade' ? null : 604800,
    responseSnapshot: undefined, responseCheckPending: false, applied: false });
}

test('durations support whole minutes, hours, days, and weeks with a 365-day limit', () => {
  assert.equal(normalizeDuration({ durationAmount: 1, durationUnit: 'minutes' }).durationSeconds, 60);
  assert.equal(normalizeDuration({ durationAmount: 24, durationUnit: 'hours' }).durationSeconds, 86400);
  assert.equal(normalizeDuration({ durationAmount: 4, durationUnit: 'weeks' }).durationSeconds, 28 * 86400);
  assert.equal(normalizeDuration({ durationAmount: 365, durationUnit: 'days' }).durationSeconds, 365 * 86400);
  for (const input of [{ durationAmount: 0, durationUnit: 'days' }, { durationAmount: 1.5, durationUnit: 'hours' },
    { durationAmount: 366, durationUnit: 'days' }, { durationAmount: 53, durationUnit: 'weeks' }, { durationAmount: 1, durationUnit: 'months' }]) assert.throws(() => normalizeDuration(input));
  const config = normalizeReward({ title: 'VIP', cost: 100, durationAmount: 7, durationUnit: 'days' });
  assert.equal(rewardBody(config).should_redemptions_skip_request_queue, false);
  assert.throws(() => normalizeReward({ ...config, globalCooldownSeconds: 604801 }));
});

test('successful redemption saves expiry before fulfillment and duplicate deliveries apply only once', async () => {
  const f = await fixture();
  f.faults.updateRedemption = async (_reward, _id, status) => {
    assert.equal(status, 'FULFILLED');
    const grant = await f.store.get('grant', '11');
    assert.equal(grant.managed, true);
    assert.equal(grant.status, 'active');
    assert.equal(+grant.expiresAt, f.clock.value + 7 * 86400000);
  };
  const event = f.event();
  await Promise.all([f.manager.handleRedemption(event), f.manager.handleRedemption(event)]);
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.count('updateRedemption'), 1);
  assert.equal((await f.store.get('redemption', event.id)).status, 'fulfilled');
  await f.manager.handleRedemption(event);
  assert.equal(f.count('addVip'), 1);
});

test('repeat redemptions are refunded without extending the existing expiry', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  const first = +(await f.store.get('grant', '11')).expiresAt;
  f.clock.value += 3600000;
  assert.equal((await f.manager.handleRedemption(f.event('redeem2'))).status, 'refunded');
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, first);
  assert.equal((await f.store.get('redemption', 'redeem2')).failureReason, 'alreadyTemporary');
  assert.equal(f.count('addVip'), 1);
});

test('existing permanent VIP is protected and receives a confirmed points refund', async () => {
  const f = await fixture();
  f.vips.set('11', f.user('11'));
  const result = await f.manager.handleRedemption(f.event());
  assert.equal(result.status, 'refunded');
  assert.equal(f.requests.get('redeem1').status, 'CANCELED');
  assert.equal(await f.store.get('grant', '11'), null);
  f.clock.value += 20 * 86400000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.count('addVip'), 0);
  assert.equal(f.count('removeVip'), 0);
});

test('make permanent cancels expiry and a later reward cannot take ownership again', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  await f.manager.makePermanent('11');
  f.clock.value += 10 * 86400000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.count('removeVip'), 0);
  assert.equal((await f.store.get('grant', '11')).expiresAt, null);
  assert.equal((await f.manager.handleRedemption(f.event('redeem2'))).status, 'refunded');
  assert.equal(f.count('addVip'), 1);
});

test('no available VIP slots rejects the queued request and refunds points', async () => {
  const f = await fixture();
  f.faults.addVip = () => { throw apiError('No VIP slots available', 409); };
  const result = await f.manager.handleRedemption(f.event());
  assert.equal(result.status, 'refunded');
  assert.match(result.lastError, /slots/);
  assert.equal(f.requests.get('redeem1').status, 'CANCELED');
  assert.equal(await f.store.get('grant', '11'), null);
});

test('failed refund remains pending and survives restart without repeating VIP assignment', async () => {
  const f = await fixture();
  f.faults.addVip = () => { throw apiError('No VIP slots available', 409); };
  f.faults.updateRedemption = () => { throw apiError('Twitch unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  assert.equal((await f.manager.handleRedemption(f.event())).status, 'refund_pending');
  assert.equal(f.requests.get('redeem1').status, 'UNFULFILLED');
  delete f.faults.updateRedemption;
  f.clock.value += 60000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'refunded');
  assert.equal(f.count('addVip'), 1);
});

test('lost refund response is reconciled through the authoritative canceled status', async () => {
  const f = await fixture();
  f.vips.set('11', f.user('11'));
  f.faults.updateRedemption = (_reward, id, status) => { f.requests.get(id).status = status; throw apiError('Response lost', 502, { deliveryState: 'UNKNOWN' }); };
  assert.equal((await f.manager.handleRedemption(f.event())).status, 'refunded');
});

test('unknown Add VIP outcome never becomes a managed badge; rejection preserves it', async () => {
  const f = await fixture();
  f.faults.addVip = (id) => { f.vips.set(id, f.user(id)); throw apiError('Response lost', 502, { deliveryState: 'UNKNOWN' }); };
  assert.equal((await f.manager.handleRedemption(f.event())).status, 'review');
  assert.equal(await f.store.get('grant', '11'), null);
  f.clock.value += 20 * 86400000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.count('removeVip'), 0);
  await assert.rejects(f.manager.retryRedemption('redeem1'), /currently a VIP/);
  assert.equal((await f.manager.rejectRedemption('redeem1')).operation.status, 'refunded');
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
});

test('crash after Add VIP but before confirmed checkpoint holds for review on restart', async () => {
  const f = await fixture();
  let crashed = false;
  f.store.fault = (stage, kind, _id, patch) => {
    if (!crashed && stage === 'before' && kind === 'redemption' && patch.phase === 'confirmed') { crashed = true; throw new Error('database unavailable'); }
  };
  await assert.rejects(f.manager.handleRedemption(f.event()), /database/);
  f.store.fault = null;
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'review');
  assert.equal(await f.store.get('grant', '11'), null);
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.count('removeVip'), 0);
});

test('crash after durable grant write resumes settlement without another extension or add', async () => {
  const f = await fixture();
  let crashed = false;
  f.store.fault = (stage, kind, _id, patch) => {
    if (!crashed && stage === 'after' && kind === 'grant' && patch.status === 'active') { crashed = true; throw new Error('lost database reply'); }
  };
  await assert.rejects(f.manager.handleRedemption(f.event()), /database/);
  const originalExpiry = +(await f.store.get('grant', '11')).expiresAt;
  f.clock.value += 60000;
  f.store.fault = null;
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfilled');
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, originalExpiry);
  assert.equal(f.count('addVip'), 1);
});

test('expiry runs offline and removes overdue VIP after a restart', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  f.clock.value += 8 * 86400000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
  assert.equal((await f.store.get('grant', '11')).status, 'expired');
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.count('removeVip'), 1);
});

test('failed expiry persists a removal retry and does not forget the obligation', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  f.clock.value += 8 * 86400000;
  f.faults.removeVip = () => { throw apiError('Rate limited', 429, { retryable: true, retryAfterMs: 60000 }); };
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('grant', '11')).status, 'revoke_pending');
  delete f.faults.removeVip;
  f.clock.value += 61000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
  assert.equal((await f.store.get('grant', '11')).status, 'expired');
});

test('a delayed one-minute grant receives a full minute after a rate-limit retry', async () => {
  const f = await fixture({ duration: { durationAmount: 1, durationUnit: 'minutes', durationSeconds: 60 } });
  f.faults.addVip = () => { throw apiError('Rate limited', 429, { retryable: true, retryAfterMs: 120000 }); };
  assert.equal((await f.manager.handleRedemption(f.event())).status, 'granting');
  delete f.faults.addVip;
  f.clock.value += 600000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, f.clock.value + 60000);
  assert.equal(f.vips.has('11'), true);
});

test('an unapplied legacy prepared extension refunds instead of becoming a later VIP', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  await legacyConfirmedChange(f, { phase: 'prepared' });
  f.vips.delete('11');
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem2')).status, 'refunded');
  assert.equal(f.requests.get('redeem2').status, 'CANCELED');
  assert.equal(f.count('addVip'), 1);
});

test('external cancellation still reverses a historically confirmed extension', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  const original = +(await f.store.get('grant', '11')).expiresAt;
  f.faults.updateRedemption = () => { throw apiError('Unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  await legacyConfirmedChange(f);
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem2')).status, 'fulfill_pending');
  f.requests.get('redeem2').status = 'CANCELED';
  f.clock.value += 60000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, original);
  assert.equal(f.count('removeVip'), 0);
  assert.equal((await f.store.get('redemption', 'redeem2')).status, 'refunded');
});

test('canceled assigned VIP removal survives a rate-limit failure and restart', async () => {
  const f = await fixture();
  f.faults.updateRedemption = () => { throw apiError('Unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  await f.manager.handleRedemption(f.event());
  f.requests.get('redeem1').status = 'CANCELED';
  f.faults.removeVip = () => { throw apiError('Rate limited', 429, { retryable: true }); };
  f.clock.value += 60000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('grant', '11')).status, 'revoke_pending');
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfill_pending');
  delete f.faults.removeVip;
  f.clock.value += 120000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'refunded');
  assert.equal(f.vips.has('11'), false);
});

test('canceled extension rollback is idempotent when its receipt checkpoint fails', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  const original = +(await f.store.get('grant', '11')).expiresAt;
  f.faults.updateRedemption = () => { throw apiError('Unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  await legacyConfirmedChange(f);
  await f.manager.runMaintenance({ scan: false });
  f.requests.get('redeem2').status = 'CANCELED';
  let crashed = false;
  f.store.fault = (stage, kind, id, patch) => {
    if (!crashed && stage === 'before' && kind === 'redemption' && id === 'redeem2' && patch.status === 'refunded') { crashed = true; throw new Error('crash'); }
  };
  f.clock.value += 60000;
  await assert.rejects(f.manager.runMaintenance({ scan: false }), /crash/);
  f.store.fault = null;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, original);
  assert.equal((await f.store.get('redemption', 'redeem2')).status, 'refunded');
});

test('queue fulfillment outage does not prevent the badge from expiring', async () => {
  const f = await fixture({ duration: { durationAmount: 1, durationUnit: 'minutes', durationSeconds: 60 } });
  f.faults.updateRedemption = () => { throw apiError('Unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  await f.manager.handleRedemption(f.event());
  f.clock.value += 120000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
  assert.equal((await f.store.get('grant', '11')).status, 'expired');
  delete f.faults.updateRedemption;
  f.clock.value += 120000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfilled');
  assert.equal(f.count('addVip'), 1);
});

test('duration edits preserve old backlog rewards by their original redemption time', async () => {
  const f = await fixture();
  const oldEvent = f.event();
  f.clock.value += 60000;
  await f.manager.updateReward('reward1', { durationAmount: 1, durationUnit: 'days' });
  await f.manager.acceptRedemption(oldEvent);
  const newEvent = f.event('redeem2', '12');
  await f.manager.acceptRedemption(newEvent);
  assert.equal((await f.store.get('redemption', 'redeem1')).durationSeconds, 7 * 86400);
  assert.equal((await f.store.get('redemption', 'redeem2')).durationSeconds, 86400);
  f.clock.value += 60000;
  await f.manager.updateReward('reward1', { durationAmount: 2, durationUnit: 'days' });
  await f.manager.acceptRedemption(newEvent);
  assert.equal((await f.store.get('redemption', 'redeem2')).durationSeconds, 86400);
});

test('reward creation stays disabled until a persistent mapping exists and preserves request queue', async () => {
  const f = await fixture();
  f.faults.createReward = (body) => { assert.equal(body.is_enabled, false); assert.equal(body.should_redemptions_skip_request_queue, false); };
  f.faults.updateReward = async (id, body) => { assert.ok(await f.store.get('reward', id)); assert.equal(body.should_redemptions_skip_request_queue, false); };
  const result = await f.manager.createReward({ title: 'Hour VIP', cost: 500, durationAmount: 1, durationUnit: 'hours', enabled: true });
  assert.equal(result.reward.enabled, true);
  assert.equal(result.reward.durationSeconds, 3600);
});

test('disabled reward orphan after failed database save can be configured without another create', async () => {
  const f = await fixture();
  f.store.fault = (stage, kind, id) => { if (stage === 'before' && kind === 'reward' && id === 'reward2') throw new Error('database unavailable'); };
  await assert.rejects(f.manager.createReward({ title: 'Hour VIP', cost: 500, durationAmount: 1, durationUnit: 'hours' }), /disabled Twitch reward was created/);
  assert.equal(f.rewards.get('reward2').is_enabled, false);
  f.store.fault = null;
  const state = await f.manager.getState();
  assert.equal(state.rewards.find((row) => row.rewardId === 'reward2').configured, false);
  await f.manager.updateReward('reward2', { durationAmount: 1, durationUnit: 'hours', enabled: true });
  assert.equal(f.count('createReward'), 1);
  assert.equal(f.rewards.get('reward2').is_enabled, true);
});

test('webhook acceptance is DB-only and rejects another broadcaster reward event', async () => {
  const f = await fixture();
  const event = f.event();
  assert.equal((await f.manager.acceptRedemption(event)).accepted, true);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.manager.acceptRedemption({ ...event, id: 'wrong', broadcaster_user_id: '999' })).ignored, true);
  assert.equal(await f.store.get('redemption', 'wrong'), null);
});

test('queue scan recovers a missed EventSub delivery and grants it once', async () => {
  const f = await fixture();
  f.event();
  await f.manager.runMaintenance();
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfilled');
  await f.manager.runMaintenance();
  assert.equal(f.count('addVip'), 1);
});

test('concurrent extension and expiry cannot revoke a newly extended temporary VIP', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  f.clock.value += 7 * 86400000;
  await Promise.all([f.manager.extend('11', { durationAmount: 1, durationUnit: 'days' }), f.manager.runMaintenance({ scan: false })]);
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, f.clock.value + 86400000);
});

test('old unresolved operations stay visible beyond the recent history limit', async () => {
  const f = await fixture();
  await f.store.insert('redemption', 'old-review', { status: 'review', userId: '11', username: 'viewer11', source: 'redemption', lastError: 'Needs review' });
  for (let i = 0; i < 210; i++) { f.clock.value++; await f.store.insert('redemption', `done-${i}`, { status: 'fulfilled', userId: '12', username: 'viewer12' }); }
  const state = await f.manager.getState();
  assert.equal(state.redemptions[0].redemptionId, 'old-review');
  assert.equal(state.redemptions[0].canRetry, true);
});

test('start schedules recovery without requiring OAuth or waiting for Twitch', async () => {
  const f = await fixture();
  f.faults.auth = () => { throw new Error('OAuth unavailable'); };
  f.faults.listVips = () => { throw new Error('OAuth unavailable'); };
  f.faults.listRewards = () => { throw new Error('OAuth unavailable'); };
  await f.manager.start();
  assert.equal(f.manager.status().running, true);
  await f.manager.stop();
  assert.equal(f.manager.status().running, false);
  const state = await f.manager.getState();
  assert.equal(state.rewards.length, 1);
  assert.ok(state.errors.some((row) => /OAuth/.test(row)));
});

test('uncertain VIP removal cannot be converted into a claimed permanent badge', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  f.faults.removeVip = () => { throw apiError('Removal response lost', 502, { deliveryState: 'UNKNOWN' }); };
  await f.manager.revoke('11');
  assert.equal((await f.store.get('grant', '11')).status, 'revoke_pending');
  await assert.rejects(f.manager.makePermanent('11'), /pending removal/);
  const state = await f.manager.getState();
  assert.equal(state.vips.find((row) => row.userId === '11').canMakePermanent, false);
});

test('saved operation and grant identities prevent actions on a different broadcaster', async () => {
  const f = await fixture();
  await f.manager.acceptRedemption(f.event());
  await f.store.set('redemption', 'redeem1', { broadcasterId: '100' });
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'review');
  assert.equal(f.count('addVip'), 0);
  const other = await fixture();
  await other.manager.handleRedemption(other.event());
  await other.store.set('grant', '11', { broadcasterId: '100' });
  other.clock.value += 8 * 86400000;
  await other.manager.runMaintenance({ scan: false });
  assert.equal(other.count('removeVip'), 0);
  assert.match((await other.store.get('grant', '11')).lastError, /different broadcaster/);
});

test('failed live authorization check disables the relevant controls without disabling valid refunds', async () => {
  const f = await fixture();
  f.faults.listVips = () => { throw apiError('Reconnect Twitch VIP permissions', 401, { reauthorizationRequired: true }); };
  const state = await f.manager.getState();
  assert.equal(state.authorization.ready, false);
  assert.equal(state.authorization.canManageVips, false);
  assert.equal(state.authorization.canManageRewards, true);
  assert.match(state.authorization.error, /Reconnect/);
});

async function permanentReward(f) {
  await f.manager.updateReward('reward1', { vipType: 'permanent', title: 'Permanent VIP' });
}
async function unknownAssignment(f, { present = true, id = 'redeem1' } = {}) {
  f.faults.addVip = (userId) => {
    if (present) f.vips.set(userId, f.user(userId));
    throw apiError('Assignment response lost', 502, { deliveryState: 'UNKNOWN' });
  };
  assert.equal((await collectedRedemption(f, f.event(id))).status, 'review');
  delete f.faults.addVip;
}
const mutationCount = (f) => f.calls.filter(([method]) => ['addVip', 'removeVip', 'createReward', 'updateReward', 'updateRedemption'].includes(method)).length;

test('permanent entitlement needs no duration while unsupported VIP types are rejected', () => {
  assert.deepEqual(normalizeEntitlement({ vipType: 'permanent' }), {
    vipType: 'permanent', durationAmount: null, durationUnit: null, durationSeconds: null
  });
  assert.equal(normalizeReward({ title: 'Permanent VIP', cost: 100, vipType: 'permanent' }).vipType, 'permanent');
  assert.throws(() => normalizeEntitlement({ vipType: 'forever' }), /VIP type/);
  assert.throws(() => normalizeEntitlement({ vipType: 'temporary' }), /Choose/);
});

test('new Permanent VIP redemption has no expiry, survives restarts, and can be explicitly revoked', async () => {
  const f = await fixture();
  await permanentReward(f);
  const result = await f.manager.handleRedemption(f.event());
  assert.equal(result.vipType, 'permanent');
  assert.equal(result.status, 'fulfilled');
  let grant = await f.store.get('grant', '11');
  assert.equal(grant.managed, true);
  assert.equal(grant.status, 'permanent');
  assert.equal(grant.expiresAt, null);
  f.clock.value += 1000 * 86400000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
  const state = await f.manager.getState();
  assert.equal(state.vips[0].vipType, 'permanent');
  assert.equal(state.vips[0].canRevoke, true);
  assert.equal(state.vips[0].canExtend, false);
  await f.manager.revoke('11');
  grant = await f.store.get('grant', '11');
  assert.equal(grant.status, 'revoked');
  assert.equal(f.vips.has('11'), false);
});

test('Permanent VIP repeats and existing untracked badges refund without taking ownership', async () => {
  const f = await fixture();
  await permanentReward(f);
  await f.manager.handleRedemption(f.event());
  assert.equal((await f.manager.handleRedemption(f.event('repeat'))).status, 'refunded');
  assert.equal(f.count('addVip'), 1);
  f.vips.set('12', f.user('12'));
  assert.equal((await f.manager.handleRedemption(f.event('outside', '12'))).status, 'refunded');
  assert.equal(await f.store.get('grant', '12'), null);
  assert.equal(f.vips.has('12'), true);
});

test('Permanent VIP reward refunds while Temporary VIP is active without upgrading it', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  f.clock.value += 60000;
  await permanentReward(f);
  const expiry = +(await f.store.get('grant', '11')).expiresAt;
  assert.equal((await f.manager.handleRedemption(f.event('upgrade'))).status, 'refunded');
  const grant = await f.store.get('grant', '11');
  assert.equal(grant.vipType, 'temporary');
  assert.equal(+grant.expiresAt, expiry);
  assert.equal((await f.store.get('redemption', 'upgrade')).failureReason, 'alreadyTemporary');
  assert.equal(f.count('addVip'), 1);
});

test('canceling a historically confirmed permanent upgrade still restores its temporary expiry', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  const expiry = +(await f.store.get('grant', '11')).expiresAt;
  f.clock.value += 60000;
  await permanentReward(f);
  f.faults.updateRedemption = () => { throw apiError('Settlement unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  await legacyConfirmedChange(f, { id: 'upgrade', mode: 'upgrade' });
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('grant', '11')).vipType, 'permanent');
  f.requests.get('upgrade').status = 'CANCELED';
  f.clock.value += 60000;
  await f.restart().runMaintenance({ scan: false });
  const restored = await f.store.get('grant', '11');
  assert.equal(restored.vipType, 'temporary');
  assert.equal(restored.status, 'active');
  assert.equal(+restored.expiresAt, expiry);
  assert.equal((await f.store.get('redemption', 'upgrade')).status, 'refunded');
  assert.equal(f.count('removeVip'), 0);
  f.clock.value = expiry + 1;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
});

test('canceling a newly assigned Permanent VIP removes only that confirmed badge', async () => {
  const f = await fixture();
  await permanentReward(f);
  f.faults.updateRedemption = () => { throw apiError('Settlement unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  await f.manager.handleRedemption(f.event());
  f.requests.get('redeem1').status = 'CANCELED';
  f.clock.value += 60000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'refunded');
  assert.equal(f.vips.has('11'), false);
  assert.equal(f.count('removeVip'), 1);
});

test('reward history preserves both temporary and permanent entitlements across edits', async () => {
  const f = await fixture();
  const temporary = f.event('old-temp');
  f.clock.value += 60000;
  await permanentReward(f);
  const permanent = f.event('old-permanent', '12');
  f.clock.value += 60000;
  await f.manager.updateReward('reward1', { vipType: 'temporary', durationAmount: 1, durationUnit: 'hours', title: 'Hour VIP' });
  const hourly = f.event('new-hour', '13');
  await f.manager.acceptRedemption(temporary);
  await f.manager.acceptRedemption(permanent);
  await f.manager.acceptRedemption(hourly);
  assert.equal((await f.store.get('redemption', 'old-temp')).vipType, 'temporary');
  assert.equal((await f.store.get('redemption', 'old-temp')).durationSeconds, 604800);
  assert.equal((await f.store.get('redemption', 'old-permanent')).vipType, 'permanent');
  assert.equal((await f.store.get('redemption', 'old-permanent')).durationSeconds, null);
  assert.equal((await f.store.get('redemption', 'new-hour')).durationSeconds, 3600);
});

test('failed or uncertain pause cannot install a timed downgrade behind a Permanent VIP reward', async () => {
  const f = await fixture();
  await permanentReward(f);
  f.faults.updateReward = (_id, body) => {
    if (body.is_paused === true) throw apiError('Pause response lost', 502, { deliveryState: 'UNKNOWN' });
  };
  await assert.rejects(f.manager.updateReward('reward1', { vipType: 'temporary', durationAmount: 1, durationUnit: 'minutes', title: 'Minute VIP' }), /did not confirm the reward pause/);
  assert.equal((await f.store.get('reward', 'reward1')).vipType, 'permanent');
  assert.equal(f.rewards.get('reward1').title, 'Permanent VIP');
});

test('post-pause database failure leaves a reward paused without changing its entitlement', async () => {
  const f = await fixture();
  await permanentReward(f);
  f.store.fault = (stage, kind, _id, patch) => {
    if (stage === 'before' && kind === 'reward' && patch.vipType === 'temporary') throw new Error('database unavailable');
  };
  await assert.rejects(f.manager.updateReward('reward1', { vipType: 'temporary', durationAmount: 1, durationUnit: 'minutes', title: 'Minute VIP' }), /database unavailable/);
  assert.equal(f.rewards.get('reward1').is_paused, true);
  assert.equal((await f.store.get('reward', 'reward1')).vipType, 'permanent');
});

test('manual Permanent VIP grant and legacy explicit permanent state remain manually revocable', async () => {
  const f = await fixture();
  const result = await f.manager.grant({ username: 'viewer11', vipType: 'permanent' });
  assert.equal(result.operation.vipType, 'permanent');
  assert.equal((await f.store.get('grant', '11')).expiresAt, null);
  await f.store.set('grant', '11', { vipType: undefined, status: 'permanent', managed: false });
  const state = await f.manager.getState();
  assert.equal(state.vips[0].vipType, 'permanent');
  assert.equal(state.vips[0].canRevoke, true);
  await f.manager.revoke('11');
  assert.equal(f.vips.has('11'), false);
});

test('outside Permanent VIP removal resumes after crashing at its first durable intent', async () => {
  const f = await fixture();
  await permanentReward(f);
  await f.manager.handleRedemption(f.event('keep', '12'));
  f.vips.set('11', f.user('11'));
  let crashed = false;
  f.store.fault = (stage, kind, _id, patch) => {
    if (!crashed && stage === 'after' && kind === 'grant' && patch.manualRevokeRequestedAt) { crashed = true; throw new Error('crash after intent'); }
  };
  await assert.rejects(f.manager.revoke('11'), /crash after intent/);
  assert.equal((await f.store.get('grant', '11')).status, 'revoking');
  assert.equal(f.vips.has('11'), true);
  f.store.fault = null;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
  assert.equal(f.vips.has('12'), true);
  assert.equal(f.count('removeVip'), 1);
});

test('Verify reads exact membership and redemption without mutating Twitch', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  const before = mutationCount(f);
  const result = await f.manager.verifyRedemption('redeem1');
  assert.equal(mutationCount(f), before);
  assert.equal(result.operation.recovery.vipStatus, 'present');
  assert.equal(result.operation.recovery.redemptionStatus, 'UNFULFILLED');
  assert.equal(result.operation.canConfirm, true);
  assert.equal(result.operation.canRetry, false);
  assert.match(result.operation.recovery.verificationId, /^[a-f0-9-]{36}$/);
  assert.match(result.operation.recoveryReason, /does not prove/);
  const state = await f.manager.getState();
  assert.equal(state.vips[0].origin, 'unconfirmed');
  assert.match(state.vips[0].originDetail, /assignment needs review/);
  await assert.rejects(f.manager.revoke('11'), /unresolved VIP operation/);
});

test('Confirm requires explicit approval, persists ownership before fulfillment, and never reapplies time', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  const verify = await f.manager.verifyRedemption('redeem1');
  const verificationId = verify.operation.recovery.verificationId;
  await assert.rejects(f.manager.confirmRedemption('redeem1', { confirmed: false, verificationId }), /Explicitly confirm/);
  f.clock.value += 120000;
  f.faults.updateRedemption = async () => {
    const grant = await f.store.get('grant', '11');
    const receipt = await f.store.get('redemption', 'redeem1');
    assert.equal(grant.managed, true);
    assert.equal(receipt.confirmation.actor, 'authenticated_webui');
    assert.equal(+grant.expiresAt, f.clock.value + 604800000);
  };
  const result = await f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId }, { actor: 'authenticated_webui' });
  assert.equal(result.operation.status, 'fulfilled');
  const expiry = +(await f.store.get('grant', '11')).expiresAt;
  f.clock.value += 3600000;
  await f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId });
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, expiry);
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.count('updateRedemption'), 1);
});

test('permanent confirmation adopts the reviewed badge without assigning an expiry', async () => {
  const f = await fixture();
  await permanentReward(f);
  await unknownAssignment(f);
  const verify = await f.manager.verifyRedemption('redeem1');
  await f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId: verify.operation.recovery.verificationId });
  const grant = await f.store.get('grant', '11');
  assert.equal(grant.vipType, 'permanent');
  assert.equal(grant.expiresAt, null);
  f.clock.value += 1000 * 86400000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
});

test('verified absence offers Retry, while unknown membership or request state never masquerades as absence', async () => {
  const f = await fixture();
  await unknownAssignment(f, { present: false });
  const verify = await f.manager.verifyRedemption('redeem1');
  assert.equal(verify.operation.recovery.vipStatus, 'absent');
  assert.equal(verify.operation.canRetry, true);
  assert.equal(verify.operation.canConfirm, false);
  assert.equal((await f.manager.retryRedemption('redeem1')).operation.status, 'fulfilled');
  const other = await fixture();
  await unknownAssignment(other);
  other.faults.getVip = () => { throw apiError('Membership unavailable', 503); };
  let checked = await other.manager.verifyRedemption('redeem1');
  assert.equal(checked.operation.recovery.vipStatus, 'unknown');
  assert.equal(checked.operation.canRetry, false);
  assert.equal(checked.operation.canConfirm, false);
  delete other.faults.getVip;
  other.faults.getRedemption = () => { throw apiError('Request unavailable', 503); };
  checked = await other.manager.verifyRedemption('redeem1');
  assert.equal(checked.operation.recovery.vipStatus, 'present');
  assert.equal(checked.operation.recovery.redemptionStatus, 'UNKNOWN');
  assert.equal(checked.operation.canConfirm, false);
  assert.equal(checked.operation.canRetry, false);
});

test('confirmation tokens are request-specific, expire, and are invalidated by failed re-verification', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  let checked = await f.manager.verifyRedemption('redeem1');
  const old = checked.operation.recovery.verificationId;
  f.clock.value += VERIFICATION_MAX_AGE_MS + 1;
  await assert.rejects(f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId: old }), /current eligible verification/);
  checked = await f.manager.verifyRedemption('redeem1');
  const fresh = checked.operation.recovery.verificationId;
  await assert.rejects(f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId: old }), /current eligible verification/);
  f.faults.getVip = () => { throw apiError('Membership unavailable', 503); };
  await f.manager.verifyRedemption('redeem1');
  await assert.rejects(f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId: fresh }), /current eligible verification/);
  assert.equal(await f.store.get('grant', '11'), null);
});

test('confirmation rechecks membership and will not overwrite a newer grant', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  let checked = await f.manager.verifyRedemption('redeem1');
  f.vips.delete('11');
  await assert.rejects(f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId: checked.operation.recovery.verificationId }), /no longer a VIP/);
  assert.equal(await f.store.get('grant', '11'), null);
  f.vips.set('11', f.user('11'));
  checked = await f.manager.verifyRedemption('redeem1');
  await f.store.set('grant', '11', { broadcasterId: '99', managed: true, status: 'permanent', vipType: 'permanent', revision: 1, lastOperationId: 'another-grant' });
  await assert.rejects(f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId: checked.operation.recovery.verificationId }), /cannot overwrite another grant/);
  assert.equal((await f.store.get('grant', '11')).lastOperationId, 'another-grant');
  assert.equal(f.requests.get('redeem1').status, 'UNFULFILLED');
});

test('Verify closes externally canceled or fulfilled unapplied requests without claiming badge ownership', async () => {
  for (const status of ['CANCELED', 'FULFILLED']) {
    const f = await fixture();
    await unknownAssignment(f);
    f.requests.get('redeem1').status = status;
    const before = mutationCount(f);
    const result = await f.manager.verifyRedemption('redeem1');
    assert.equal(mutationCount(f), before);
    assert.equal(result.operation.status, status === 'CANCELED' ? 'canceled' : 'external_fulfilled');
    assert.equal(result.operation.canConfirm, false);
    assert.equal(result.operation.canReject, false);
    assert.equal(await f.store.get('grant', '11'), null);
    assert.equal(f.vips.has('11'), true);
    await f.manager.revoke('11');
    assert.equal(f.vips.has('11'), false);
  }
});

test('terminal Twitch status observed during confirmation prevents adoption and clears the obsolete review', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  const checked = await f.manager.verifyRedemption('redeem1');
  f.requests.get('redeem1').status = 'CANCELED';
  await assert.rejects(f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId: checked.operation.recovery.verificationId }), /already resolved/);
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'canceled');
  assert.equal(await f.store.get('grant', '11'), null);
  assert.equal(f.vips.has('11'), true);
});

test('confirmed-but-unapplied terminal conflicts release the viewer while preserving a different grant', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  await f.store.set('redemption', 'redeem1', { status: 'review', phase: 'confirmed', applied: false });
  await f.store.set('grant', '11', { broadcasterId: '99', userId: '11', managed: true, vipType: 'permanent', status: 'permanent', revision: 1, lastOperationId: 'another-grant' });
  f.requests.get('redeem1').status = 'CANCELED';
  const before = mutationCount(f);
  assert.equal((await f.manager.verifyRedemption('redeem1')).operation.status, 'canceled');
  assert.equal(mutationCount(f), before);
  assert.equal((await f.store.get('grant', '11')).lastOperationId, 'another-grant');
  await f.manager.revoke('11');
  assert.equal(f.vips.has('11'), false);
});

test('terminal applied requests whose grant was replaced close without modifying the replacement', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  await f.store.set('redemption', 'redeem1', { status: 'review' });
  await f.store.set('grant', '11', { vipType: 'permanent', status: 'permanent', revision: 2, expiresAt: null, lastOperationId: 'new-permanent' });
  f.requests.get('redeem1').status = 'CANCELED';
  const before = mutationCount(f);
  const checked = await f.manager.verifyRedemption('redeem1');
  assert.equal(checked.operation.status, 'canceled');
  assert.match(checked.operation.lastError, /another saved grant/);
  assert.equal(mutationCount(f), before);
  assert.equal((await f.store.get('grant', '11')).lastOperationId, 'new-permanent');
});

test('confirmation checkpoint survives a grant-save failure without resetting its approved expiry', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  const checked = await f.manager.verifyRedemption('redeem1');
  const token = checked.operation.recovery.verificationId;
  let crashed = false;
  f.store.fault = (stage, kind, _id, patch) => {
    if (!crashed && stage === 'before' && kind === 'grant' && patch.status === 'active') { crashed = true; throw new Error('grant save failed'); }
  };
  await assert.rejects(f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId: token }), /grant save failed/);
  const receipt = await f.store.get('redemption', 'redeem1');
  assert.equal(receipt.phase, 'confirmed');
  assert.equal(receipt.confirmation.verificationId, token);
  const expiry = +receipt.plannedExpiresAt;
  f.store.fault = null;
  f.clock.value += 60000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, expiry);
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfilled');
  assert.equal(f.count('addVip'), 1);
});

test('a mismatched exact redemption identity remains Unknown and cannot be confirmed', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  f.requests.get('redeem1').user_id = '12';
  const checked = await f.manager.verifyRedemption('redeem1');
  assert.equal(checked.operation.recovery.redemptionStatus, 'UNKNOWN');
  assert.match(checked.operation.recovery.redemptionError, /identity does not match/);
  assert.equal(checked.operation.canConfirm, false);
  assert.equal(checked.operation.canRetry, false);
});

test('concurrent rewards cannot stack while the first VIP awaits fulfillment', async () => {
  const f = await fixture();
  f.faults.updateRedemption = (_reward, id, status) => {
    if (id === 'redeem1' && status === 'FULFILLED') throw apiError('Queue unavailable', 503, { deliveryState: 'UNKNOWN' });
  };
  const results = await Promise.all([f.manager.handleRedemption(f.event()), f.manager.handleRedemption(f.event('redeem2'))]);
  assert.equal(results[0].status, 'fulfill_pending');
  assert.equal(results[1].status, 'refunded');
  assert.equal(results[1].failureReason, 'alreadyTemporary');
  assert.equal(f.count('addVip'), 1);
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, f.clock.value + 604800000);
});

test('late backlog redemption stays ineligible after multiple VIP terms have ended', async () => {
  const f = await fixture({ duration: oneMinute() });
  const start = f.clock.value;
  await f.manager.handleRedemption(f.event());
  const missed = f.event('missed', '11', new Date(start + 30000));
  f.clock.value += 61000;
  await f.manager.runMaintenance({ scan: false });
  await f.manager.handleRedemption(f.event('later'));
  f.clock.value += 61000;
  await f.manager.runMaintenance({ scan: false });
  const result = await f.restart().handleRedemption(missed);
  assert.equal(result.status, 'refunded');
  assert.equal(result.failureReason, 'alreadyTemporary');
  const blocked = (await f.store.get('redemption', 'missed')).eligibilityAtRedemption;
  assert.equal(blocked.remainingSeconds, 30);
  assert.equal(+blocked.checkedAt, start + 30000);
  assert.equal(f.count('addVip'), 2);
  assert.equal((await f.manager.handleRedemption(f.event('new-after-expiry'))).status, 'fulfilled');
  assert.equal(f.count('addVip'), 3);
});

test('bounded eligibility history refunds requests too old to establish eligibility safely', async () => {
  const f = await fixture({ duration: oneMinute() });
  const history = Array.from({ length: MAX_ELIGIBILITY_HISTORY }, (_, index) => {
    const start = f.clock.value - (MAX_ELIGIBILITY_HISTORY - index + 1) * 120000;
    return { vipType: 'temporary', startedAt: new Date(start), endedAt: new Date(start + 60000), expiresAt: new Date(start + 60000), operationId: `old-${index}` };
  });
  await f.store.set('grant', '11', { userId: '11', broadcasterId: '99', managed: false, vipType: 'temporary', status: 'expired',
    grantedAt: new Date(f.clock.value - 60000), expiresAt: new Date(f.clock.value - 30000), revokedAt: new Date(f.clock.value - 30000),
    revision: 3, lastOperationId: 'previous', eligibilityHistory: history });
  await f.manager.handleRedemption(f.event());
  const saved = await f.store.get('grant', '11');
  assert.equal(saved.eligibilityHistory.length, MAX_ELIGIBILITY_HISTORY);
  assert.equal(+saved.eligibilityHistoryFloor, +history[0].endedAt);
  const old = await f.manager.handleRedemption(f.event('very-old', '11', new Date(+history[0].startedAt + 1000)));
  assert.equal(old.status, 'refunded');
  assert.equal((await f.store.get('redemption', 'very-old')).eligibilityAtRedemption.basis, 'history_unavailable');
  assert.equal(f.count('addVip'), 1);
});

test('pending removal cannot turn a reward into a future queued VIP', async () => {
  const f = await fixture({ duration: oneMinute() });
  await f.manager.handleRedemption(f.event());
  f.clock.value += 61000;
  f.vips.delete('11');
  await f.store.set('grant', '11', { status: 'revoke_pending', availableAt: new Date(f.clock.value + 60000) });
  const result = await f.manager.handleRedemption(f.event('redeem2'));
  assert.equal(result.status, 'refunded');
  assert.equal((await f.store.get('redemption', 'redeem2')).eligibilityAtRedemption.basis, 'removal_pending');
  assert.equal(f.count('addVip'), 1);
  assert.equal((await f.store.get('grant', '11')).status, 'revoke_pending');
});

test('unapplied legacy upgrade refunds while explicit manual changes still work', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  const expiry = +(await f.store.get('grant', '11')).expiresAt;
  await legacyConfirmedChange(f, { mode: 'upgrade', phase: 'prepared' });
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem2')).status, 'refunded');
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, expiry);
  await f.manager.extend('11', { durationAmount: 1, durationUnit: 'hours' });
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, expiry + 3600000);
  await f.manager.makePermanent('11');
  assert.equal((await f.store.get('grant', '11')).vipType, 'permanent');
  assert.equal(f.count('addVip'), 1);
});

test('an external badge after an expired saved grant is classified Permanent VIP', async () => {
  const f = await fixture({ duration: oneMinute() });
  await f.manager.handleRedemption(f.event());
  f.clock.value += 61000;
  await f.manager.runMaintenance({ scan: false });
  f.vips.set('11', f.user('11'));
  const result = await f.manager.handleRedemption(f.event('redeem2'));
  assert.equal(result.failureReason, 'alreadyPermanent');
  assert.equal(result.status, 'refunded');
  assert.equal((await f.store.get('grant', '11')).status, 'expired');
  assert.equal(f.count('removeVip'), 1);
});

test('review of an ineligible refund cannot freeze a different confirmed VIP expiry', async () => {
  const f = await fixture({ duration: oneMinute() });
  await f.manager.handleRedemption(f.event());
  f.faults.updateRedemption = (_reward, id, status) => {
    if (status === 'CANCELED') {
      f.requests.get(id).status = 'FULFILLED';
      throw apiError('Request was fulfilled elsewhere', 404);
    }
  };
  assert.equal((await f.manager.handleRedemption(f.event('redeem2'))).status, 'refund_pending');
  assert.equal((await f.manager.retryRedemption('redeem2')).operation.status, 'review');
  f.clock.value += 61000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('grant', '11')).status, 'expired');
  assert.equal(f.vips.has('11'), false);
  assert.equal((await f.store.get('redemption', 'redeem2')).status, 'review');
});

test('new rewards enable response defaults while legacy configuration and receipts stay silent', async () => {
  const config = normalizeReward({ title: 'VIP', cost: 100, durationAmount: 7, durationUnit: 'days' });
  assert.equal(config.responses.enabled, true);
  assert.equal(normalizeReward({ title: 'Updated' }, { ...config, responses: undefined }).responses.enabled, false);
  const f = await fixture();
  await f.manager.acceptRedemption(f.event());
  await f.store.set('redemption', 'redeem1', { responseSnapshot: undefined });
  await f.manager.updateReward('reward1', { responses: enabledResponses() });
  await f.manager.runMaintenance({ scan: false });
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 0);
  assert.equal((await f.store.list('notice')).length, 0);
  assert.equal((await f.manager.getState()).responseDefaults.success, DEFAULT_VIP_RESPONSES.success);
});

test('a success response waits for fulfillment and sends once across duplicate delivery and restart', async () => {
  const f = await fixture({ responses: enabledResponses() });
  f.faults.updateRedemption = () => { throw apiError('Queue unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  const event = f.event();
  assert.equal((await f.manager.handleRedemption(event)).status, 'fulfill_pending');
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 0);
  delete f.faults.updateRedemption;
  f.clock.value += 30000;
  await f.manager.runMaintenance({ scan: false });
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].outcome, 'success');
  assert.equal(f.notices[0].key, 'vip-response:test:99:redeem1:success');
  assert.match(f.notices[0].text, /@viewer11.*Temporary VIP.*7 days/);
  await f.restart().handleRedemption(event);
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 1);
});

test('refund responses use confirmed points status and suppress an obsolete pending response', async () => {
  const f = await fixture({ responses: enabledResponses() });
  f.faults.addVip = () => { throw apiError('No available slots', 409); };
  f.faults.updateRedemption = () => { throw apiError('Refund unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  assert.equal((await f.manager.handleRedemption(f.event())).status, 'refund_pending');
  assert.equal((await f.store.get('notice', 'redeem1:refundPending')).status, 'pending');
  assert.equal(await f.store.get('notice', 'redeem1:failed'), null);
  delete f.faults.updateRedemption;
  f.clock.value += 30000;
  await f.manager.runMaintenance({ scan: false });
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].outcome, 'failed');
  assert.equal((await f.store.get('notice', 'redeem1:refundPending')).status, 'superseded');
  assert.equal(f.requests.get('redeem1').status, 'CANCELED');
});

test('an ineligible response freezes requested entitlement and the blocking VIP timing', async () => {
  const responses = { ...enabledResponses(), alreadyTemporary: '@{user}: requested {vip_type} / {duration}; {remaining} remained until {expires_at}. {points} refunded.' };
  const f = await fixture({ responses });
  await f.manager.handleRedemption(f.event());
  f.clock.value += 3600000;
  await f.manager.updateReward('reward1', { vipType: 'permanent', title: 'Permanent VIP' });
  await f.manager.handleRedemption(f.event('redeem2'));
  const expectedRemaining = 604800 - 3600;
  assert.equal((await f.store.get('redemption', 'redeem2')).eligibilityAtRedemption.remainingSeconds, expectedRemaining);
  await f.manager.flushResponseNotices();
  const response = f.notices.find((notice) => notice.outcome === 'alreadyTemporary');
  assert.match(response.text, /requested Permanent VIP/);
  assert.match(response.text, /6 days/);
  assert.match(response.text, /UTC/);
  assert.match(response.text, /50,000 refunded/);
});

test('saved template changes affect new receipts while disabling or blanking stops queued responses', async () => {
  const f = await fixture({ responses: { ...enabledResponses(), success: '@{user} original message' } });
  await f.manager.handleRedemption(f.event());
  await f.manager.updateReward('reward1', { responses: { success: '@{user} revised message' } });
  await f.manager.flushResponseNotices();
  assert.equal(f.notices[0].text, '@viewer11 original message');
  await f.manager.handleRedemption(f.event('redeem2', '12'));
  await f.manager.updateReward('reward1', { responses: { enabled: false } });
  await f.manager.flushResponseNotices();
  assert.equal((await f.store.get('notice', 'redeem2:success')).status, 'superseded');
  await f.manager.updateReward('reward1', { responses: { enabled: true } });
  await f.manager.handleRedemption(f.event('redeem3', '13'));
  await f.manager.updateReward('reward1', { responses: { success: '' } });
  await f.manager.flushResponseNotices();
  assert.equal((await f.store.get('notice', 'redeem3:success')).status, 'superseded');
  assert.equal(f.notices.length, 1);
});

test('a known-unsent chat failure retries without changing the fulfilled VIP receipt', async () => {
  const f = await fixture({ responses: enabledResponses() });
  await f.manager.handleRedemption(f.event());
  const expiry = +(await f.store.get('grant', '11')).expiresAt;
  f.faults.sendResponseNotice = () => { throw apiError('Pacing gate busy', 429, { retryAfterMs: 4000 }); };
  await f.manager.flushResponseNotices();
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'pending');
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfilled');
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, expiry);
  delete f.faults.sendResponseNotice;
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 0);
  f.clock.value += 4000;
  await f.restart().flushResponseNotices();
  assert.equal(f.notices.length, 1);
  assert.equal(f.count('addVip'), 1);
});

test('unknown chat delivery stays held until an explicit definitely-unsent ledger resolution', async () => {
  const f = await fixture({ responses: enabledResponses() });
  await f.manager.handleRedemption(f.event());
  f.faults.sendResponseNotice = () => { throw apiError('Lost chat acknowledgement', 502, { deliveryState: 'UNKNOWN' }); };
  await f.manager.flushResponseNotices();
  const key = (await f.store.get('notice', 'redeem1:success')).key;
  delete f.faults.sendResponseNotice;
  f.clock.value += 30000;
  await f.restart().flushResponseNotices();
  assert.equal(f.count('sendResponseNotice'), 1);
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'unknown');
  f.noticeLedger.set(key, { state: 'not_sent' });
  f.clock.value += 30000;
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 1);
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'sent');
});

test('chat success checkpoint recovery and closed Diagnostics delivery never resend', async () => {
  const f = await fixture({ responses: enabledResponses() });
  await f.manager.handleRedemption(f.event());
  let fail = true;
  f.store.fault = (stage, kind, _id, patch) => {
    if (fail && stage === 'before' && kind === 'notice' && patch.status === 'sent') { fail = false; throw new Error('Checkpoint unavailable'); }
  };
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 1);
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'unknown');
  f.store.fault = null;
  f.clock.value += 30000;
  await f.restart().flushResponseNotices();
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'sent');
  assert.equal(f.notices.length, 1);
  await f.manager.handleRedemption(f.event('redeem2', '12'));
  const notice = await f.store.get('notice', 'redeem2:success');
  await f.store.set('notice', notice.id, { status: 'unknown', availableAt: null });
  f.noticeLedger.set(notice.key, { state: 'not_sent', recoveryClosed: true });
  await f.manager.flushResponseNotices();
  assert.equal((await f.store.get('notice', notice.id)).status, 'superseded');
  assert.equal(f.notices.length, 1);
});

test('slow chat delivery cannot hold expiry and cannot announce a badge after it expires', async () => {
  const f = await fixture({ responses: enabledResponses(), duration: oneMinute() });
  await f.manager.handleRedemption(f.event());
  let release, began;
  const entered = new Promise((resolve) => { began = resolve; });
  f.faults.sendResponseNotice = () => new Promise((resolve) => { release = resolve; began(); });
  const sending = f.manager.flushResponseNotices();
  await entered;
  f.clock.value += 61000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
  release();
  await sending;
  assert.equal(f.notices.length, 0);
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'superseded');
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfilled');
});

test('success messaging verifies live membership and rechecks changes during that network read', async () => {
  const f = await fixture({ responses: enabledResponses() });
  await f.manager.handleRedemption(f.event());
  f.faults.getVip = () => { throw apiError('Membership unavailable', 503); };
  await f.manager.flushResponseNotices();
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'pending');
  assert.equal(f.notices.length, 0);
  delete f.faults.getVip;
  f.vips.delete('11');
  f.clock.value += 30000;
  await f.manager.flushResponseNotices();
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'superseded');
  await f.manager.handleRedemption(f.event('redeem2', '12'));
  const getVip = f.api.getVip;
  let once = true;
  f.api.getVip = async (id) => {
    const result = await getVip(id);
    if (once && id === '12') { once = false; await f.manager.revoke('12'); }
    return result;
  };
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 0);
  assert.equal((await f.store.get('notice', 'redeem2:success')).status, 'superseded');
});

test('retired unknown and backed-off notice batches do not starve a new due response', async () => {
  const f = await fixture({ responses: enabledResponses() });
  for (let index = 0; index < 101; index++) {
    await f.store.insert('notice', `unknown-${index}`, { status: 'unknown', key: `old-${index}`, availableAt: null,
      expiresAt: new Date(f.clock.value - 1) });
    await f.store.insert('notice', `backoff-${index}`, { status: 'pending', availableAt: new Date(f.clock.value + 60000),
      expiresAt: new Date(f.clock.value + NOTICE_LIFETIME_MS) });
  }
  await f.manager.handleRedemption(f.event());
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 1);
  assert.equal((await f.store.get('notice', 'unknown-0')).status, 'unknown_expired');
  assert.match((await f.store.get('notice', 'unknown-0')).lastError, /unconfirmed/);
  await f.manager.flushResponseNotices();
  assert.equal((await f.store.get('notice', 'unknown-100')).status, 'unknown_expired');
  assert.equal(f.notices.length, 1);
});

test('delayed staging keeps the original outcome deadline and late refunds get their own window', async () => {
  const f = await fixture({ responses: enabledResponses() });
  await f.manager.updateReward('reward1', { vipType: 'permanent' });
  const insert = f.store.insert;
  f.store.insert = async (kind, ...args) => { if (kind === 'notice') throw new Error('Notice database unavailable'); return insert.call(f.store, kind, ...args); };
  await f.manager.handleRedemption(f.event());
  const completedAt = +(await f.store.get('redemption', 'redeem1')).completedAt;
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfilled');
  f.store.insert = insert;
  f.clock.value += NOTICE_LIFETIME_MS + 1;
  await f.restart().runMaintenance({ scan: false });
  await f.manager.flushResponseNotices();
  const notice = await f.store.get('notice', 'redeem1:success');
  assert.equal(+notice.expiresAt, completedAt + NOTICE_LIFETIME_MS);
  assert.equal(notice.status, 'expired');
  assert.equal(f.notices.length, 0);
  f.faults.updateRedemption = () => { throw apiError('Refund unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  await f.manager.handleRedemption(f.event('redeem2'));
  const pendingDeadline = +(await f.store.get('notice', 'redeem2:refundPending')).expiresAt;
  f.clock.value += 3600000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(+(await f.store.get('notice', 'redeem2:refundPending')).expiresAt, pendingDeadline);
  delete f.faults.updateRedemption;
  await f.manager.retryRedemption('redeem2');
  assert.equal(+(await f.store.get('notice', 'redeem2:alreadyPermanent')).expiresAt, f.clock.value + NOTICE_LIFETIME_MS);
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].outcome, 'alreadyPermanent');
});

test('a review response is suppressed once explicit confirmation fulfills the request', async () => {
  const f = await fixture({ responses: enabledResponses() });
  await unknownAssignment(f);
  assert.equal((await f.store.get('notice', 'redeem1:review')).status, 'pending');
  const checked = await f.manager.verifyRedemption('redeem1');
  await f.manager.confirmRedemption('redeem1', { confirmed: true, verificationId: checked.operation.recovery.verificationId });
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].outcome, 'success');
  assert.equal((await f.store.get('notice', 'redeem1:review')).status, 'superseded');
});

test('retiring uncertain chat after its deadline still honors known sent or unsent ledger evidence', async () => {
  const f = await fixture({ responses: enabledResponses() });
  await f.manager.handleRedemption(f.event());
  let once = true;
  f.store.fault = (stage, kind, _id, patch) => {
    if (once && stage === 'before' && kind === 'notice' && patch.status === 'sent') { once = false; throw new Error('Checkpoint lost'); }
  };
  await f.manager.flushResponseNotices();
  f.store.fault = null;
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'unknown');
  await f.manager.handleRedemption(f.event('redeem2', '12'));
  const unsent = await f.store.get('notice', 'redeem2:success');
  await f.store.set('notice', unsent.id, { status: 'sending' });
  f.noticeLedger.set(unsent.key, { state: 'not_sent' });
  f.clock.value += NOTICE_LIFETIME_MS + 1;
  await f.restart().flushResponseNotices();
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'sent');
  assert.equal((await f.store.get('notice', unsent.id)).status, 'expired');
  assert.equal(f.notices.length, 1);
  assert.equal(f.count('sendResponseNotice'), 1);
});

test('Stream Session VIP uses a successful-grant cap and strict reconnect settings', () => {
  assert.deepEqual(normalizeEntitlement({ vipType: 'stream_session' }), { vipType: 'stream_session', durationAmount: null, durationUnit: null, durationSeconds: null });
  const reward = normalizeReward({ title: 'First VIP', cost: 100, vipType: 'stream_session' });
  assert.equal(reward.maxPerStream, 1);
  assert.equal(rewardBody(reward).is_max_per_stream_enabled, false);
  assert.equal(rewardBody(reward).should_redemptions_skip_request_queue, false);
  assert.equal(normalizeSettings().reconnectGraceMinutes, 5);
  for (const reconnectGraceMinutes of [null, '5', -1, 61, 0.5, true]) assert.throws(() => normalizeSettings({ reconnectGraceMinutes }));
  assert.equal(normalizeSettings({ reconnectGraceMinutes: 0 }).reconnectGraceMinutes, 0);
  assert.throws(() => normalizeSettings({ responses: null }));
});

test('First waits exactly two seconds and neither the handler nor Retry can bypass collection', async () => {
  const f = await streamFixture();
  const receivedAt = f.clock.value;
  const event = f.event();
  const pending = await f.manager.handleRedemption(event);
  assert.equal(pending.status, 'pending');
  assert.equal(+pending.firstCollectionEndsAt, receivedAt + 2000);
  assert.equal(f.count('addVip'), 0);
  assert.equal((await f.store.get('redemption', event.id)).phase, undefined);
  const session = await f.store.get('session', 'current');
  const quota = await f.store.get('session_quota', `${session.sessionId}:reward1`);
  assert.equal(+quota.collectionOpenedAt, receivedAt);
  assert.equal(+quota.collectionEndsAt, receivedAt + 2000);
  f.clock.value += 1999;
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.manager.handleRedemption(event)).status, 'pending');
  assert.equal((await f.manager.retryRedemption(event.id)).operation.status, 'pending');
  assert.equal(f.count('addVip'), 0);
  assert.equal(f.requests.get(event.id).status, 'UNFULFILLED');
  f.clock.value += 1;
  assert.equal((await f.manager.handleRedemption(event)).status, 'fulfilled');
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.requests.get(event.id).status, 'FULFILLED');
});

test('First chooses an earlier Twitch redemption arriving late inside the collection window', async () => {
  const f = await streamFixture();
  const receivedAt = f.clock.value;
  const later = f.event('later-arrival-first', '12', new Date(receivedAt - 450));
  const earlier = f.event('earlier-arrival-second', '11', new Date(receivedAt - 500));
  const pending = await f.manager.handleRedemption(later);
  f.clock.value += 1900;
  const other = await f.manager.handleRedemption(earlier);
  assert.equal(+other.firstCollectionEndsAt, +pending.firstCollectionEndsAt);
  assert.equal(f.count('addVip'), 0);
  f.clock.value = receivedAt + 2000;
  assert.equal((await f.manager.handleRedemption(later)).status, 'refunded');
  assert.equal((await f.store.get('redemption', earlier.id)).status, 'fulfilled');
  assert.equal(f.requests.get(later.id).status, 'CANCELED');
  assert.deepEqual([...f.vips.keys()], ['11']);
  assert.deepEqual(f.calls.filter(([method]) => method === 'addVip').map(([, id]) => id), ['11']);
});

test('an offline or failed stream observation cannot become an immediate First grant through a second live lookup', async () => {
  for (const initialObservation of ['offline', 'unknown']) {
    const f = await streamFixture();
    const live = clone(f.stream.value);
    const at = f.clock.value;
    let lookups = 0;
    f.faults.getStream = () => {
      lookups += 1;
      if (lookups === 1 && initialObservation === 'unknown') {
        throw apiError('Stream observation unavailable', 503, { retryAfterMs: 2000 });
      }
      f.stream.value = lookups === 1 ? null : live;
    };
    const later = f.event('later', '12', new Date(at - 400));
    await f.manager.handleRedemption(later);
    assert.equal(f.count('addVip'), 0, `${initialObservation}: state processing must honor the gate observation`);
    f.clock.value += 500;
    const earlier = f.event('earlier', '11', new Date(at - 500));
    await f.manager.handleRedemption(earlier);
    assert.equal(f.count('addVip'), 0);
    const pending = await f.store.get('redemption', earlier.id);
    f.clock.value = Math.max(at + 2000, +pending.availableAt || 0, +pending.firstCollectionEndsAt || 0);
    await f.manager.runMaintenance({ scan: false });
    assert.equal(f.requests.get(earlier.id).status, 'FULFILLED');
    assert.equal(f.requests.get(later.id).status, 'CANCELED');
    assert.equal(f.count('addVip'), 1);
    assert.deepEqual([...f.vips.keys()], ['11']);
  }
});

test('a stream transition after First selection cannot use the previous session quota or collection to grant VIP', async () => {
  for (const path of ['successfulQuota', 'selectedHead']) {
    const f = await streamFixture();
    // This test requires a true replacement session, not a brief reconnect.
    // With grace enabled, overlapping timestamps correctly retain the quota.
    await f.manager.updateSettings({ reconnectGraceMinutes: 0 });
    const origin = f.clock.value;
    let candidate;
    if (path === 'successfulQuota') {
      await collectedRedemption(f, f.event('winner-A', '11'));
      f.clock.value += 100;
      candidate = f.event('new-B', '12');
    } else {
      candidate = f.event('new-B', '12');
      assert.equal((await f.manager.handleRedemption(candidate)).status, 'pending');
      f.clock.value += 2000;
    }
    const previous = clone(f.stream.value);
    const previousSessionId = (await f.store.get('session', 'current')).sessionId;
    const next = { ...previous, id: 'stream-B',
      started_at: new Date(origin + (path === 'successfulQuota' ? 1000 : -500)).toISOString() };
    const addsBeforeTransition = f.count('addVip');
    let lookups = 0;
    f.faults.getStream = () => { f.stream.value = ++lookups === 1 ? previous : next; };
    const result = await f.manager.handleRedemption(candidate);
    assert.equal(result.status, 'pending', `${path}: a changed session must be admitted again`);
    assert.equal(f.count('addVip'), addsBeforeTransition);
    assert.equal(lookups, 2);
    const currentSessionId = (await f.store.get('session', 'current')).sessionId;
    assert.notEqual(currentSessionId, previousSessionId);
    const receipt = await f.store.get('redemption', candidate.id);
    assert.equal(receipt.phase, undefined);
    assert.equal(receipt.sessionId, undefined);
    const previousQuota = await f.store.get('session_quota', `${previousSessionId}:reward1`);
    assert.equal(previousQuota.entries.length, path === 'successfulQuota' ? 1 : 0);
    assert.equal((await f.store.get('session_quota', `${currentSessionId}:reward1`))?.entries.length || 0, 0);

    // Retry must pass B's own admission. A newly received request still waits
    // its full collection; a head collected for two seconds may now be due.
    f.faults.getStream = () => { f.stream.value = next; };
    const retried = (await f.manager.retryRedemption(candidate.id)).operation;
    const deadline = +receipt.createdAt + 2000;
    const currentQuota = await f.store.get('session_quota', `${currentSessionId}:reward1`);
    assert.equal(+currentQuota.collectionEndsAt, deadline);
    assert.equal(currentQuota.collectionId, candidate.id);
    if (deadline > f.clock.value) {
      assert.equal(retried.status, 'pending');
      assert.equal(f.count('addVip'), addsBeforeTransition);
      f.clock.value = deadline - 1;
      assert.equal((await f.manager.retryRedemption(candidate.id)).operation.status, 'pending');
      assert.equal(f.count('addVip'), addsBeforeTransition);
      f.clock.value = deadline;
      assert.equal((await f.manager.retryRedemption(candidate.id)).operation.status, 'fulfilled');
    } else assert.equal(retried.status, 'fulfilled');
    assert.equal(f.count('addVip'), addsBeforeTransition + 1);
    assert.equal(f.requests.get(candidate.id).status, 'FULFILLED');
    assert.equal((await f.store.get('grant', '12')).sessionId, currentSessionId);
    assert.deepEqual((await f.store.get('session_quota', `${currentSessionId}:reward1`)).entries.map((entry) => entry.status), ['successful']);
  }
});

test('equal Twitch timestamps use redemption IDs as a stable tie-break independent of arrival order', async () => {
  for (const order of [['z-redemption', 'a-redemption'], ['a-redemption', 'z-redemption']]) {
    const f = await streamFixture();
    const events = {
      'z-redemption': f.event('z-redemption', '12'),
      'a-redemption': f.event('a-redemption', '11')
    };
    for (const id of order) await f.manager.acceptRedemption(events[id]);
    await f.manager.runMaintenance({ scan: false });
    assert.equal(f.count('addVip'), 0);
    f.clock.value += 2000;
    await f.manager.runMaintenance({ scan: false });
    assert.equal((await f.store.get('redemption', 'a-redemption')).status, 'fulfilled');
    assert.equal((await f.store.get('redemption', 'z-redemption')).status, 'refunded');
    assert.equal(f.count('addVip'), 1);
  }
});

test('First preserves distinct fractional Twitch timestamps within the same JavaScript millisecond', async () => {
  for (const arrival of [['later', 'earlier'], ['earlier', 'later']]) {
    const f = await streamFixture();
    const at = f.clock.value;
    const sameMillisecond = new Date(at - 500);
    const events = {
      later: f.event('a-later', '12', sameMillisecond),
      earlier: f.event('z-earlier', '11', sameMillisecond)
    };
    events.later.redeemed_at = sameMillisecond.toISOString().replace('Z', '000002Z');
    events.earlier.redeemed_at = sameMillisecond.toISOString().replace('Z', '000001Z');
    for (const event of Object.values(events)) f.requests.set(event.id, clone(event));
    for (const key of arrival) await f.manager.acceptRedemption(events[key]);
    await f.manager.runMaintenance({ scan: false });
    f.clock.value += 2000;
    await f.manager.runMaintenance({ scan: false });
    assert.equal(f.requests.get('z-earlier').status, 'FULFILLED');
    assert.equal(f.requests.get('a-later').status, 'CANCELED');
    assert.deepEqual([...f.vips.keys()], ['11']);
    assert.equal(f.count('addVip'), 1);
  }
});

test('First opens a fresh collection after all prior entrants definitely fail without resetting an active batch', async () => {
  for (const gap of [0, 60000]) {
    const f = await streamFixture();
    const failed = f.event('previous-ineligible', '10');
    f.vips.set('10', f.user('10'));
    await f.manager.handleRedemption(failed);
    f.clock.value += 2000;
    assert.equal((await f.manager.handleRedemption(failed)).status, 'refunded');
    f.clock.value += gap;
    const receivedAt = f.clock.value;
    const later = f.event('new-later', '12', new Date(receivedAt - 499));
    const earlier = f.event('new-earlier', '11', new Date(receivedAt - 500));
    const pending = await f.manager.handleRedemption(later);
    assert.equal(pending.status, 'pending');
    assert.equal(+pending.firstCollectionEndsAt, receivedAt + 2000);
    f.clock.value += 1900;
    await f.manager.handleRedemption(failed);
    await f.manager.handleRedemption(later);
    const other = await f.manager.handleRedemption(earlier);
    assert.equal(+other.firstCollectionEndsAt, receivedAt + 2000);
    assert.equal(f.count('addVip'), 0);
    f.clock.value += 100;
    await f.manager.runMaintenance({ scan: false });
    assert.equal(f.requests.get(earlier.id).status, 'FULFILLED');
    assert.equal(f.requests.get(later.id).status, 'CANCELED');
    assert.equal(f.count('addVip'), 1);
    assert.equal(f.vips.has('10'), true);
  }
});

test('duplicate concurrent First deliveries preserve the deadline and grant and settle each receipt once', async () => {
  const f = await streamFixture({ responses: enabledResponses() });
  const receivedAt = f.clock.value;
  const earlier = f.event('a-first', '11', new Date(receivedAt - 500));
  const later = f.event('b-second', '12', new Date(receivedAt - 499));
  await Promise.all(Array.from({ length: 30 }, (_, index) => f.manager.handleRedemption(index % 2 ? earlier : later)));
  assert.equal((await f.store.list('redemption')).length, 2);
  assert.equal(f.count('addVip'), 0);
  f.clock.value += 1000;
  await Promise.all([f.manager.acceptRedemption(later), f.manager.retryRedemption(earlier.id)]);
  assert.equal(+(await f.store.get('redemption', earlier.id)).firstCollectionEndsAt, receivedAt + 2000);
  f.clock.value += 1000;
  await Promise.all(Array.from({ length: 20 }, (_, index) => f.manager.handleRedemption(index % 2 ? earlier : later)));
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.count('updateRedemption'), 2);
  assert.equal(f.requests.get(earlier.id).status, 'FULFILLED');
  assert.equal(f.requests.get(later.id).status, 'CANCELED');
  assert.equal((await f.store.list('notice')).length, 2);
  assert.equal(new Set(f.notices.map((notice) => notice.key)).size, f.notices.length);
});

test('First remains chronological across 72 delivery, duplication, and processing interleavings', async () => {
  const permutations = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  let scenario = 0;
  for (const tied of [false, true]) {
    for (const arrival of permutations) {
      for (const ingress of ['queue', 'handler']) {
        for (const processing of ['maintenance', 'handler', 'retry']) {
          const f = await streamFixture();
          const receivedAt = f.clock.value;
          const events = ['a-first', 'b-second', 'c-third'].map((id, index) =>
            f.event(id, String(11 + index), new Date(receivedAt - 500 + (tied ? 0 : index))));
          for (const index of arrival) {
            const run = ingress === 'queue' ? f.manager.acceptRedemption : f.manager.handleRedemption;
            await Promise.all([run(events[index]), run(events[index])]);
            f.clock.value += 200;
          }
          assert.equal(f.count('addVip'), 0, `scenario ${scenario}: collection is open`);
          f.clock.value = receivedAt + 2000;
          if (processing === 'handler') await f.manager.handleRedemption(events[2]);
          else if (processing === 'retry') await f.manager.retryRedemption(events[2].id);
          await f.manager.runMaintenance({ scan: false });
          assert.equal((await f.store.get('redemption', events[0].id)).status, 'fulfilled', `scenario ${scenario}: earliest wins`);
          assert.deepEqual(events.map((event) => f.requests.get(event.id).status), ['FULFILLED', 'CANCELED', 'CANCELED']);
          assert.deepEqual([...f.vips.keys()], ['11']);
          assert.equal(f.count('addVip'), 1);
          assert.equal(f.count('updateRedemption'), 3);
          scenario += 1;
        }
      }
    }
  }
  assert.equal(scenario, 72);
});

test('a transient failure before First reserves a slot keeps the earliest request ahead during backoff', async () => {
  for (const failure of ['getRedemption', 'getVip']) {
    const f = await streamFixture();
    const at = f.clock.value;
    const earlier = f.event('first', '11', new Date(at - 500));
    const later = f.event('second', '12', new Date(at - 499));
    await f.manager.acceptRedemption(later);
    await f.manager.acceptRedemption(earlier);
    f.faults[failure] = (...args) => {
      if ((failure === 'getRedemption' && args[1] === earlier.id) || (failure === 'getVip' && args[0] === '11')) {
        throw apiError('Temporary eligibility lookup failure', 503, { retryAfterMs: 60000 });
      }
    };
    await f.manager.runMaintenance({ scan: false });
    f.clock.value += 2000;
    await f.manager.runMaintenance({ scan: false });
    const saved = await f.store.get('redemption', earlier.id);
    assert.equal(saved.status, 'pending');
    assert.equal(saved.phase, undefined);
    assert.equal(+saved.availableAt > f.clock.value, true);
    assert.equal(f.count('addVip'), 0);
    await f.manager.handleRedemption(later);
    await f.manager.retryRedemption(later.id);
    await f.restart().runMaintenance({ scan: false });
    assert.equal(f.count('addVip'), 0, `${failure}: a later request must not bypass earlier backoff`);
    delete f.faults[failure];
    f.clock.value = +saved.availableAt;
    await f.manager.runMaintenance({ scan: false });
    assert.equal((await f.store.get('redemption', earlier.id)).status, 'fulfilled');
    assert.equal((await f.store.get('redemption', later.id)).status, 'refunded');
    assert.deepEqual([...f.vips.keys()], ['11']);
  }
});

test('First skips an ineligible or definitely failed earliest entrant and grants the next eligible entrant', async () => {
  for (const failure of ['alreadyVip', 'assignmentFailure']) {
    const f = await streamFixture();
    const at = f.clock.value;
    const earlier = f.event('first', '11', new Date(at - 500));
    const later = f.event('second', '12', new Date(at - 499));
    if (failure === 'alreadyVip') f.vips.set('11', f.user('11'));
    else f.faults.addVip = (id) => { if (id === '11') throw apiError('Definite rejection', 409); };
    await f.manager.acceptRedemption(later);
    await f.manager.acceptRedemption(earlier);
    await f.manager.runMaintenance({ scan: false });
    f.clock.value += 2000;
    await f.manager.runMaintenance({ scan: false });
    assert.equal(f.requests.get(earlier.id).status, 'CANCELED');
    assert.equal(f.requests.get(later.id).status, 'FULFILLED');
    assert.equal(f.vips.has('12'), true);
    assert.equal(f.count('addVip'), failure === 'alreadyVip' ? 1 : 2);
    const reward = (await f.manager.getState()).rewards[0];
    assert.equal(reward.sessionSuccessful, 1);
    assert.equal(reward.sessionReserved, 0);
  }
});

test('an unknown First assignment holds its slot through refunds and restart until absence is confirmed', async () => {
  const f = await streamFixture();
  const at = f.clock.value;
  const earlier = f.event('first', '11', new Date(at - 500));
  const later = f.event('second', '12', new Date(at - 499));
  f.faults.addVip = (id) => {
    if (id === '11') { f.vips.set(id, f.user(id)); throw apiError('Acknowledgement lost', 502, { deliveryState: 'UNKNOWN' }); }
  };
  await f.manager.acceptRedemption(later);
  await f.manager.acceptRedemption(earlier);
  await f.manager.runMaintenance({ scan: false });
  f.clock.value += 2000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', earlier.id)).status, 'review');
  assert.equal(f.requests.get(later.id).status, 'CANCELED');
  assert.equal(f.count('addVip'), 1);
  await f.manager.rejectRedemption(earlier.id);
  delete f.faults.addVip;
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', earlier.id)).sessionQuotaHeld, true);
  const third = f.event('third', '13', new Date(at - 600));
  assert.equal((await f.manager.handleRedemption(third)).failureReason, 'sessionLimit');
  assert.deepEqual([...f.vips.keys()], ['11']);
  assert.equal(f.count('addVip'), 1);
  await f.manager.revoke('11');
  await f.manager.verifyRedemption(earlier.id);
  assert.equal((await f.store.get('redemption', earlier.id)).sessionQuotaHeld, false);
  f.clock.value += 1;
  const fourth = f.event('fourth', '14');
  assert.equal((await f.manager.handleRedemption(fourth)).status, 'pending');
  f.clock.value += 2000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.requests.get(fourth.id).status, 'FULFILLED');
  assert.deepEqual([...f.vips.keys()], ['14']);
});

test('pause and refund failures cannot award a second First winner while recovery is pending', async () => {
  const f = await streamFixture();
  const at = f.clock.value;
  const earlier = f.event('first', '11', new Date(at - 500));
  const later = f.event('second', '12', new Date(at - 499));
  f.faults.updateReward = () => { throw apiError('Pause unavailable', 503); };
  f.faults.updateRedemption = (_reward, _id, status) => {
    if (status === 'CANCELED') throw apiError('Refund unavailable', 503, { deliveryState: 'UNKNOWN' });
  };
  await f.manager.acceptRedemption(later);
  await f.manager.acceptRedemption(earlier);
  await f.manager.runMaintenance({ scan: false });
  f.clock.value += 2000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', earlier.id)).status, 'fulfilled');
  assert.equal((await f.store.get('redemption', later.id)).status, 'refund_pending');
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.rewards.get('reward1').is_paused, false);
  await f.restart().handleRedemption(f.event('third', '13'));
  assert.equal(f.count('addVip'), 1);
  delete f.faults.updateReward;
  delete f.faults.updateRedemption;
  f.clock.value += 60000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.requests.get(later.id).status, 'CANCELED');
  assert.equal(f.requests.get('third').status, 'CANCELED');
  assert.equal(f.rewards.get('reward1').is_paused, true);
  assert.deepEqual([...f.vips.keys()], ['11']);
});

test('First collection deadlines and committed quotas survive duplicate delivery and restart', async () => {
  const f = await streamFixture();
  const at = f.clock.value;
  const later = f.event('second', '12', new Date(at - 499));
  const earlier = f.event('first', '11', new Date(at - 500));
  const pending = await f.manager.handleRedemption(later);
  f.clock.value += 900;
  const repeated = await f.restart().handleRedemption(later);
  assert.equal(+repeated.firstCollectionEndsAt, +pending.firstCollectionEndsAt);
  await f.manager.acceptRedemption(earlier);
  f.clock.value = at + 1999;
  assert.equal((await f.manager.retryRedemption(later.id)).operation.status, 'pending');
  assert.equal(f.count('addVip'), 0);
  f.clock.value += 1;
  await f.manager.runMaintenance({ scan: false });
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.count('updateRedemption'), 2);
  assert.equal(f.requests.get(earlier.id).status, 'FULFILLED');
  const session = await f.store.get('session', 'current');
  const quota = await f.store.get('session_quota', `${session.sessionId}:reward1`);
  assert.equal(+quota.collectionEndsAt, at + 2000);
  assert.deepEqual(quota.entries.map((entry) => entry.status), ['successful']);
});

test('the production queue path wakes at the First deadline without waiting for the 30-second poll', async (t) => {
  const f = await streamFixture({ collectionTimers: controlledCollectionTimers });
  t.after(() => f.manager.stop());
  await f.manager.start();
  await drainScheduledWork();
  const at = f.clock.value;
  await f.manager.acceptRedemption(f.event());
  await drainScheduledWork();
  assert.deepEqual(f.collectionTimers.deadlines(), [at + 2000]);
  f.collectionTimers.advance(1999);
  await drainScheduledWork();
  assert.equal(f.count('addVip'), 0);
  f.collectionTimers.advance(1);
  await drainScheduledWork();
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.requests.get('redeem1').status, 'FULFILLED');
  assert.equal(f.clock.value, at + 2000);
});

test('restart cancels the old First wake and arms only the remaining collection time', async (t) => {
  const f = await streamFixture({ collectionTimers: controlledCollectionTimers });
  t.after(() => f.manager.stop());
  const at = f.clock.value;
  await f.manager.start();
  await drainScheduledWork();
  await f.manager.acceptRedemption(f.event());
  await drainScheduledWork();
  f.collectionTimers.advance(1500);
  await f.restart().start();
  await drainScheduledWork();
  assert.deepEqual(f.collectionTimers.deadlines(), [at + 2000]);
  f.collectionTimers.advance(499);
  await drainScheduledWork();
  assert.equal(f.count('addVip'), 0);
  f.collectionTimers.advance(1);
  await drainScheduledWork();
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.requests.get('redeem1').status, 'FULFILLED');
});

test('a First receipt accepted during in-flight maintenance still schedules its collection deadline', { timeout: 5000 }, async (t) => {
  const f = await streamFixture({ collectionTimers: controlledCollectionTimers });
  let release;
  let entered;
  t.after(async () => { if (release) release(); await f.manager.stop(); });
  const inLookup = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  let once = true;
  f.faults.getStream = async () => { if (once) { once = false; entered(); await blocked; } };
  await f.manager.start();
  await inLookup;
  const at = f.clock.value;
  await f.manager.acceptRedemption(f.event());
  release();
  await drainScheduledWork();
  assert.deepEqual(f.collectionTimers.deadlines(), [at + 2000]);
  f.collectionTimers.advance(2000);
  await drainScheduledWork();
  assert.equal(f.requests.get('redeem1').status, 'FULFILLED');
  assert.equal(f.count('addVip'), 1);
});

test('a chronological First winner outside the 100-receipt maintenance batch cannot be omitted', async () => {
  const f = await streamFixture();
  const at = f.clock.value;
  for (let index = 0; index < 125; index++) {
    await f.manager.acceptRedemption(f.event(`later-${String(index).padStart(3, '0')}`, String(index + 100), new Date(at - 800 + index)));
  }
  await f.manager.acceptRedemption(f.event('chronological-first', '11', new Date(at - 900)));
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.count('addVip'), 0);
  f.clock.value += 2000;
  for (let pass = 0; pass < 3; pass++) await f.manager.runMaintenance({ scan: false });
  assert.equal(f.requests.get('chronological-first').status, 'FULFILLED');
  assert.equal([...f.requests.values()].filter((row) => row.status === 'CANCELED').length, 125);
  assert.equal(f.count('addVip'), 1);
  assert.deepEqual([...f.vips.keys()], ['11']);
});

test('a late earlier Twitch timestamp never steals a First winner whose VIP was already committed', async () => {
  const f = await streamFixture();
  const at = f.clock.value;
  const winner = f.event('already-won', '12', new Date(at - 400));
  await f.manager.handleRedemption(winner);
  f.clock.value += 2000;
  assert.equal((await f.manager.handleRedemption(winner)).status, 'fulfilled');
  f.clock.value += 1;
  const delayed = f.event('late-earlier', '11', new Date(at - 500));
  assert.equal((await f.manager.handleRedemption(delayed)).failureReason, 'sessionLimit');
  assert.equal(f.requests.get(delayed.id).status, 'CANCELED');
  assert.equal(f.requests.get(winner.id).status, 'FULFILLED');
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.count('removeVip'), 0);
  assert.deepEqual([...f.vips.keys()], ['12']);
});

test('an earlier receipt arriving while the selected First Add is in flight cannot steal its reserved slot', { timeout: 5000 }, async (t) => {
  const f = await streamFixture();
  const at = f.clock.value;
  const selected = f.event('selected', '12', new Date(at - 400));
  let enter;
  let release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  f.faults.addVip = async () => { enter(); await blocked; };
  await f.manager.handleRedemption(selected);
  f.clock.value += 2000;
  const assigning = f.manager.handleRedemption(selected);
  await entered;
  const session = await f.store.get('session', 'current');
  assert.deepEqual((await f.store.get('session_quota', `${session.sessionId}:reward1`)).entries.map((entry) => entry.status), ['reserved']);
  const delayed = f.event('late-earlier', '11', new Date(at - 500));
  await f.manager.acceptRedemption(delayed);
  const competing = f.manager.handleRedemption(delayed);
  release();
  await Promise.all([assigning, competing]);
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.requests.get(selected.id).status, 'FULFILLED');
  assert.equal(f.requests.get(delayed.id).status, 'CANCELED');
  assert.equal(f.count('addVip'), 1);
  assert.deepEqual([...f.vips.keys()], ['12']);
});

test('a legacy prepared First reservation keeps priority over an earlier timestamp after upgrade', async () => {
  const f = await streamFixture();
  const at = f.clock.value;
  const reserved = f.event('reserved', '12', new Date(at - 400));
  f.faults.addVip = () => { throw apiError('Add rate limit', 429, { retryable: true, retryAfterMs: 60000 }); };
  await f.manager.handleRedemption(reserved);
  f.clock.value += 2000;
  assert.equal((await f.manager.handleRedemption(reserved)).status, 'granting');
  const saved = await f.store.get('redemption', reserved.id);
  const session = await f.store.get('session', 'current');
  await f.store.set('redemption', reserved.id, { firstCollectionEndsAt: undefined });
  await f.store.set('session_quota', `${session.sessionId}:reward1`, { collectionOpenedAt: undefined, collectionEndsAt: undefined });
  await f.restart().handleRedemption(f.event('late-earlier', '11', new Date(at - 500)));
  assert.equal(f.requests.get('late-earlier').status, 'CANCELED');
  assert.equal(f.count('addVip'), 1);
  delete f.faults.addVip;
  f.clock.value = +saved.availableAt;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.requests.get(reserved.id).status, 'FULFILLED');
  assert.deepEqual([...f.vips.keys()], ['12']);
  assert.equal(f.count('addVip'), 2);
});

test('First collection does not delay rewards allowing multiple winners or manual session grants', async () => {
  const f = await streamFixture({ maxPerStream: 2 });
  const at = f.clock.value;
  assert.equal((await f.manager.handleRedemption(f.event('first', '11'))).status, 'fulfilled');
  assert.equal((await f.manager.handleRedemption(f.event('second', '12'))).status, 'fulfilled');
  assert.equal((await f.manager.handleRedemption(f.event('third', '13'))).failureReason, 'sessionLimit');
  assert.equal(f.clock.value, at);
  assert.equal(f.count('addVip'), 2);
  const manual = await streamFixture();
  await manual.manager.grant({ username: 'viewer11', vipType: 'stream_session' });
  assert.equal(manual.count('addVip'), 1);
  assert.equal((await manual.manager.getState()).rewards[0].sessionSuccessful, 0);
});

test('the first stream-session winner has no clock expiry and later requests refund', async () => {
  const f = await streamFixture();
  const result = await collectedRedemption(f, f.event());
  assert.equal(result.status, 'fulfilled');
  assert.equal(result.vipType, 'stream_session');
  const grant = await f.store.get('grant', '11');
  assert.equal(grant.expiresAt, null);
  assert.ok(grant.sessionId);
  const second = await collectedRedemption(f, f.event('redeem2', '12'));
  assert.equal(second.status, 'refunded');
  assert.equal(second.failureReason, 'sessionLimit');
  const state = await f.manager.getState();
  assert.equal(state.rewards[0].sessionSuccessful, 1);
  assert.equal(state.rewards[0].sessionReserved, 0);
  assert.equal(state.rewards[0].autoPausedReason, 'session_limit');
  assert.equal(f.rewards.get('reward1').is_paused, true);
  assert.equal(f.count('addVip'), 1);
});

test('ineligible viewers and definite assignment failures do not consume a winner slot', async () => {
  for (const kind of ['alreadyVip', 'assignmentFailure']) {
    const f = await streamFixture();
    if (kind === 'alreadyVip') f.vips.set('11', f.user('11'));
    else f.faults.addVip = (id) => { if (id === '11') throw apiError('No available slots', 409); };
    assert.equal((await collectedRedemption(f, f.event())).status, 'refunded');
    const before = await f.manager.getState();
    assert.equal(before.rewards[0].sessionSuccessful, 0);
    assert.equal(before.rewards[0].sessionReserved, 0);
    assert.equal((await collectedRedemption(f, f.event('redeem2', '12'))).status, 'fulfilled');
    assert.equal((await f.manager.getState()).rewards[0].sessionSuccessful, 1);
  }
});

test('refunding an ambiguous assignment keeps its slot until VIP absence is confirmed', async () => {
  const f = await streamFixture();
  f.faults.addVip = (id) => { if (id === '11') { f.vips.set(id, f.user(id)); throw apiError('Lost acknowledgement', 502, { deliveryState: 'UNKNOWN' }); } };
  assert.equal((await collectedRedemption(f, f.event())).status, 'review');
  assert.equal((await f.manager.getState()).rewards[0].sessionReserved, 1);
  assert.equal((await collectedRedemption(f, f.event('redeem2', '12'))).failureReason, 'sessionLimit');
  assert.equal((await f.manager.rejectRedemption('redeem1')).operation.status, 'refunded');
  assert.equal(f.vips.has('11'), true);
  assert.equal((await f.store.get('redemption', 'redeem1')).sessionQuotaHeld, true);
  assert.equal((await collectedRedemption(f, f.event('redeem3', '13'))).failureReason, 'sessionLimit');
  await f.manager.revoke('11');
  assert.equal((await collectedRedemption(f, f.event('redeem4', '14'))).status, 'fulfilled');
  assert.equal((await f.manager.getState()).rewards[0].sessionSuccessful, 1);
  assert.equal((await f.store.get('redemption', 'redeem1')).sessionQuotaHeld, false);
});

test('confirming an uncertain stream assignment consumes its reserved slot exactly once', async () => {
  const f = await streamFixture();
  await unknownAssignment(f);
  const mutations = f.count('addVip') + f.count('removeVip') + f.count('updateRedemption') + f.count('updateReward');
  const checked = await f.manager.verifyRedemption('redeem1');
  assert.equal(checked.operation.canConfirm, true);
  assert.equal(f.count('addVip') + f.count('removeVip') + f.count('updateRedemption') + f.count('updateReward'), mutations);
  const input = { confirmed: true, verificationId: checked.operation.recovery.verificationId };
  await f.manager.confirmRedemption('redeem1', input);
  await f.restart().confirmRedemption('redeem1', input);
  const reward = (await f.manager.getState()).rewards[0];
  assert.equal(reward.sessionSuccessful, 1);
  assert.equal(reward.sessionReserved, 0);
  assert.equal((await f.store.get('grant', '11')).expiresAt, null);
  assert.equal(f.count('addVip'), 1);
});

test('offline ingress is DB-only and the recorded grace deadline survives settings changes', async () => {
  const f = await streamFixture();
  await collectedRedemption(f, f.event());
  f.clock.value += 1000;
  f.offline();
  const event = { type: 'stream.offline', event: { broadcaster_user_id: '99' }, timestamp: new Date(f.clock.value).toISOString(), messageId: 'offline-1' };
  const calls = f.calls.length;
  await f.manager.acceptStreamEvent(event);
  await f.manager.acceptStreamEvent(event);
  assert.equal(f.calls.length, calls);
  assert.equal((await f.store.list('stream_event')).length, 1);
  await f.manager.runMaintenance({ scan: false });
  const session = await f.store.get('session', 'current');
  assert.equal(session.status, 'grace');
  const deadline = +session.graceEndsAt;
  assert.equal(deadline, f.clock.value + 300000);
  assert.equal(f.vips.has('11'), true);
  await f.manager.updateSettings({ reconnectGraceMinutes: 60 });
  f.clock.value = deadline - 1;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(+(await f.store.get('session', 'current')).graceEndsAt, deadline);
  assert.equal(f.vips.has('11'), true);
  f.clock.value = deadline;
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('session', 'current')).status, 'ended');
  assert.equal(f.vips.has('11'), false);
  assert.equal((await f.store.get('grant', '11')).status, 'expired');
});

test('a short reconnect keeps the same winner and logical stream session', async () => {
  const f = await streamFixture();
  await collectedRedemption(f, f.event());
  const original = (await f.store.get('grant', '11')).sessionId;
  f.clock.value += 60000;
  f.offline();
  await f.manager.runMaintenance({ scan: false });
  f.clock.value += 120000;
  f.live('101', f.clock.value);
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('session', 'current')).sessionId, original);
  assert.equal(f.vips.has('11'), true);
  assert.equal((await collectedRedemption(f, f.event('redeem2', '12'))).failureReason, 'sessionLimit');
  assert.equal(f.count('removeVip'), 0);
});

test('session winner count survives removal but a later stream opens a new winner slot', async () => {
  const f = await streamFixture();
  await f.manager.updateSettings({ reconnectGraceMinutes: 0 });
  await collectedRedemption(f, f.event());
  const oldSession = (await f.store.get('grant', '11')).sessionId;
  await f.manager.revoke('11');
  assert.equal((await collectedRedemption(f, f.event('redeem2', '12'))).failureReason, 'sessionLimit');
  f.clock.value += 60000;
  f.offline();
  await f.manager.runMaintenance({ scan: false });
  f.clock.value += 60000;
  f.live('101', f.clock.value);
  await f.manager.runMaintenance({ scan: false });
  assert.notEqual((await f.store.get('session', 'current')).sessionId, oldSession);
  assert.equal(f.rewards.get('reward1').is_paused, false);
  assert.equal((await collectedRedemption(f, f.event('redeem3', '13'))).status, 'fulfilled');
});

test('stream API errors never become offline evidence or revoke the current winner', async () => {
  const f = await streamFixture();
  await collectedRedemption(f, f.event());
  f.clock.value += 86400000;
  f.faults.getStream = () => { throw apiError('Twitch unavailable', 503); };
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
  assert.equal((await f.store.get('session', 'current')).status, 'live');
  const state = await f.manager.getState();
  assert.equal(state.session.status, 'unknown');
  assert.equal(state.session.verified, false);
  assert.equal(state.rewards[0].autoPausedReason, 'unknown');
  assert.equal((await collectedRedemption(f, f.event('redeem2', '12'))).status, 'pending');
  assert.equal(f.count('addVip'), 1);
});

test('First reopens after a failed stream check when the verified live row includes a cursor', async (t) => {
  const f = await streamFixture();
  t.after(() => f.manager.quiesce());
  f.faults.getStream = () => { throw apiError('Could not read the Twitch response. Try again shortly.', 502); };
  await f.manager.runMaintenance({ scan: false });
  let state = await f.manager.getState();
  assert.equal(state.session.status, 'unknown');
  assert.equal(state.session.verified, false);
  assert.equal(state.rewards[0].autoPausedReason, 'unknown');
  assert.equal(f.rewards.get('reward1').is_paused, true);

  // Exercise the real stream response decoder, not the manager fixture's
  // permissive stream stub. A valid row is still live evidence with a cursor.
  const streamApi = createTwitchVipApi({
    getBroadcasterId: async () => '99', getClientId: () => 'test-app',
    getStoredAuth: async () => ({ twitchUserId: '99', accessToken: 'test-token' }),
    fetchImpl: async () => new Response(JSON.stringify({ data: [f.stream.value], pagination: { cursor: 'IA' } }), { status: 200 }),
    now: () => f.clock.value
  });
  f.api.getStream = streamApi.getStream;
  f.clock.value += 60000;
  await f.restart().runMaintenance({ scan: false });
  state = await f.manager.getState();
  assert.equal(state.session.status, 'live');
  assert.equal(state.session.verified, true);
  assert.equal(state.rewards[0].autoPausedReason, '');
  assert.equal(f.rewards.get('reward1').is_paused, false);
  assert.equal((await collectedRedemption(f, f.event('first', '11'))).status, 'fulfilled');
  assert.equal((await collectedRedemption(f, f.event('second', '12'))).failureReason, 'sessionLimit');
  assert.equal(f.count('addVip'), 1);
  assert.deepEqual([...f.vips.keys()], ['11']);
});

test('an already-pending First request survives restart and automatically grants once after stream verification recovers', async (t) => {
  const f = await streamFixture();
  t.after(() => f.manager.quiesce());
  const event = f.event('pending-first', '11');
  f.faults.getStream = () => { throw apiError('Could not read the Twitch response. Try again shortly.', 502); };
  const pending = await f.manager.handleRedemption(event);
  assert.equal(pending.status, 'pending');
  assert.match(pending.lastError, /Stream status could not be verified/);
  assert.equal(f.count('addVip'), 0);
  assert.equal(f.count('updateRedemption'), 0);
  assert.equal(f.requests.get(event.id).status, 'UNFULFILLED');
  const stored = await f.store.get('redemption', event.id);
  assert.equal(stored.phase, undefined);
  assert.ok(+stored.availableAt > f.clock.value);

  const streamApi = createTwitchVipApi({
    getBroadcasterId: async () => '99', getClientId: () => 'test-app',
    getStoredAuth: async () => ({ twitchUserId: '99', accessToken: 'test-token' }),
    fetchImpl: async () => new Response(JSON.stringify({ data: [f.stream.value], pagination: { cursor: 'IA' } }), { status: 200 }),
    now: () => f.clock.value
  });
  f.api.getStream = streamApi.getStream;
  f.clock.value += 60000;
  // Normal maintenance recovers the stored receipt, without another viewer
  // redeem, manual retry, or a reward queue rescan creating it again.
  await f.restart().runMaintenance({ scan: false });
  const recovered = await f.store.get('redemption', event.id);
  assert.equal(recovered.status, 'fulfilled');
  assert.equal(recovered.id, stored.id);
  assert.equal(+recovered.createdAt, +stored.createdAt);
  assert.equal(+recovered.redeemedAt, +stored.redeemedAt);
  assert.equal(f.requests.get(event.id).status, 'FULFILLED');
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('addVip'), 1);
  assert.deepEqual(f.calls.filter(([method]) => method === 'updateRedemption').map((call) => call[3]), ['FULFILLED']);
  const grant = await f.store.get('grant', '11');
  assert.equal(grant.vipType, 'stream_session');
  assert.equal(grant.sessionId, (await f.store.get('session', 'current')).sessionId);

  // Duplicate webhook delivery and a moderator retry after completion must
  // reconcile the same operation, without granting or settling it again.
  assert.equal((await f.manager.handleRedemption(event)).status, 'fulfilled');
  assert.equal((await f.manager.retryRedemption(event.id)).operation.status, 'fulfilled');
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.list('redemption')).length, 1);
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.count('updateRedemption'), 1);
  assert.equal((await f.manager.getState()).rewards[0].sessionSuccessful, 1);
});

test('deploying from serialized v37.9.1 state retains the current First winner, session, and full quota', async (t) => {
  for (const downtimeMs of [90000, 3600000]) {
    const f = await deployedLegacyFirst(downtimeMs);
    t.after(() => f.manager.stop());
    const savedGrant = await f.store.get('grant', f.legacy.winner);
    const savedQuota = await f.store.get('session_quota', `${f.legacy.sessionId}:reward1`);
    const savedReceipt = await f.store.get('redemption', f.legacy.redemptionId);
    const savedSession = await f.store.get('session', 'current');
    assert.ok(savedGrant.grantedAt instanceof Date, 'the fixture restores persisted date types');
    assert.equal(f.count('addVip'), 0);
    await f.manager.start();
    await drainScheduledWork();
    assert.ok(f.count('getStream') > 0, 'startup must verify the live stream rather than only display the saved snapshot');
    assert.equal(+(await f.store.get('session_monitor', 'current')).lastSuccessAt, f.clock.value);
    const state = await f.manager.getState();
    assert.equal(state.session.status, 'live');
    assert.equal(state.session.verified, true);
    assert.equal(state.session.sessionId, f.legacy.sessionId);
    assert.equal(state.rewards[0].maxPerStream, 1);
    assert.equal(state.rewards[0].sessionSuccessful, 1);
    assert.equal(state.rewards[0].sessionReserved, 0);
    assert.equal(state.rewards[0].autoPausedReason, 'session_limit');
    assert.equal(f.rewards.get('reward1').is_paused, true);
    assert.equal(f.vips.has(f.legacy.winner), true);
    assert.deepEqual(await f.store.get('grant', f.legacy.winner), savedGrant);
    assert.deepEqual(await f.store.get('session_quota', `${f.legacy.sessionId}:reward1`), savedQuota);
    assert.deepEqual(await f.store.get('redemption', f.legacy.redemptionId), savedReceipt);
    assert.deepEqual((await f.store.get('session', 'current')).segments, savedSession.segments);
    assert.equal(f.count('addVip'), 0);
    assert.equal(f.count('removeVip'), 0);
    assert.equal(f.count('updateRedemption'), 0);

    // Even an old webhook and a new request cannot reuse the occupied slot.
    const duplicate = { ...f.requests.get(f.legacy.redemptionId), status: 'UNFULFILLED' };
    assert.equal((await f.manager.handleRedemption(duplicate)).status, 'fulfilled');
    const late = await collectedRedemption(f, f.event('after-deploy', '12'));
    assert.equal(late.status, 'refunded');
    assert.equal(late.failureReason, 'sessionLimit');
    assert.equal(f.requests.get('after-deploy').status, 'CANCELED');
    assert.equal(f.count('addVip'), 0);
    assert.equal(f.count('removeVip'), 0);
    assert.deepEqual([...f.vips.keys()], [f.legacy.winner]);
    assert.equal((await f.manager.getState()).rewards[0].sessionSuccessful, 1);
    const beforeStop = clone([...f.store.docs]);
    await f.manager.stop();
    assert.deepEqual([...f.store.docs], beforeStop, 'graceful shutdown leaves the saved session and quota intact');
  }
});

test('an unavailable stream check after deployment preserves the legacy winner and quota until verification recovers', async (t) => {
  const f = await deployedLegacyFirst(3600000);
  t.after(() => f.manager.stop());
  f.faults.getStream = () => { throw apiError('Twitch unavailable', 503); };
  await f.manager.start();
  await drainScheduledWork();
  const unknown = await f.manager.getState();
  assert.equal(unknown.session.status, 'unknown');
  assert.equal(unknown.session.sessionId, f.legacy.sessionId);
  assert.equal(unknown.session.lastKnownStatus, 'live');
  assert.equal(unknown.rewards[0].sessionSuccessful, 1);
  assert.equal(f.rewards.get('reward1').is_paused, true);
  assert.equal((await f.store.get('grant', f.legacy.winner)).status, 'active');
  assert.equal(f.vips.has(f.legacy.winner), true);
  assert.equal(f.count('addVip') + f.count('removeVip') + f.count('updateRedemption'), 0);
  delete f.faults.getStream;
  f.clock.value += 60000;
  await f.manager.runMaintenance({ scan: false });
  const recovered = await f.manager.getState();
  assert.equal(recovered.session.status, 'live');
  assert.equal(recovered.session.sessionId, f.legacy.sessionId);
  assert.equal(recovered.rewards[0].sessionSuccessful, 1);
  assert.equal(recovered.rewards[0].autoPausedReason, 'session_limit');
  assert.equal(f.rewards.get('reward1').is_paused, true);
  assert.equal(f.count('addVip') + f.count('removeVip') + f.count('updateRedemption'), 0);
});

test('a legacy First winner still expires after a confirmed stream end and the following stream gets a new quota', async (t) => {
  const f = await deployedLegacyFirst();
  t.after(() => f.manager.stop());
  await f.manager.start();
  await drainScheduledWork();
  f.clock.value += 60000;
  f.offline();
  await f.manager.runMaintenance({ scan: false });
  const grace = await f.store.get('session', 'current');
  assert.equal(grace.status, 'grace');
  assert.equal(grace.sessionId, f.legacy.sessionId);
  assert.equal(f.vips.has(f.legacy.winner), true);
  assert.equal(f.count('removeVip'), 0);
  f.clock.value = +new Date(grace.graceEndsAt);
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has(f.legacy.winner), false);
  assert.equal(f.count('removeVip'), 1);
  assert.equal((await f.store.get('grant', f.legacy.winner)).status, 'expired');
  assert.equal((await f.store.get('session', 'current')).status, 'ended');
  assert.equal((await f.store.get('redemption', f.legacy.redemptionId)).status, 'fulfilled');
  f.clock.value += 60000;
  f.live('next-stream', f.clock.value);
  await f.manager.runMaintenance({ scan: false });
  const next = await f.manager.getState();
  assert.notEqual(next.session.sessionId, f.legacy.sessionId);
  assert.equal(next.rewards[0].sessionSuccessful, 0);
  assert.equal(f.rewards.get('reward1').is_paused, false);
  assert.equal((await collectedRedemption(f, f.event('next-stream-first', '12'))).status, 'fulfilled');
  assert.equal(f.count('addVip'), 1);
  assert.equal((await f.store.get('session_quota', `${f.legacy.sessionId}:reward1`)).entries[0].status, 'successful');
});

test('restart detects a missed stream transition and removes only its old session winner', async () => {
  const f = await streamFixture();
  f.vips.set('12', f.user('12'));
  await collectedRedemption(f, f.event());
  const oldSession = (await f.store.get('grant', '11')).sessionId;
  f.clock.value += 3600000;
  f.live('101', f.clock.value - 60000);
  await f.restart().runMaintenance({ scan: false });
  assert.notEqual((await f.store.get('session', 'current')).sessionId, oldSession);
  assert.equal(f.vips.has('11'), false);
  assert.equal(f.vips.has('12'), true);
  assert.equal((await f.store.get('session_archive', oldSession)).status, 'ended');
  assert.equal((await collectedRedemption(f, f.event('redeem2', '13'))).status, 'fulfilled');
});

test('a redemption from an offline gap or previous stream cannot transfer to the new session', async () => {
  const f = await streamFixture();
  await f.manager.updateSettings({ reconnectGraceMinutes: 0 });
  await f.manager.runMaintenance({ scan: false });
  const old = f.event('old', '11');
  f.clock.value += 60000;
  f.offline();
  await f.manager.runMaintenance({ scan: false });
  const gap = f.event('gap', '12');
  f.clock.value += 60000;
  f.live('101', f.clock.value);
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await collectedRedemption(f, old)).status, 'refunded');
  assert.equal((await collectedRedemption(f, gap)).status, 'refunded');
  assert.equal(f.count('addVip'), 0);
  assert.equal((await collectedRedemption(f, f.event('new', '13'))).status, 'fulfilled');
});

test('an uncertain assignment cannot be confirmed into a later stream', async () => {
  const f = await streamFixture();
  await f.manager.updateSettings({ reconnectGraceMinutes: 0 });
  await unknownAssignment(f);
  f.clock.value += 60000;
  f.offline();
  await f.manager.runMaintenance({ scan: false });
  f.clock.value += 60000;
  f.live('101', f.clock.value);
  const checked = await f.manager.verifyRedemption('redeem1');
  assert.equal(checked.operation.canConfirm, false);
  assert.match(checked.operation.recoveryReason, /original stream session/);
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
  await f.manager.rejectRedemption('redeem1');
  assert.equal(f.vips.has('11'), true);
  delete f.faults.addVip;
  assert.equal((await collectedRedemption(f, f.event('redeem2', '12'))).status, 'fulfilled');
});

test('a delayed prepared session assignment refunds if its original session ends', async () => {
  const f = await streamFixture();
  await f.manager.updateSettings({ reconnectGraceMinutes: 0 });
  f.faults.addVip = () => { throw apiError('Rate limit', 429, { retryable: true, retryAfterMs: 60000 }); };
  assert.equal((await collectedRedemption(f, f.event())).status, 'granting');
  assert.equal((await f.manager.getState()).rewards[0].sessionReserved, 1);
  delete f.faults.addVip;
  f.clock.value += 60000;
  f.offline();
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'refunded');
  assert.equal((await f.manager.getState()).rewards[0].sessionReserved, 0);
  assert.equal(f.count('addVip'), 1);
});

test('a session grant checkpoint repairs quota without adding VIP twice', async () => {
  const f = await streamFixture();
  let once = true;
  f.store.fault = (stage, kind, _id, patch) => {
    if (once && stage === 'before' && kind === 'session_quota' && patch.entries?.some((entry) => entry.status === 'successful')) {
      once = false; throw new Error('Quota checkpoint unavailable');
    }
  };
  await assert.rejects(collectedRedemption(f, f.event()), /checkpoint/);
  assert.equal((await f.store.get('grant', '11')).managed, true);
  f.store.fault = null;
  await f.restart().runMaintenance({ scan: false });
  const state = await f.manager.getState();
  assert.equal(state.rewards[0].sessionSuccessful, 1);
  assert.equal(state.rewards[0].sessionReserved, 0);
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfilled');
  assert.equal(f.count('addVip'), 1);
});

test('an archived end cannot be revived after losing the current-session checkpoint', async () => {
  const f = await streamFixture();
  await f.manager.updateSettings({ reconnectGraceMinutes: 0 });
  await collectedRedemption(f, f.event());
  const original = await f.store.get('session', 'current');
  f.clock.value += 60000;
  f.offline();
  let once = true;
  f.store.fault = (stage, kind, _id, patch) => {
    if (once && stage === 'before' && kind === 'session' && patch.status === 'ended') { once = false; throw new Error('Current pointer unavailable'); }
  };
  await assert.rejects(f.manager.runMaintenance({ scan: false }), /pointer/);
  assert.equal((await f.store.get('session_archive', original.sessionId)).status, 'ended');
  assert.equal((await f.store.get('session', 'current')).status, 'live');
  f.store.fault = null;
  f.live('100', +original.startedAt);
  await f.restart().runMaintenance({ scan: false });
  const current = await f.store.get('session', 'current');
  assert.notEqual(current.sessionId, original.sessionId);
  assert.equal(current.status, 'live');
  assert.equal(f.vips.has('11'), false);
  assert.equal((await collectedRedemption(f, f.event('redeem2', '12'))).status, 'fulfilled');
});

test('manual Stream Session VIP and Make Permanent retain explicit administrative control', async () => {
  const f = await streamFixture();
  await f.manager.grant({ username: 'viewer11', vipType: 'stream_session' });
  assert.equal((await f.manager.getState()).rewards[0].sessionSuccessful, 0);
  assert.equal((await f.store.get('grant', '11')).vipType, 'stream_session');
  await assert.rejects(f.manager.extend('11', { durationAmount: 1, durationUnit: 'days' }), /Temporary VIP/);
  await f.manager.makePermanent('11');
  await f.manager.updateSettings({ reconnectGraceMinutes: 0 });
  f.clock.value += 60000;
  f.offline();
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  assert.equal((await f.store.get('grant', '11')).vipType, 'permanent');
});

test('shared responses inherit globally while existing saved rewards preserve overrides', async () => {
  const f = await fixture();
  const initial = await f.manager.getState();
  assert.equal(initial.session.status, 'unknown');
  assert.equal(initial.session.verified, false);
  assert.equal(initial.rewards[0].responseMode, 'override');
  assert.equal(initial.rewards[0].effectiveResponses.enabled, false);
  await f.manager.updateSettings({ responses: { success: '@{user}, shared message' } });
  const created = await f.manager.createReward({ title: 'Shared VIP', cost: 100, vipType: 'permanent' });
  assert.equal(created.reward.responseMode, 'inherit');
  assert.equal(created.reward.effectiveResponses.success, '@{user}, shared message');
  await f.manager.updateReward('reward1', { responseMode: 'inherit' });
  await f.manager.handleRedemption(f.event());
  await f.manager.updateSettings({ responses: { success: '@{user}, revised shared message' } });
  await f.manager.flushResponseNotices();
  assert.equal(f.notices[0].text, '@viewer11, shared message');
  const settings = await f.manager.getSettings();
  assert.equal(settings.responses.alreadySession, DEFAULT_VIP_RESPONSES.alreadySession);
  assert.equal(settings.reconnectGraceMinutes, 5);
});

test('the global response switch immediately mutes inherited and overridden queued messages', async () => {
  const f = await fixture({ responses: { ...enabledResponses(), success: '@{user}, override' }, responseMode: 'override' });
  await f.manager.handleRedemption(f.event());
  await f.manager.updateSettings({ responses: { enabled: false } });
  assert.equal((await f.manager.getState()).rewards[0].effectiveResponses.enabled, false);
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 0);
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'superseded');
  await f.manager.updateReward('reward1', { responseMode: 'inherit' });
  await f.manager.handleRedemption(f.event('redeem2', '12'));
  await f.manager.updateSettings({ responses: { enabled: true } });
  await f.manager.flushResponseNotices();
  assert.equal(f.notices.length, 0);
  assert.equal((await f.store.get('redemption', 'redeem2')).responseSnapshot.enabled, false);
});

test('response-only edits never republish Twitch fields or disturb an external pause', async () => {
  const f = await fixture({ responses: enabledResponses() });
  f.rewards.set('reward1', { ...f.rewards.get('reward1'), title: 'Changed on Twitch', is_paused: true, is_enabled: false });
  const calls = f.count('updateReward');
  await f.manager.updateReward('reward1', { responseMode: 'override', responses: { success: '@{user} customized' } });
  assert.equal(f.count('updateReward'), calls);
  assert.equal(f.rewards.get('reward1').title, 'Changed on Twitch');
  assert.equal(f.rewards.get('reward1').is_paused, true);
  assert.equal(f.rewards.get('reward1').is_enabled, false);
});

test('existing Stream Session VIP rejects other reward types with its specific response', async () => {
  const f = await streamFixture({ responses: enabledResponses() });
  await collectedRedemption(f, f.event());
  await f.manager.updateReward('reward1', { vipType: 'permanent', title: 'Permanent VIP' });
  const result = await collectedRedemption(f, f.event('redeem2'));
  assert.equal(result.failureReason, 'alreadySession');
  assert.equal(result.status, 'refunded');
  await f.manager.flushResponseNotices();
  assert.match(f.notices.find((notice) => notice.outcome === 'alreadySession').text, /Stream Session VIP/);
  assert.equal((await f.store.get('grant', '11')).vipType, 'stream_session');
  assert.equal(f.count('addVip'), 1);
});

test('stream API backoff is shared by forced admissions and pending EventSub hints', async () => {
  const f = await streamFixture();
  f.faults.getStream = () => { throw apiError('Get Streams rate limit', 429, { retryAfterMs: 60000 }); };
  assert.equal((await collectedRedemption(f, f.event())).status, 'pending');
  assert.equal(+(await f.store.get('redemption', 'redeem1')).availableAt, f.clock.value + 60000);
  assert.equal((await collectedRedemption(f, f.event('redeem2', '12'))).status, 'pending');
  await f.manager.acceptStreamEvent({ type: 'stream.online', event: { broadcaster_user_id: '99', id: '100' },
    timestamp: new Date(f.clock.value).toISOString(), messageId: 'online-during-backoff' });
  await f.manager.runMaintenance({ scan: false });
  f.clock.value += 59999;
  await f.restart().retryRedemption('redeem2');
  assert.equal(f.count('getStream'), 1);
  assert.equal(f.count('addVip'), 0);
  f.clock.value += 1;
  delete f.faults.getStream;
  // Recovery must honor the older queued contender, even when a newer handler
  // call is what wakes processing after the shared stream API backoff.
  assert.equal((await collectedRedemption(f, f.event('redeem3', '13'))).status, 'refunded');
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfilled');
  assert.equal((await f.manager.retryRedemption('redeem2')).operation.status, 'refunded');
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.count('getStream') > 1, true);
});

test('stream success preflight suppresses offline or replacement-session announcements without mutations', async () => {
  for (const scenario of ['offline', 'newStream']) {
    const f = await streamFixture({ responses: enabledResponses() });
    await collectedRedemption(f, f.event());
    const sessionId = (await f.store.get('session', 'current')).sessionId;
    const mutations = f.count('updateReward') + f.count('removeVip') + f.count('updateRedemption');
    if (scenario === 'offline') f.offline();
    else { f.clock.value += 600000; f.live('200', f.clock.value); }
    await f.manager.flushResponseNotices();
    assert.equal(f.notices.length, 0);
    assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'superseded');
    assert.equal((await f.store.get('session', 'current')).sessionId, sessionId);
    assert.equal((await f.store.get('session', 'current')).status, 'live');
    assert.equal(f.count('updateReward') + f.count('removeVip') + f.count('updateRedemption'), mutations);
    assert.equal(f.vips.has('11'), true);
  }
});

test('unknown stream status defers success chat and shares its retry deadline with grants', async () => {
  const f = await streamFixture({ responses: enabledResponses() });
  await collectedRedemption(f, f.event());
  f.faults.getStream = () => { throw apiError('Get Streams rate limit', 429, { retryAfterMs: 60000 }); };
  await f.manager.flushResponseNotices();
  assert.equal((await f.store.get('notice', 'redeem1:success')).status, 'pending');
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'fulfilled');
  const count = f.count('getStream');
  await collectedRedemption(f, f.event('redeem2', '12'));
  assert.equal(f.count('getStream'), count);
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.notices.length, 0);
});

test('rolling back a delivered stream winner does not reopen its successful-grant quota', async () => {
  const f = await streamFixture();
  f.faults.updateRedemption = () => { throw apiError('Queue unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  assert.equal((await collectedRedemption(f, f.event())).status, 'fulfill_pending');
  f.requests.get('redeem1').status = 'CANCELED';
  delete f.faults.updateRedemption;
  f.clock.value += 30000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'refunded');
  assert.equal((await f.manager.getState()).rewards[0].sessionSuccessful, 1);
  assert.equal((await collectedRedemption(f, f.event('redeem2', '12'))).failureReason, 'sessionLimit');
});

test('a longer explicit Twitch cooldown is not shortened to the local default backoff', async () => {
  const f = await streamFixture();
  f.faults.getStream = () => { throw apiError('Extended rate limit', 429, { retryAfterMs: 1800000 }); };
  await collectedRedemption(f, f.event());
  assert.equal(+(await f.store.get('session_monitor', 'current')).retryAt, f.clock.value + 1800000);
  assert.equal(+(await f.store.get('redemption', 'redeem1')).availableAt, f.clock.value + 1800000);
  f.clock.value += 900000;
  await f.restart().handleRedemption(f.event('redeem2', '12'));
  assert.equal(f.count('getStream'), 1);
});

test('old refunded quota holds remain visible and Verify releases only after confirmed absence', async () => {
  const f = await streamFixture();
  await unknownAssignment(f);
  await f.manager.rejectRedemption('redeem1');
  const completedAt = +(await f.store.get('redemption', 'redeem1')).completedAt;
  f.clock.value += 1000;
  for (let index = 0; index < 205; index++) {
    await f.store.insert('redemption', `recent-${index}`, { source: 'manual', status: 'done', userId: `${index + 100}`, broadcasterId: '99' });
  }
  const saved = (await f.manager.getState()).redemptions.find((row) => row.redemptionId === 'redeem1');
  assert.ok(saved);
  assert.equal(saved.status, 'refunded');
  assert.equal(saved.sessionQuotaHeld, true);
  assert.equal(saved.canVerify, true);
  assert.match(saved.recoveryReason, /winner slot remains reserved/);
  let mutations = mutationCount(f);
  let checked = await f.manager.verifyRedemption('redeem1');
  assert.equal(checked.operation.sessionQuotaHeld, true);
  assert.equal(mutationCount(f), mutations);
  f.vips.delete('11');
  f.clock.value += 1000;
  checked = await f.manager.verifyRedemption('redeem1');
  assert.equal(checked.operation.status, 'refunded');
  assert.equal(checked.operation.sessionQuotaHeld, false);
  assert.equal(checked.operation.canVerify, false);
  assert.equal(+(await f.store.get('redemption', 'redeem1')).completedAt, completedAt);
  assert.equal(mutationCount(f), mutations);
  assert.equal((await f.manager.getState()).rewards[0].sessionReserved, 0);
});

test('a verified Booster creates one owned badge and durable deduplicated lifecycle transitions', async () => {
  const f = await fixture();
  const source = await syncBooster(f);
  assert.equal(source.state, 'active');
  assert.equal(source.ownsVip, true);
  assert.equal((await f.store.get('grant', '11')).vipType, 'booster');
  assert.equal(f.count('updateRedemption'), 0);
  await syncBooster(f);
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.count('addVip'), 1);
  let transitions = await f.manager.getBoosterTransitions();
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].type, 'granted');
  assert.equal(transitions[0].twitchUserId, '11');
  assert.equal(transitions[0].broadcasterId, '99');
  await f.manager.ackBoosterTransition(transitions[0].id);
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.manager.getBoosterTransitions()).length, 0);
  await syncBooster(f, false);
  assert.equal(f.vips.has('11'), false);
  transitions = await f.manager.getBoosterTransitions();
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].type, 'removed');
  assert.equal(f.count('removeVip'), 1);
});

test('Booster removal grace is frozen across repeated negatives and restart', async () => {
  const f = await fixture();
  await syncBooster(f);
  const stopped = await syncBooster(f, false, { removalGraceMinutes: 2 });
  const deadline = +stopped.removalAt;
  f.clock.value += 30000;
  const repeat = await syncBooster(f, false, { removalGraceMinutes: 60 });
  assert.equal(+repeat.removalAt, deadline);
  f.clock.value = deadline - 1;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  f.clock.value = deadline;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
  assert.equal(f.count('removeVip'), 1);
});

test('Temporary VIP expiry preserves Booster VIP and keeps the original expiry history', async () => {
  const f = await fixture({ duration: oneMinute() });
  await f.manager.handleRedemption(f.event());
  const expiry = +(await f.store.get('grant', '11')).expiresAt;
  await syncBooster(f);
  assert.equal((await f.manager.getState()).vips[0].activeSources.length, 2);
  f.clock.value = expiry + 1;
  await f.manager.runMaintenance({ scan: false });
  const grant = await f.store.get('grant', '11');
  assert.equal(+grant.expiresAt, expiry);
  assert.equal(grant.baseEntitlementEnded, true);
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
  assert.equal((await f.manager.getState()).vips[0].vipType, 'booster');
  const queued = f.event('queued');
  await f.manager.acceptRedemption(queued);
  await syncBooster(f, false);
  assert.equal(f.vips.has('11'), false);
  assert.equal((await f.manager.handleRedemption(queued)).failureReason, 'alreadyBooster');
  assert.equal(f.count('addVip'), 1);
});

test('stopping Booster VIP does not shorten a still-valid Temporary VIP', async () => {
  const f = await fixture({ duration: oneMinute() });
  await f.manager.handleRedemption(f.event());
  const expiry = +(await f.store.get('grant', '11')).expiresAt;
  await syncBooster(f);
  await syncBooster(f, false);
  assert.equal(f.vips.has('11'), true);
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, expiry);
  assert.equal((await f.manager.getState()).vips[0].activeSources[0].type, 'temporary');
  f.clock.value = expiry + 1;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
});

test('session end preserves an active Booster without reopening the successful-grant quota', async () => {
  const f = await streamFixture();
  await f.manager.updateSettings({ reconnectGraceMinutes: 0 });
  await collectedRedemption(f, f.event());
  const sessionId = (await f.store.get('grant', '11')).sessionId;
  await syncBooster(f);
  f.clock.value += 60000;
  f.offline();
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  assert.equal((await f.manager.getState()).vips[0].vipType, 'booster');
  assert.equal((await f.store.get('session_quota', `${sessionId}:reward1`)).entries[0].status, 'successful');
  await syncBooster(f, false);
  assert.equal(f.vips.has('11'), false);
  assert.equal((await f.store.get('session_quota', `${sessionId}:reward1`)).entries[0].status, 'successful');
});

test('Permanent and preexisting untracked VIPs survive Booster loss without takeover', async () => {
  for (const kind of ['permanent', 'external']) {
    const f = await fixture();
    if (kind === 'permanent') await f.manager.grant({ username: 'viewer11', vipType: 'permanent' });
    else f.vips.set('11', f.user('11'));
    const started = await syncBooster(f);
    assert.equal(started.state, kind === 'permanent' ? 'covered' : 'protected');
    await syncBooster(f, false);
    f.clock.value += 365 * 86400000;
    await f.restart().runMaintenance({ scan: false });
    assert.equal(f.vips.has('11'), true);
    assert.equal(f.count('removeVip'), 0);
    if (kind === 'external') assert.equal(await f.store.get('grant', '11'), null);
  }
});

test('retiring one linked source preserves another and cannot be revived by delayed positives', async () => {
  const f = await fixture();
  await syncBooster(f);
  const second = { sourceId: '100000000000000001:link-b:2', discordUserId: '200000000000000002' };
  await syncBooster(f, true, second);
  const old = await syncBooster(f, false, { reason: 'account_unlinked' });
  assert.equal(old.retired, true);
  assert.equal(f.vips.has('11'), true);
  await syncBooster(f, true);
  assert.equal((await f.store.get('booster_source', old.sourceId)).eligible, false);
  await syncBooster(f, false, { ...second, reason: 'configuration_changed' });
  assert.equal(f.vips.has('11'), false);
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.count('removeVip'), 1);
});

test('stale observations cannot end a newer Booster entitlement or change its account identity', async () => {
  const f = await fixture();
  await syncBooster(f);
  const oldTime = f.clock.value;
  f.clock.value += 1000;
  await syncBooster(f);
  await syncBooster(f, false, { observedAt: new Date(oldTime) });
  assert.equal(f.vips.has('11'), true);
  assert.equal((await f.manager.getBoosterEntitlements())[0].eligible, true);
  await assert.rejects(syncBooster(f, true, { twitchUserId: '12' }), /identity/);
  assert.equal(f.count('addVip'), 1);
});

test('manual removal pauses Booster regrant until an explicit resume', async () => {
  const f = await fixture();
  await syncBooster(f);
  f.faults.canRemoveBoosterVip = () => false;
  await f.manager.revoke('11');
  assert.equal(f.vips.has('11'), false);
  await syncBooster(f);
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.manager.getBoosterEntitlements())[0].paused, true);
  assert.equal(f.count('addVip'), 1);
  await f.manager.setBoosterPaused('11', false);
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('addVip'), 2);
});

test('fresh grant and removal authorization failures preserve ownership and defer mutation', async () => {
  const f = await fixture();
  f.faults.canGrantBoosterVip = () => false;
  assert.equal((await syncBooster(f)).state, 'pending');
  assert.equal(f.count('addVip'), 0);
  f.clock.value += 60000;
  delete f.faults.canGrantBoosterVip;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  f.faults.canRemoveBoosterVip = () => { throw new Error('Discord unreachable'); };
  assert.equal((await syncBooster(f, false)).state, 'unknown');
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
  delete f.faults.canRemoveBoosterVip;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
});

test('a failed automatic removal cannot remove a resumed Booster on retry', async () => {
  const f = await fixture();
  await syncBooster(f);
  f.faults.removeVip = () => { throw apiError('Rate limited', 429, { retryAfterMs: 60000 }); };
  await syncBooster(f, false);
  assert.equal((await f.store.get('grant', '11')).status, 'revoke_pending');
  assert.equal((await f.store.get('grant', '11')).removalOutcomeUncertain, false);
  await syncBooster(f);
  delete f.faults.removeVip;
  f.clock.value += 60000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  assert.equal((await f.store.get('grant', '11')).status, 'active');
  assert.equal(f.count('removeVip'), 1);
});

test('uncertain removal plus resumed boosting holds without another Delete and can recover absence', async () => {
  const f = await fixture();
  await syncBooster(f);
  f.faults.removeVip = () => { throw apiError('Removal acknowledgement lost', 502, { deliveryState: 'UNKNOWN' }); };
  await syncBooster(f, false);
  await syncBooster(f);
  delete f.faults.removeVip;
  f.clock.value += 30000;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.count('removeVip'), 1);
  assert.equal((await f.store.get('grant', '11')).status, 'revoke_pending');
  assert.equal((await f.manager.getBoosterEntitlements())[0].state, 'removal_pending');
  f.vips.delete('11');
  f.clock.value += 30000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('addVip'), 2);
  assert.equal(f.count('removeVip'), 1);
});

test('a callback hold created before local sources exist eventually finishes cleanup', async () => {
  const f = await fixture({ duration: oneMinute() });
  await f.manager.handleRedemption(f.event());
  f.faults.canRemoveBoosterVip = () => false;
  f.clock.value += 61000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  assert.equal((await f.store.get('grant', '11')).retainedByBoosters, true);
  assert.equal((await f.manager.getBoosterEntitlements()).length, 0);
  delete f.faults.canRemoveBoosterVip;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), false);
  assert.equal(f.count('removeVip'), 1);
});

test('Booster VIP slot failure waits and retries without taking another badge', async () => {
  const f = await fixture();
  f.vips.set('12', f.user('12'));
  f.faults.addVip = () => { throw apiError('No available VIP slots', 409); };
  assert.equal((await syncBooster(f)).state, 'waiting_slot');
  assert.equal(f.count('removeVip'), 0);
  await syncBooster(f);
  assert.equal(f.count('addVip'), 1);
  delete f.faults.addVip;
  f.clock.value += 120000;
  await f.restart().runMaintenance({ scan: false });
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.vips.has('12'), true);
  assert.equal(f.count('addVip'), 2);
  assert.equal(f.count('removeVip'), 0);
});

test('unknown Booster Add never takes ownership or removes the badge on loss of eligibility', async () => {
  const f = await fixture();
  f.faults.addVip = (userId) => { f.vips.set(userId, f.user(userId)); throw apiError('Lost result', 502, { deliveryState: 'UNKNOWN' }); };
  const source = await syncBooster(f);
  assert.equal(source.state, 'unknown');
  assert.equal(await f.store.get('grant', '11'), null);
  const receipt = await f.store.get('redemption', source.operationId);
  assert.equal(receipt.source, 'booster');
  assert.doesNotMatch(receipt.lastError, /refund/i);
  await syncBooster(f, false, { reason: 'account_unlinked' });
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
  const checked = await f.manager.verifyRedemption(source.operationId);
  assert.equal(checked.operation.canConfirm, false);
  await f.manager.rejectRedemption(source.operationId);
  assert.equal(f.count('updateRedemption'), 0);
  assert.equal(f.vips.has('11'), true);
  assert.equal((await f.manager.getBoosterEntitlements())[0].paused, true);
});

test('an authorized Booster confirmation establishes ownership without point settlement', async () => {
  const f = await fixture();
  f.faults.addVip = (userId) => { f.vips.set(userId, f.user(userId)); throw apiError('Lost result', 502, { deliveryState: 'UNKNOWN' }); };
  const source = await syncBooster(f);
  delete f.faults.addVip;
  const checked = await f.manager.verifyRedemption(source.operationId);
  assert.equal(checked.operation.canConfirm, true);
  const confirmation = { confirmed: true, verificationId: checked.operation.recovery.verificationId };
  const result = await f.manager.confirmRedemption(source.operationId, confirmation);
  assert.equal(result.operation.status, 'done');
  assert.equal((await f.store.get('grant', '11')).vipType, 'booster');
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.manager.getBoosterTransitions()).filter((row) => row.type === 'granted').length, 1);
  await syncBooster(f, false);
  assert.equal(f.vips.has('11'), false);
  assert.equal(f.count('updateRedemption'), 0);
  assert.equal(f.count('addVip'), 1);
});

test('unlink between Booster verification and confirmation prevents adoption', async () => {
  const f = await fixture();
  f.faults.addVip = (userId) => { f.vips.set(userId, f.user(userId)); throw apiError('Lost result', 502, { deliveryState: 'UNKNOWN' }); };
  const source = await syncBooster(f);
  const checked = await f.manager.verifyRedemption(source.operationId);
  f.faults.canGrantBoosterVip = () => false;
  await assert.rejects(f.manager.confirmRedemption(source.operationId, { confirmed: true, verificationId: checked.operation.recovery.verificationId }), /account link/);
  assert.equal(await f.store.get('grant', '11'), null);
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
});

test('Booster intent persisted before receipt creation survives a restart', async () => {
  const f = await fixture();
  const insert = f.store.insert;
  let once = true;
  f.store.insert = async (kind, id, value) => {
    if (once && kind === 'redemption' && value.source === 'booster') { once = false; throw new Error('Receipt unavailable'); }
    return insert.call(f.store, kind, id, value);
  };
  await assert.rejects(syncBooster(f), /Receipt/);
  const pendingId = (await f.store.get('booster_control', '11')).pendingOperationId;
  assert.ok(pendingId);
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', pendingId)).status, 'done');
  assert.equal(f.count('addVip'), 1);
  assert.equal(f.vips.has('11'), true);
});

test('a lost Booster confirmed checkpoint stays unowned and never replays Add', async () => {
  const f = await fixture();
  let once = true;
  f.store.fault = (stage, kind, _id, patch) => {
    if (once && stage === 'before' && kind === 'redemption' && patch.phase === 'confirmed') { once = false; throw new Error('Confirmation write lost'); }
  };
  await assert.rejects(syncBooster(f), /Confirmation/);
  f.store.fault = null;
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.manager.getBoosterEntitlements())[0].state, 'unknown');
  assert.equal(await f.store.get('grant', '11'), null);
  assert.equal(f.count('addVip'), 1);
  await syncBooster(f, false);
  assert.equal(f.count('removeVip'), 0);
});

test('a confirmed Booster grant resumes after a failed grant write and emits one transition', async () => {
  const f = await fixture();
  let once = true;
  f.store.fault = (stage, kind, _id, patch) => {
    if (once && stage === 'before' && kind === 'grant' && patch.vipType === 'booster') { once = false; throw new Error('Grant write lost'); }
  };
  await assert.rejects(syncBooster(f), /Grant write/);
  f.store.fault = null;
  await f.restart().runMaintenance({ scan: false });
  assert.equal(f.count('addVip'), 1);
  assert.equal((await f.store.get('grant', '11')).managed, true);
  assert.equal((await f.manager.getBoosterTransitions()).filter((row) => row.type === 'granted').length, 1);
});

test('redemption rollback removes only its own benefit while an active Booster keeps the badge', async () => {
  const f = await fixture();
  f.faults.updateRedemption = () => { throw apiError('Queue unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  await f.manager.handleRedemption(f.event());
  await syncBooster(f);
  delete f.faults.updateRedemption;
  f.requests.get('redeem1').status = 'CANCELED';
  f.clock.value += 30000;
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem1')).status, 'refunded');
  assert.equal(f.vips.has('11'), true);
  assert.equal((await f.manager.getState()).vips[0].vipType, 'booster');
  await syncBooster(f, false);
  assert.equal(f.vips.has('11'), false);
});

test('making Booster VIP permanent survives all subsequent Booster removals', async () => {
  const f = await fixture();
  await syncBooster(f);
  await f.manager.makePermanent('11');
  await syncBooster(f, false, { reason: 'feature_disabled' });
  assert.equal(f.vips.has('11'), true);
  const grant = await f.store.get('grant', '11');
  assert.equal(grant.vipType, 'permanent');
  assert.equal(grant.retainedByBoosters, false);
  assert.equal((await f.manager.getState()).vips[0].activeSources[0].type, 'permanent');
});

test('an unexpected outside removal pauses Booster restoration without overwriting a permanent benefit', async () => {
  const f = await fixture();
  await f.manager.grant({ username: 'viewer11', vipType: 'permanent' });
  const before = await f.store.get('grant', '11');
  await syncBooster(f);
  f.vips.delete('11');
  const current = await syncBooster(f);
  assert.equal(current.paused, true);
  assert.equal(current.state, 'paused');
  assert.equal((await f.store.get('grant', '11')).vipType, 'permanent');
  assert.equal((await f.store.get('grant', '11')).lastOperationId, before.lastOperationId);
  assert.equal(f.count('addVip'), 1);
});

test('fresh source revisions retire older mappings even at the same observation timestamp', async () => {
  const f = await fixture();
  await syncBooster(f);
  const observedAt = new Date(f.clock.value);
  const retired = await syncBooster(f, false, { observedAt, reason: 'guild_changed' });
  assert.equal(retired.retired, true);
  assert.equal(f.vips.has('11'), false);
  await syncBooster(f, true, { sourceId: '100000000000000002:link-a:2', guildId: '100000000000000002' });
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('addVip'), 2);
});

async function readVipInfoWithoutChanges(f, userId = '11') {
  const before = clone([...f.store.docs.entries()]);
  const calls = f.calls.length;
  const result = await f.manager.getViewerVipInfo(userId);
  assert.deepEqual([...f.store.docs.entries()], before, 'VIP information must not mutate any persisted state');
  assert.deepEqual(f.calls.slice(calls), [['getVip', userId]], 'VIP information only reads this viewer from Twitch');
  return result;
}

test('VIP info uses current Twitch absence even when a saved active grant remains', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  f.vips.delete('11');
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'none');
  assert.equal(info.isVip, false);
  assert.equal(info.remainingSeconds, null);
  assert.deepEqual(info.sources, []);
  assert.equal(info.detail, '');
  assert.equal((await f.store.get('grant', '11')).status, 'active');
});

test('VIP info returns saved Temporary VIP time and only reads records for the invoking viewer', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  await f.manager.handleRedemption(f.event('someone-else', '12'));
  f.clock.value += 6500;
  const list = f.store.list.bind(f.store);
  f.store.list = async (kind, fields, options) => {
    assert.ok(kind === 'redemption' && fields.userId === '11' || kind === 'booster_source' && fields.twitchUserId === '11');
    return list(kind, fields, options);
  };
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'temporary');
  assert.equal(info.isVip, true);
  assert.equal(info.status, 'active');
  assert.equal(info.tracked, true);
  assert.equal(info.remainingSeconds, 604794);
  assert.equal(+info.expiresAt, +(await f.store.get('grant', '11')).expiresAt);
  assert.equal(info.username, 'viewer11');
  assert.equal(info.detail, '');
  assert.equal(info.sources[0].type, 'temporary');
});

test('VIP info requires the immutable Twitch viewer ID and never resolves a username', async () => {
  const f = await fixture();
  for (const id of ['viewer11', '@11', '', 11, null, '11\n']) {
    const info = await f.manager.getViewerVipInfo(id);
    assert.equal(info.type, 'unknown');
    assert.equal(info.isVip, null);
  }
  assert.deepEqual(f.calls, []);
});

test('VIP info keeps authorization, rate-limit, and malformed Twitch reads unknown', async () => {
  for (const status of [401, 403, 429, 503]) {
    const f = await fixture();
    f.faults.getVip = () => { throw apiError('secret credential or private provider error', status); };
    const info = await readVipInfoWithoutChanges(f);
    assert.equal(info.type, 'unknown');
    assert.equal(info.isVip, null);
    assert.doesNotMatch(JSON.stringify(info), /secret|credential|private/);
  }
  for (const remote of [undefined, false, {}, { user_id: '12' }]) {
    const f = await fixture();
    f.api.getVip = async () => remote;
    const info = await f.manager.getViewerVipInfo('11');
    assert.equal(info.type, 'unknown');
    assert.equal(info.isVip, null);
  }
});

test('VIP info rejects broadcaster changes and mismatched saved ownership', async () => {
  let owner = '99';
  const f = await fixture({ getBroadcasterId: async () => owner });
  f.vips.set('11', f.user('11'));
  f.faults.getVip = () => { owner = '100'; };
  assert.equal((await readVipInfoWithoutChanges(f)).isVip, null);
  delete f.faults.getVip;
  owner = '99';
  await f.store.set('grant', '11', { userId: '11', broadcasterId: '100', managed: true, vipType: 'permanent', status: 'permanent' });
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'unknown');
  assert.equal(info.isVip, true);
  assert.doesNotMatch(info.detail, /Permanent/);
});

test('VIP info preserves confirmed badge presence when saved records are unreadable', async () => {
  const f = await fixture();
  f.vips.set('11', f.user('11'));
  f.store.get = async () => { throw new Error('mongodb://private-credentials'); };
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'unknown');
  assert.equal(info.isVip, true);
  assert.doesNotMatch(JSON.stringify(info), /mongodb|credentials/);
});

test('VIP info marks existing outside VIP as untracked permanent without inventing its terms', async () => {
  for (const staleGrant of [false, true]) {
    const f = await fixture();
    if (staleGrant) {
      await f.manager.handleRedemption(f.event());
      await f.manager.revoke('11');
    }
    f.vips.set('11', f.user('11'));
    const info = await readVipInfoWithoutChanges(f);
    assert.equal(info.type, 'permanent');
    assert.equal(info.tracked, false);
    assert.equal(info.status, 'untracked');
    assert.equal(info.expiresAt, null);
    assert.match(info.detail, /No QwertBot expiry is tracked/);
    assert.match(info.detail, /terms are not known/);
  }
});

test('VIP info never interprets an uncertain or refunded Add as proven Permanent VIP', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  let info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'unknown');
  assert.equal(info.status, 'review');
  assert.equal(info.isVip, true);
  await f.manager.rejectRedemption('redeem1');
  info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'unknown');
  assert.equal(info.status, 'review');
  assert.equal(await f.store.get('grant', '11'), null);
});

test('VIP info does not fabricate expiry from a confirmed but unapplied receipt', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  await f.store.set('redemption', 'redeem1', { status: 'granting', phase: 'confirmed', confirmedAt: new Date(f.clock.value), plannedExpiresAt: new Date(f.clock.value + 60000) });
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'unknown');
  assert.equal(info.status, 'review');
  assert.equal(info.expiresAt, null);
});

test('VIP info permits a later independently tracked grant to supersede an old ambiguous receipt', async () => {
  const f = await fixture();
  await unknownAssignment(f);
  await f.manager.rejectRedemption('redeem1');
  await f.manager.revoke('11');
  f.clock.value += 1000;
  await f.manager.grant({ username: 'viewer11', vipType: 'permanent' });
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'permanent');
  assert.equal(info.status, 'active');
  assert.equal(info.tracked, true);
});

test('VIP info distinguishes expiry and requested removal while the badge remains present', async () => {
  const f = await fixture({ duration: oneMinute() });
  await f.manager.handleRedemption(f.event());
  f.clock.value += 60001;
  let info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'temporary');
  assert.equal(info.isVip, true);
  assert.equal(info.status, 'expiry_pending');
  assert.equal(info.remainingSeconds, null);
  assert.deepEqual(info.sources, []);
  f.faults.removeVip = () => { throw apiError('Rate limited', 429); };
  await f.manager.revoke('11');
  info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'temporary');
  assert.equal(info.status, 'removal_pending');
  assert.equal(info.remainingSeconds, null);
  assert.equal(info.isVip, true);
});

test('VIP info preserves Permanent VIP precedence and shows overlapping Booster benefits', async () => {
  const f = await fixture();
  await f.manager.grant({ username: 'viewer11', vipType: 'permanent' });
  await syncBooster(f);
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'permanent');
  assert.equal(info.status, 'active');
  assert.deepEqual(info.sources.map((source) => source.type), ['permanent', 'booster']);
  assert.equal(info.remainingSeconds, null);
  assert.equal(info.expiresAt, null);
  assert.equal(info.boosterStatus, 'active');
  assert.equal(info.detail, '');
});

test('VIP info selects Temporary VIP then Booster coverage after its original clock expires', async () => {
  const f = await fixture({ duration: oneMinute() });
  await f.manager.handleRedemption(f.event());
  await syncBooster(f);
  let info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'temporary');
  assert.deepEqual(info.sources.map((source) => source.type), ['temporary', 'booster']);
  f.clock.value += 60001;
  info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'booster');
  assert.equal(info.status, 'active');
  assert.deepEqual(info.sources.map((source) => source.type), ['booster']);
  assert.equal(info.remainingSeconds, null);
  assert.equal((await f.store.get('grant', '11')).retainedByBoosters, false);
});

test('VIP info gives Stream Session VIP no invented expiry or fixed duration', async () => {
  const f = await streamFixture();
  await collectedRedemption(f, f.event());
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'stream_session');
  assert.equal(info.status, 'active');
  assert.equal(info.sessionStatus, 'live');
  assert.equal(info.expiresAt, null);
  assert.equal(info.remainingSeconds, null);
  assert.equal(info.detail, '');
});

test('VIP info treats reconnect grace as conditional and never closes the session by reading it', async () => {
  const f = await streamFixture();
  await collectedRedemption(f, f.event());
  f.clock.value += 1000;
  f.offline();
  await f.manager.acceptStreamEvent({ type: 'stream.offline', event: { broadcaster_user_id: '99' },
    timestamp: new Date(f.clock.value).toISOString(), messageId: 'vip-info-offline' });
  await f.manager.runMaintenance({ scan: false });
  const session = await f.store.get('session', 'current');
  let info = await readVipInfoWithoutChanges(f);
  assert.equal(info.status, 'session_grace');
  assert.equal(info.sessionStatus, 'grace');
  assert.equal(+info.sessionGraceEndsAt, +session.graceEndsAt);
  assert.equal(info.remainingSeconds, null);
  assert.equal(info.expiresAt, null);
  assert.match(info.detail, /not a guaranteed removal time/);
  f.clock.value = +session.graceEndsAt + 1;
  info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'stream_session');
  assert.equal(info.status, 'session_unknown');
  assert.equal((await f.store.get('session', 'current')).status, 'grace');
});

test('VIP info recognizes an archived ended session while its badge awaits removal', async () => {
  const f = await streamFixture();
  await collectedRedemption(f, f.event());
  const session = await f.store.get('session', 'current');
  await f.store.set('session_archive', session.sessionId, { ...session, status: 'ended', endedAt: new Date(f.clock.value) });
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'stream_session');
  assert.equal(info.status, 'expiry_pending');
  assert.equal(info.sessionStatus, 'ended');
  assert.equal(info.isVip, true);
  assert.deepEqual(info.sources, []);
});

test('VIP info keeps failed or stale stream checks explicitly unknown', async () => {
  for (const scenario of ['missing', 'failed', 'stale']) {
    const f = await streamFixture();
    await collectedRedemption(f, f.event());
    if (scenario === 'missing') f.store.docs.delete('session:current');
    else if (scenario === 'failed') await f.store.set('session_monitor', 'current', { verified: false, lastError: 'private API error' });
    else f.clock.value += 120001;
    const info = await readVipInfoWithoutChanges(f);
    assert.equal(info.type, 'stream_session');
    assert.equal(info.status, 'session_unknown');
    assert.equal(info.remainingSeconds, null);
    assert.equal(info.expiresAt, null);
    assert.doesNotMatch(JSON.stringify(info), /private API error/);
  }
});

test('VIP info exposes safe Booster coverage and stops claiming fresh verification when observations age', async () => {
  const f = await fixture();
  await syncBooster(f);
  let info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'booster');
  assert.equal(info.boosterStatus, 'active');
  assert.equal(info.remainingSeconds, null);
  assert.doesNotMatch(JSON.stringify(info), /guildId|discordUserId|sourceId|100000000000000001|200000000000000001/);
  f.clock.value += 600001;
  info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'booster');
  assert.equal(info.status, 'booster_unknown');
  assert.equal(info.boosterStatus, 'unknown');
  assert.equal(info.isVip, true);
});

test('VIP info honors per-member and whole-server Discord uncertainty despite saved eligibility', async () => {
  for (const scenario of ['member', 'server']) {
    const f = await fixture();
    const source = await syncBooster(f);
    await f.store.set('booster_settings', 'current', { enabled: true, guildId: source.guildId, generation: 1 });
    if (scenario === 'member') await f.store.set('booster_observation', source.sourceId, {
      guildId: source.guildId, twitchUserId: '11', generation: 1, boosting: null, lastCheckedAt: new Date(f.clock.value), error: 'private Discord API detail'
    });
    else await f.store.set('booster_status', 'current', { guildId: source.guildId, generation: 1, guildFound: false, lastError: 'private Discord API detail', lastSyncAt: new Date(f.clock.value) });
    const info = await readVipInfoWithoutChanges(f);
    assert.equal(info.type, 'booster');
    assert.equal(info.status, 'booster_unknown');
    assert.equal(info.boosterStatus, 'unknown');
    assert.doesNotMatch(JSON.stringify(info), /private Discord API detail/);
  }
});

test('VIP info distinguishes Booster removal grace and elapsed grace without removing a badge', async () => {
  const f = await fixture();
  await syncBooster(f);
  const ended = await syncBooster(f, false, { removalGraceMinutes: 2 });
  let info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'booster');
  assert.equal(info.status, 'booster_grace');
  assert.equal(info.boosterStatus, 'grace');
  assert.equal(info.remainingSeconds, 120);
  assert.equal(+info.boosterRemovalAt, +ended.removalAt);
  assert.equal(info.expiresAt, null);
  f.clock.value += 120001;
  info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'booster');
  assert.equal(info.status, 'expiry_pending');
  assert.equal(info.remainingSeconds, null);
  assert.equal(info.isVip, true);
});

test('VIP info cannot use a fresh current monitor to revive a stale archived stream session', async () => {
  const f = await streamFixture();
  await collectedRedemption(f, f.event());
  const session = await f.store.get('session', 'current');
  await f.store.set('session_archive', session.sessionId, session);
  f.clock.value += 180000;
  await f.store.set('session', 'current', { ...session, sessionId: 'new-session', lastCheckedAt: new Date(f.clock.value) });
  await f.store.set('session_monitor', 'current', { verified: true, lastSuccessAt: new Date(f.clock.value) });
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'stream_session');
  assert.equal(info.status, 'session_unknown');
  assert.equal(info.remainingSeconds, null);
});

test('VIP info keeps a retained Booster badge with missing source records unknown', async () => {
  const f = await fixture();
  await syncBooster(f);
  for (const [key] of f.store.docs) if (key.startsWith('booster_source:')) f.store.docs.delete(key);
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'booster');
  assert.equal(info.status, 'booster_unknown');
  assert.equal(info.boosterStatus, 'unknown');
  assert.equal(info.remainingSeconds, null);
  assert.doesNotMatch(info.detail, /has ended/);
});

test('VIP info preserves Booster uncertainty if Discord fails after the grace deadline', async () => {
  const f = await fixture();
  const source = await syncBooster(f);
  await syncBooster(f, false, { removalGraceMinutes: 2 });
  f.clock.value += 120001;
  await f.store.set('booster_observation', source.sourceId, {
    guildId: source.guildId, twitchUserId: '11', generation: 1, boosting: null,
    lastCheckedAt: new Date(f.clock.value), error: 'Provider temporarily unavailable'
  });
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'booster');
  assert.equal(info.status, 'booster_unknown');
  assert.equal(info.boosterRemovalAt, null);
  assert.equal(info.remainingSeconds, null);
});

test('VIP info treats malformed saved expiry as uncertainty without changing the grant', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  await f.store.set('grant', '11', { expiresAt: 'invalid date' });
  const info = await readVipInfoWithoutChanges(f);
  assert.equal(info.type, 'unknown');
  assert.equal(info.isVip, true);
  assert.equal(info.expiresAt, null);
});

test('shared disconnect setting captured at ingress preserves First even if the moderator changes settings before reconciliation', async () => {
  const f = await streamFixture();
  await collectedRedemption(f, f.event());
  const original = (await f.store.get('grant', '11')).sessionId;
  f.clock.value += 1000;
  const off = f.clock.value;
  f.offline();
  await f.manager.acceptStreamEvent({ type: 'stream.offline', event: { broadcaster_user_id: '99' },
    timestamp: off, messageId: 'shared-grace-offline', graceMinutes: 5 });
  await f.manager.updateSettings({ reconnectGraceMinutes: 1 });
  await f.manager.runMaintenance({ scan: false });
  assert.equal(+(await f.store.get('session', 'current')).graceEndsAt, off + 300000);
  f.clock.value = off + 120000;
  f.live('101', f.clock.value);
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('session', 'current')).sessionId, original);
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
  assert.equal((await f.manager.getState()).rewards[0].sessionSuccessful, 1);
});


test('a late offline observation after the restarted stream began keeps the First winner and full quota', async () => {
  const f = await streamFixture();
  await collectedRedemption(f, f.event());
  const original = (await f.store.get('grant', '11')).sessionId;
  const resume = f.clock.value + 30000;
  f.clock.value = resume + 1500;
  f.offline();
  await f.manager.acceptStreamEvent({ type: 'stream.offline', event: { broadcaster_user_id: '99' },
    timestamp: f.clock.value, messageId: 'late-offline', graceMinutes: 5 });
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await f.store.get('session', 'current')).status, 'grace');
  f.clock.value += 30000;
  f.live('101', resume);
  f.restart();
  await f.manager.acceptStreamEvent({ type: 'stream.online', event: { broadcaster_user_id: '99', id: '101', started_at: new Date(resume).toISOString() },
    timestamp: f.clock.value, messageId: 'late-online' });
  await f.manager.runMaintenance({ scan: false });
  const current = await f.store.get('session', 'current');
  assert.equal(current.status, 'live');
  assert.equal(current.streamId, '101');
  assert.equal(current.sessionId, original);
  assert.equal(f.vips.has('11'), true);
  assert.equal(f.count('removeVip'), 0);
  assert.equal((await f.manager.getState()).rewards[0].sessionSuccessful, 1);
  assert.equal((await collectedRedemption(f, f.event('late-loser','12'))).failureReason, 'sessionLimit');
  assert.equal(f.requests.get('late-loser').status,'CANCELED');
  assert.equal(f.count('addVip'),1);
});

test('lifetime cap defaults off, includes prior grants, survives restart, and opens only the added places', async () => {
  const f = await fixture({ duration: { vipType: 'permanent', durationAmount: null, durationUnit: null, durationSeconds: null } });
  const reward = async () => (await f.manager.getState()).rewards[0];
  const edit = changes => f.manager.updateReward('reward1', changes);
  const redeem = i => f.manager.handleRedemption(f.event('sale'+i, String(100+i)));
  assert.equal((await reward()).maxRedemptionsEnabled, false);
  for (let i = 0; i < 9; i++) await redeem(i);
  await edit({ maxRedemptionsEnabled: true, maxRedemptions: 10 });
  assert.equal((await reward()).lifetimeSuccessful, 9);
  await Promise.all([redeem(9), redeem(10)]);
  assert.equal(f.count('addVip'), 10);
  assert.equal(f.requests.get('sale10').status, 'CANCELED');
  assert.equal(f.rewards.get('reward1').is_paused, true);
  f.restart();
  await f.manager.runMaintenance({ scan: false });
  assert.equal((await reward()).autoPausedReason, 'lifetime_limit');
  await edit({ maxRedemptions: 12 });
  assert.equal(f.rewards.get('reward1').is_paused, false);
  assert.equal((await reward()).lifetimeSuccessful, 10);
  await redeem(11); await redeem(12);
  assert.equal((await reward()).lifetimeSuccessful, 12);
  assert.equal(f.rewards.get('reward1').is_paused, true);
  await edit({ paused: true });
  await edit({ maxRedemptions: 14 });
  assert.equal(f.rewards.get('reward1').is_paused, true);
  await edit({ paused: false, maxRedemptions: 12 });
  await edit({ maxRedemptionsEnabled: false });
  assert.equal(f.rewards.get('reward1').is_paused, false);
  await edit({ maxRedemptionsEnabled: true });
  assert.equal((await reward()).lifetimeSuccessful, 12);
  assert.equal(f.rewards.get('reward1').is_paused, true);
});

test('failed Add refunds without consuming lifetime capacity and Twitch pause retries safely', async () => {
  const f = await fixture();
  await f.manager.updateReward('reward1', { maxRedemptionsEnabled: true, maxRedemptions: 1 });
  f.faults.addVip = () => { throw apiError('Denied', 422); };
  await f.manager.handleRedemption(f.event());
  assert.equal(f.requests.get('redeem1').status, 'CANCELED');
  delete f.faults.addVip;
  f.faults.updateReward = () => { throw apiError('Unavailable', 503); };
  await f.manager.handleRedemption(f.event('second','22'));
  await f.manager.handleRedemption(f.event('third','33'));
  assert.equal(f.requests.get('third').status, 'CANCELED');
  assert.equal(f.vips.size, 1);
  delete f.faults.updateReward;
  await f.manager.runMaintenance({ scan: false });
  assert.equal(f.rewards.get('reward1').is_paused, true);
});
