'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDiscordMemberApi, boosterRoleIds, boostingStatus, memberIdentity } = require('../services/discordMembers');

const GUILD = '111111111111111111';
const USER = '222222222222222222';
const ROLE = '333333333333333333';
function response(data, status = 200, headers = {}) {
  return { ok: status >= 200 && status < 300, status, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, json: async () => structuredClone(data) };
}
function fixture(replies = []) {
  let currentTime = 2000000; const requests = []; const limits = []; let externalWait = 0;
  const api = createDiscordMemberApi({ token: 'mock-bot-token', now: () => currentTime,
    sleep: async (ms) => { currentTime += ms; }, getExternalRetryAfter: () => externalWait,
    onRateLimit: (value) => limits.push(value), fetchImpl: async (url, options) => {
      requests.push({ url, options, at: currentTime });
      const reply = replies.shift(); if (reply instanceof Error) throw reply;
      if (!reply) throw new Error('Missing mock response'); return reply;
    } });
  return { api, requests, limits, advance: (ms) => { currentTime += ms; }, external: (ms) => { externalWait = ms; } };
}
const rawMember = (patch = {}) => ({ user: { id: USER, username: 'viewer', global_name: 'Viewer' }, roles: [], premium_since: null, ...patch });

test('the present-null premium subscriber tag identifies the Booster role regardless of its managed flag', () => {
  assert.deepEqual(boosterRoleIds([
    { id: ROLE, managed: true, tags: { premium_subscriber: null }, name: 'Server Booster' },
    { id: '444444444444444444', managed: false, name: 'Server Booster' },
    { id: '555555555555555555', managed: true, tags: { bot_id: USER } },
    { id: '666666666666666666', managed: false, tags: { premium_subscriber: null } },
    { id: '777777777777777777', tags: { premium_subscriber: null } }
  ]), [ROLE, '666666666666666666', '777777777777777777']);
  for (const value of [true, false, '', 'null', undefined, {}, []]) {
    assert.throws(() => boosterRoleIds([{ id: ROLE, managed: true, tags: { premium_subscriber: value } }]), /incomplete|invalid|unexpected|malformed/i);
  }
  assert.throws(() => boosterRoleIds([{ id: 333333333333333333, managed: true, tags: { premium_subscriber: null } }]));
});

test('boosting uses premium_since or the genuine role, with missing evidence remaining unknown', () => {
  assert.equal(boostingStatus(memberIdentity(rawMember({ premium_since: '2026-12-01T12:00:00Z' })), []), true);
  assert.equal(boostingStatus(memberIdentity(rawMember({ roles: [ROLE] })), [ROLE]), true);
  assert.equal(boostingStatus(memberIdentity(rawMember()), [ROLE]), false);
  const partial = rawMember(); delete partial.premium_since;
  assert.equal(boostingStatus(memberIdentity(partial), []), null);
  assert.equal(boostingStatus(memberIdentity(partial), [ROLE]), false);
  assert.equal(boostingStatus(null, [ROLE]), false);
  assert.equal(boostingStatus(memberIdentity(rawMember({ user: { id: USER, username: 'bot', bot: true }, roles: [ROLE] })), [ROLE]), false);
});

test('malformed member identities and boost timestamps are never interpreted as lost eligibility', () => {
  for (const member of [null, {}, rawMember({ user: { id: Number(USER) } }), rawMember({ roles: null }),
    rawMember({ roles: [123] }), rawMember({ premium_since: undefined }), rawMember({ premium_since: 'not-a-date' })]) {
    assert.throws(() => memberIdentity(member));
  }
  assert.throws(() => memberIdentity(rawMember(), '999999999999999999'));
});

test('Get Member returns null only for a confirmed unknown-member response, not permissions or guild failures', async () => {
  const confirmed = fixture([response({ code: 10007 }, 404)]);
  assert.equal(await confirmed.api.getMember(GUILD, USER), null);
  for (const reply of [response({ code: 50001 }, 403), response({ code: 0 }, 401),
    response({ code: 10004 }, 404), response({ code: '10007' }, 404), response({ code: 0 }, 500),
    new Error('connection reset with token=secret')]) {
    const f = fixture([reply]);
    await assert.rejects(f.api.getMember(GUILD, USER), (error) => error.status === 503 && !error.message.includes('secret'));
  }
});

test('successful member lookup validates the requested immutable ID and uses bounded safe requests', async () => {
  const f = fixture([response(rawMember()), response(rawMember({ user: { id: '999999999999999999', username: 'wrong' } }))]);
  const member = await f.api.getMember(GUILD, USER);
  assert.equal(member.id, USER); assert.equal(member.premiumSince, null);
  assert.equal(f.requests[0].url, `https://discord.com/api/v10/guilds/${GUILD}/members/${USER}`);
  assert.equal(f.requests[0].options.method, 'GET'); assert.equal(f.requests[0].options.redirect, 'error');
  assert.equal(f.requests[0].options.timeoutMs, 10000);
  await assert.rejects(f.api.getMember(GUILD, USER));
});

test('Discord rate limits honor the longest reported wait and suppress queued requests until due', async () => {
  const f = fixture([response({ retry_after: 2, global: true }, 429,
    { 'retry-after': '3', 'x-ratelimit-reset-after': '4' }), response(rawMember())]);
  await assert.rejects(f.api.getMember(GUILD, USER), (error) => error.code === 'DISCORD_RATE_LIMITED' && error.retryAfterMs >= 4250);
  await assert.rejects(f.api.getMember(GUILD, USER), { code: 'DISCORD_RATE_LIMITED' });
  assert.equal(f.requests.length, 1); assert.deepEqual(f.limits, [{ retryAfterMs: 4250, global: true }]);
  f.advance(4250); assert.equal((await f.api.getMember(GUILD, USER)).id, USER);
  assert.equal(f.requests.length, 2);
});

test('a shared Discord cooldown and exhausted success bucket prevent extra member requests', async () => {
  const f = fixture([response(rawMember(), 200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '5' }), response(rawMember())]);
  f.external(10000); await assert.rejects(f.api.getMember(GUILD, USER), { code: 'DISCORD_RATE_LIMITED' });
  assert.equal(f.requests.length, 0);
  f.external(0); await f.api.getMember(GUILD, USER);
  await assert.rejects(f.api.getMember(GUILD, USER), { code: 'DISCORD_RATE_LIMITED' });
  assert.equal(f.requests.length, 1);
  f.advance(5250); await f.api.getMember(GUILD, USER);
  assert.equal(f.requests.length, 2);
});

test('guild and role catalog identity checks reject mismatched servers and malformed catalogs', async () => {
  const f = fixture([response({ id: GUILD, name: 'Community' }),
    response([{ id: ROLE, managed: true, tags: { premium_subscriber: null } }]),
    response({ id: '999999999999999999', name: 'Wrong server' }), response({ unexpected: true })]);
  assert.deepEqual(await f.api.getGuild(GUILD), { id: GUILD, name: 'Community' });
  assert.deepEqual(await f.api.getRoles(GUILD), [ROLE]);
  await assert.rejects(f.api.getGuild(GUILD)); await assert.rejects(f.api.getRoles(GUILD));
});

test('member listing uses bounded cursor pages and never silently accepts malformed or oversized pages', async () => {
  const f = fixture([response([rawMember()]), response([rawMember(), rawMember()]), response([rawMember({ user: { id: Number(USER) } })])]);
  const result = await f.api.listMembersPage(GUILD, { after: '122222222222222222', limit: 1 });
  assert.equal(result.length, 1); assert.equal(result[0].id, USER);
  const url = new URL(f.requests[0].url); assert.equal(url.searchParams.get('limit'), '1'); assert.equal(url.searchParams.get('after'), '122222222222222222');
  await assert.rejects(f.api.listMembersPage(GUILD, { limit: 1 }));
  await assert.rejects(f.api.listMembersPage(GUILD, { limit: 1 }));
  for (const options of [{ limit: 0 }, { limit: 1001 }, { limit: '100' }, { after: '../bad' }]) {
    await assert.rejects(f.api.listMembersPage(GUILD, options), { status: 400 });
  }
});
