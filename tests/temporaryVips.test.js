'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTemporaryVipManager, normalizeDuration, normalizeReward, rewardBody } = require('../services/temporaryVips');

const clone = (value) => value == null ? value : structuredClone(value);
const apiError = (message, status, extra = {}) => Object.assign(new Error(message), { status, deliveryState: 'NOT_SENT', ...extra });
function memoryStore(clock) {
  const docs = new Map();
  const key = (kind, id) => `${kind}:${id}`;
  function matches(doc, fields) {
    return Object.entries(fields).every(([field, expected]) => {
      const actual = doc[field];
      if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
        if ('$in' in expected && !expected.$in.includes(actual)) return false;
        if ('$lte' in expected && !(actual != null && +new Date(actual) <= +new Date(expected.$lte))) return false;
        return true;
      }
      return actual === expected;
    });
  }
  return {
    docs, fault: null, async initialize() {},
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
      const [field, direction] = Object.entries(sort)[0];
      rows.sort((a, b) => ((a[field] > b[field]) - (a[field] < b[field])) * direction);
      return rows.slice(0, limit);
    }
  };
}
async function fixture(options = {}) {
  const clock = { value: Date.parse('2026-12-09T12:00:00Z') };
  const store = memoryStore(clock);
  const vips = new Map();
  const rewards = new Map();
  const requests = new Map();
  const calls = [];
  const faults = {};
  const user = (id) => ({ user_id: id, user_login: `viewer${id}`, user_name: `Viewer${id}` });
  async function before(method, ...args) {
    calls.push([method, ...clone(args)]);
    if (faults[method]) return faults[method](...args);
  }
  const api = {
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
  let lockTail = Promise.resolve();
  const withLock = (_key, fn) => {
    const next = lockTail.catch(() => {}).then(() => fn({ async assertOwned() {} }));
    lockTail = next;
    return next;
  };
  const operationContext = { async assertOperation() {}, runOperation: (fn) => fn(), detached: (fn) => fn() };
  const managerOptions = { channelName: 'test', getBroadcasterId: async () => '99', api, store,
    now: () => clock.value, withLock, operationContext, logger: { warn() {} } };
  let manager = createTemporaryVipManager(managerOptions);
  const duration = options.duration || { durationAmount: 7, durationUnit: 'days', durationSeconds: 604800 };
  await store.insert('reward', 'reward1', { rewardId: 'reward1', broadcasterId: '99', title: '7 Day VIP', cost: 50000, prompt: '', enabled: true, paused: false, ...duration });
  rewards.set('reward1', { id: 'reward1', title: '7 Day VIP', cost: 50000, prompt: '', is_enabled: true, is_paused: false, should_redemptions_skip_request_queue: false });
  function event(id = 'redeem1', userId = '11', timestamp = new Date(clock.value)) {
    const row = { id, broadcaster_user_id: '99', broadcaster_id: '99', user_id: userId,
      user_login: `viewer${userId}`, user_name: `Viewer${userId}`, status: 'UNFULFILLED', redeemed_at: timestamp.toISOString(),
      reward: { id: 'reward1', title: '7 Day VIP', cost: 50000 } };
    requests.set(id, clone(row));
    return row;
  }
  return { clock, store, vips, rewards, requests, calls, faults, api, user, event, manager,
    restart() { manager.quiesce(); manager = createTemporaryVipManager(managerOptions); this.manager = manager; return manager; },
    count(method) { return calls.filter((call) => call[0] === method).length; } };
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

test('repeat redemptions extend one persistent expiry and do not add another VIP', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  const first = +(await f.store.get('grant', '11')).expiresAt;
  f.clock.value += 3600000;
  await f.manager.handleRedemption(f.event('redeem2'));
  assert.equal(+(await f.store.get('grant', '11')).expiresAt, first + 7 * 86400000);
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

test('prepared extension cannot fulfill after someone removed the VIP on Twitch', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  let crashed = false;
  f.store.fault = (stage, kind, _id, patch) => {
    if (!crashed && stage === 'after' && kind === 'redemption' && patch.phase === 'prepared') { crashed = true; throw new Error('crash'); }
  };
  await assert.rejects(f.manager.handleRedemption(f.event('redeem2')), /crash/);
  f.store.fault = null;
  f.vips.delete('11');
  await f.restart().runMaintenance({ scan: false });
  assert.equal((await f.store.get('redemption', 'redeem2')).status, 'refunded');
  assert.equal(f.requests.get('redeem2').status, 'CANCELED');
  assert.equal(f.count('addVip'), 1);
});

test('external cancellation reverses an extension without removing the original VIP', async () => {
  const f = await fixture();
  await f.manager.handleRedemption(f.event());
  const original = +(await f.store.get('grant', '11')).expiresAt;
  f.faults.updateRedemption = () => { throw apiError('Unavailable', 503, { deliveryState: 'UNKNOWN' }); };
  assert.equal((await f.manager.handleRedemption(f.event('redeem2'))).status, 'fulfill_pending');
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
  await f.manager.handleRedemption(f.event('redeem2'));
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
