'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const {
  DEFAULT_VIP_INFO_RESPONSES, VIP_INFO_RESPONSE_KEYS, VIP_INFO_RESPONSE_TOKENS,
  normalizeVipInfoTemplate, renderVipInfoResponse, buildVipInfoVariables,
  vipInfoResponseVariant, finalizeVipInfoMessage, MAX_VIP_INFO_RESPONSE_LENGTH
} = require('../services/vipInfoResponses');

function view(type, overrides = {}) {
  return { type, isVip: type !== 'none', status: type === 'none' ? 'none' : 'active',
    userId: '123', tracked: true, remainingSeconds: null, expiresAt: null,
    checkedAt: new Date('2026-12-10T20:00:00Z'), sources: [], ...overrides };
}
function response(info) {
  const variant = vipInfoResponseVariant(info);
  return renderVipInfoResponse(DEFAULT_VIP_INFO_RESPONSES[variant], buildVipInfoVariables(info, { user: 'Alice' }));
}

test('the five VIP types and uncertainty have independent readable default responses', () => {
  assert.deepEqual(VIP_INFO_RESPONSE_KEYS, ['none', 'temporary', 'stream_session', 'permanent', 'booster', 'unavailable']);
  assert.equal(response(view('none', { detail: 'You are not currently a VIP on Twitch.' })), '@alice, you do not currently have VIP in this channel.');
  assert.equal(response(view('temporary', { remainingSeconds: 90061, detail: 'Temporary VIP time remaining is based on its saved expiry.' })), '@alice, Temporary VIP: 1 day 1 hour remaining.');
  assert.equal(response(view('stream_session', { sessionStatus: 'live' })), '@alice, Stream Session VIP: until this stream session ends.');
  assert.equal(response(view('permanent', { detail: 'Permanent VIP has no automatic expiry.' })), '@alice, Permanent VIP: no automatic expiry.');
  assert.equal(response(view('booster', { boosterStatus: 'active' })), '@alice, Booster VIP: while your eligible server boost remains active. Based on the latest verified server boost check.');
  assert.equal(response(null), '@alice, I could not confirm your VIP status right now. Please try again shortly.');
});

test('expired, missing, and short Temporary VIP durations never falsely say no VIP or active zero time', () => {
  assert.match(response(view('temporary', { remainingSeconds: 0.1 })), /1 second remaining/);
  assert.match(response(view('temporary', { remainingSeconds: 59 })), /59 seconds remaining/);
  const expired = view('temporary', { status: 'expiry_pending', expiresAt: new Date('2026-12-10T19:00:00Z'),
    detail: 'Your VIP badge is still present. Expiry processing is pending.' });
  assert.match(response(expired), /duration ended; removal pending/);
  assert.doesNotMatch(response(expired), /0 seconds remaining|do not currently have VIP/);
  assert.equal(buildVipInfoVariables(expired).expires_at, '2026-12-10 19:00:00 UTC');
  assert.match(response(view('temporary')), /expiry time not confirmed/);
});

test('stream and Booster grace are conditional and do not invent a stream end time', () => {
  const session = view('stream_session', { status: 'session_grace', sessionStatus: 'grace',
    sessionGraceEndsAt: new Date('2026-12-10T20:02:03Z'), remainingSeconds: null,
    detail: 'The grace deadline is not a guaranteed removal time.' });
  const streamVars = buildVipInfoVariables(session);
  assert.equal(streamVars.remaining, 'stream reconnect grace: 2 minutes 3 seconds remaining');
  assert.equal(streamVars.expires_at, '2026-12-10 20:02:03 UTC if this stream does not reconnect');
  assert.match(response(session), /not a guaranteed removal time/);
  assert.match(response(view('stream_session', { status: 'session_unknown', sessionStatus: 'unknown' })), /status not confirmed/);
  assert.match(response(view('stream_session', { status: 'expiry_pending', sessionStatus: 'ended' })), /session ended; removal pending/);
  const booster = view('booster', { status: 'booster_grace', boosterStatus: 'grace', remainingSeconds: 90,
    boosterRemovalAt: new Date('2026-12-10T20:01:30Z'),
    detail: 'Removal still requires verification and no other active VIP benefit.' });
  assert.match(response(booster), /booster removal grace: 1 minute 30 seconds remaining/);
  assert.match(buildVipInfoVariables(booster).expires_at, /UTC if boosting does not resume$/);
  assert.match(response(view('booster', { status: 'booster_unknown', boosterStatus: 'unknown' })), /server boost status not confirmed/);
});

test('untracked Permanent VIP and uncertain assignment keep their caveats', () => {
  const external = view('permanent', { status: 'untracked', tracked: false,
    detail: 'Its original assignment terms are not known.' });
  assert.match(response(external), /Permanent VIP: no QwertBot expiry tracked/);
  assert.match(response(external), /original assignment terms are not known/);
  assert.doesNotMatch(response(external), /no automatic expiry/);
  assert.match(response(view('permanent', { status: 'removal_pending' })), /Permanent VIP: removal pending/);
  const review = view('unknown', { status: 'review', isVip: true,
    detail: 'Your VIP badge is present, but its assignment needs review. No expiry is confirmed.' });
  assert.equal(vipInfoResponseVariant(review), 'unavailable');
  assert.match(response(review), /badge is present/);
  assert.match(buildVipInfoVariables(review).status, /moderator review/);
  for (const inconsistent of [{ type: 'none', isVip: null }, { type: 'temporary', isVip: false }, { type: 'permanent' }, {}]) {
    assert.equal(vipInfoResponseVariant(inconsistent), 'unavailable');
  }
});

test('overlapping benefits include secondary Booster status and avoid a false removal promise', () => {
  const timed = view('temporary', { remainingSeconds: 7200, sources: [
    { type: 'temporary', status: 'active' }, { type: 'booster', status: 'active' }
  ] });
  const variables = buildVipInfoVariables(timed, { user: '@ALICE' });
  assert.equal(variables.benefits, 'Temporary VIP + Booster VIP');
  assert.equal(variables.vip_type, 'Temporary VIP');
  assert.match(response(timed), /Also covered by Booster VIP \(latest verified boost check\)/);
  assert.doesNotMatch(response(timed), /will be removed/);
  const unknown = view('permanent', { sources: [{ type: 'permanent', status: 'active' },
    { type: 'booster', status: 'booster_unknown' }] });
  assert.match(response(unknown), /Booster VIP is also recorded; its status needs confirmation/);
  assert.match(buildVipInfoVariables(unknown).benefits, /Booster VIP \(status unconfirmed\)/);
  const grace = view('temporary', { remainingSeconds: 7200,
    sources: [{ type: 'temporary', status: 'active' }, { type: 'booster', status: 'booster_grace', remainingSeconds: 31 }] });
  assert.match(response(grace), /Booster VIP is also in removal grace: 31 seconds remaining/);
  assert.match(response(grace), /removal needs verification and no other active benefit/);
});

test('only supported native placeholders are accepted, and blank templates remain blank', () => {
  for (const key of VIP_INFO_RESPONSE_TOKENS) assert.equal(normalizeVipInfoTemplate(`$(${key})`), `$(${key})`);
  for (const bad of ['$(username)', '$(remaining )', '$()', '$(user', '$(user$(remaining))']) {
    assert.throws(() => normalizeVipInfoTemplate(bad), /placeholder/);
  }
  assert.throws(() => normalizeVipInfoTemplate(42), /must be text/);
  assert.equal(normalizeVipInfoTemplate('  \n  '), '');
  assert.equal(renderVipInfoResponse('', { user: 'alice' }), '');
  assert.equal(renderVipInfoResponse('$(unknown)', { unknown: 'bad' }), '');
});

test('VIP info templates and expanded variables cannot become slash/dot commands or multiple lines', () => {
  for (const bad of ['/ban viewer', ' .timeout viewer', '\u200B/ban viewer', '\n/ban viewer']) {
    assert.throws(() => normalizeVipInfoTemplate(bad), /plain chat/);
  }
  assert.equal(renderVipInfoResponse('$(detail)', { detail: '\n .timeout victim' }), '');
  assert.equal(renderVipInfoResponse('Hello\n$(user)\rnext', { user: 'a\r\nb' }), 'Hello a b next');
  assert.equal(renderVipInfoResponse('... $(detail)', { detail: 'ordinary punctuation' }), '... ordinary punctuation');
  assert.equal(buildVipInfoVariables(view('none'), { user: 'name\n/ban other' }).user, 'viewer');
  assert.equal(renderVipInfoResponse('$(detail)', { detail: 'Literal $(user)' }), 'Literal $(user)');
});

test('the final expanded reply is capped at 450 Unicode code points without broken emoji', () => {
  const template = '😀'.repeat(MAX_VIP_INFO_RESPONSE_LENGTH);
  assert.equal(normalizeVipInfoTemplate(template), template);
  assert.throws(() => normalizeVipInfoTemplate(`${template}x`), /at most 450/);
  const final = renderVipInfoResponse('@$(user), $(detail)', { user: 'alice', detail: '😀'.repeat(1000) });
  assert.equal(Array.from(final).length, 450);
  assert.ok(final.endsWith('…'));
  assert.doesNotMatch(final, /[\uD800-\uDFFF]/u);
  assert.equal(finalizeVipInfoMessage('bad\ud800'), 'bad�');
});

function loadNativeResponses(model) {
  const moduleId = require.resolve('../services/nativeCommandResponses');
  const originalLoad = Module._load;
  const oldCache = require.cache[moduleId];
  delete require.cache[moduleId];
  Module._load = function (request, parent) {
    if (parent?.filename === moduleId && request === '../models/NativeCommandConfig') return model;
    return originalLoad.apply(this, arguments);
  };
  try { return require('../services/nativeCommandResponses'); }
  finally { Module._load = originalLoad; delete require.cache[moduleId]; if (oldCache) require.cache[moduleId] = oldCache; }
}

test('partial VIP info saves preserve other native fields and preserve explicit blank mutes', async () => {
  let row = { responses: { commands: { response: 'My commands page' }, last: { empty: 'No last yet' },
    vipinfo: { none: 'Nobody here', temporary: '@$(user) $(remaining)' } } };
  const model = {
    findOne: () => ({ lean: async () => structuredClone(row) }),
    async findOneAndUpdate(query, patch) { assert.equal(query.channelName, 'test'); row = structuredClone(patch.$set); }
  };
  const api = loadNativeResponses(model);
  const saved = await api.saveNativeCommandResponses('#TEST', { vipinfo: { none: '' } });
  assert.equal(saved.commands.response, 'My commands page');
  assert.equal(saved.last.empty, 'No last yet');
  assert.equal(saved.vipinfo.temporary, '@$(user) $(remaining)');
  assert.equal(saved.vipinfo.none, '');
  assert.equal(await api.getRenderedNativeResponse('test', 'vipinfo', 'none', { user: 'alice' }), '');
  assert.equal(await api.getRenderedNativeResponse('test', 'commands', 'response'), 'My commands page');
  assert.ok(saved.cliplast.authError);
  await assert.rejects(api.saveNativeCommandResponses('test', { vipinfo: { none: '$(secret)' } }), /Unsupported !vipinfo/);
  await assert.rejects(api.saveNativeCommandResponses('test', { vipinfo: { invented: 'test' } }), /Unknown !vipinfo/);
  assert.equal(row.responses.vipinfo.none, '');
  // Validation remains scoped to this new command.
  await api.saveNativeCommandResponses('test', { commands: { response: 'Legacy $(other)' } });
  assert.equal(row.responses.commands.response, 'Legacy $(other)');
});

test('missing settings use defaults, invalid persisted VIP text is safe, and failed settings reads stay silent-capable', async () => {
  let row = null;
  let fault = false;
  const api = loadNativeResponses({ findOne: () => ({ lean: async () => {
    if (fault) throw new Error('configuration offline');
    return row;
  } }) });
  assert.equal(await api.getRenderedNativeResponse('test', 'vipinfo', 'none', { user: 'alice' }), '@alice, you do not currently have VIP in this channel.');
  row = { responses: { vipinfo: { none: '/ban viewer' } } };
  assert.equal(await api.getRenderedNativeResponse('test', 'vipinfo', 'none', { user: 'alice' }), '@alice, you do not currently have VIP in this channel.');
  fault = true;
  await assert.rejects(api.getRenderedNativeResponse('test', 'vipinfo', 'none', { user: 'alice' }), /configuration offline/);
  assert.ok(await api.getRenderedNativeResponse('test', 'commands', 'response'));
});
