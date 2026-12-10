'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_VIP_RESPONSES, RESPONSE_KEYS, VIP_RESPONSE_TOKENS, MAX_VIP_RESPONSE_LENGTH,
  normalizeVipResponses, validateVipResponsePatch, validateVipResponseMode, selectVipResponseOutcome, renderVipResponse
} = require('../services/vipResponses');

const variables = {
  user: 'Viewer_1', display_name: 'Viewer One', reward: 'Seven-day VIP', vip_type: 'temporary',
  duration: 604800, remaining: 90000, expires_at: '2026-12-16T12:34:56.000Z', points: 100000,
  reason: 'assignmentFailed'
};

test('new response defaults are enabled and partial edits preserve saved templates and intentional blanks', () => {
  assert.equal(normalizeVipResponses().enabled, true);
  const current = normalizeVipResponses({ success: 'Welcome, {user}!', review: '', enabled: false });
  const snapshot = structuredClone(current);
  const next = normalizeVipResponses({ refundPending: 'Please wait, {display_name}.' }, current);
  assert.equal(next.success, 'Welcome, {user}!');
  assert.equal(next.review, ''); assert.equal(next.enabled, false);
  assert.equal(next.refundPending, 'Please wait, {display_name}.');
  assert.deepEqual(current, snapshot);
  assert.deepEqual(validateVipResponsePatch({ success: '  ' }), { success: '' });
  assert.equal(normalizeVipResponses({}, { ...DEFAULT_VIP_RESPONSES, enabled: false }).enabled, false);
});

test('shared defaults add the session outcome without changing existing overrides or blank outcomes', () => {
  const old = { enabled: false, success: 'My success {user}', alreadyTemporary: '', alreadyPermanent: 'Existing VIP.',
    failed: '', review: 'Please wait.', refundPending: '' };
  const normalized = normalizeVipResponses({}, old);
  for (const [key, value] of Object.entries(old)) assert.equal(normalized[key], value);
  assert.equal(normalized.alreadySession, DEFAULT_VIP_RESPONSES.alreadySession);
  assert.equal(validateVipResponseMode('inherit'), 'inherit');
  assert.equal(validateVipResponseMode('override'), 'override');
  for (const value of [null, '', 'custom', 'INHERIT', true, [], {}]) assert.throws(() => validateVipResponseMode(value), { code: 'VIP_VALIDATION_ERROR' });
});

test('response input rejects nested state, unknown keys, arrays, non-text fields, and non-boolean enable flags', () => {
  for (const input of [null, [], true, 1, 'text', new Date(),
    { actor: 'broadcaster' }, { snapshot: { confirmed: true } },
    JSON.parse('{"__proto__":{"enabled":true}}'),
    { enabled: 'true' }, { enabled: 1 }, { enabled: null },
    { success: [] }, { success: { text: 'hello' } }, { failed: false }, { review: null }]) {
    assert.throws(() => validateVipResponsePatch(input), (error) => error.status === 400 && error.code === 'VIP_VALIDATION_ERROR');
  }
  assert.deepEqual(validateVipResponsePatch({ enabled: false, review: '' }), { enabled: false, review: '' });
});

test('templates normalize control whitespace and measure limits in Unicode code points', () => {
  assert.equal(normalizeVipResponses({ success: ' \tHello\r\n{user}\u0001! \u200B ' }).success, 'Hello {user} !');
  assert.equal(Array.from(normalizeVipResponses({ success: '😀'.repeat(500) }).success).length, 500);
  assert.throws(() => normalizeVipResponses({ success: '😀'.repeat(501) }), /at most 500/);
  assert.equal(normalizeVipResponses({ success: '\uD800 hello \uDC00' }).success, '\uFFFD hello \uFFFD');
});

test('only documented placeholders with matching braces and plain chat templates are accepted', () => {
  const allTokens = VIP_RESPONSE_TOKENS.map((name) => `{${name}}`).join(' ');
  assert.equal(normalizeVipResponses({ success: allTokens }).success, allTokens);
  for (const template of ['Hello {password}', '{USER}', '{ user }', '{}', 'Hi {user', 'Hi user}', '{{user}}',
    '/vip viewer', '\n/me sent VIP', '.ban viewer', '\u200B/ban viewer', '/?', '/']) {
    assert.throws(() => normalizeVipResponses({ success: template }), (error) => error.status === 400);
  }
  assert.equal(normalizeVipResponses({ success: '...and welcome, {user}!' }).success, '...and welcome, {user}!');
});

test('successful temporary VIP rendering uses readable duration, explicit UTC expiry and point formatting', () => {
  assert.equal(renderVipResponse(DEFAULT_VIP_RESPONSES, 'success', variables), '@viewer_1, you now have Temporary VIP (7 days)!');
  const config = normalizeVipResponses({ success: '{display_name}: {reward}; {duration}; {remaining}; {expires_at}; {points} points.' });
  assert.equal(renderVipResponse(config, 'success', variables),
    'Viewer One: Seven-day VIP; 7 days; 1 day 1 hour; 2026-12-16 12:34:56 UTC; 100,000 points.');
});

test('Permanent VIP has no automatic duration or expiry and cannot expose an arbitrary VIP type', () => {
  const config = normalizeVipResponses({ success: '{vip_type}; {duration}; {expires_at}.' });
  assert.equal(renderVipResponse(config, 'success', { ...variables, vip_type: 'permanent', duration: null, expires_at: null }),
    'Permanent VIP; no automatic expiry; no automatic expiry.');
  assert.doesNotMatch(renderVipResponse(config, 'success', { ...variables, vip_type: 'secret injected type' }), /secret/);
});

test('Stream Session VIP uses session wording instead of a fabricated fixed expiry', () => {
  const config = normalizeVipResponses({ success: '{vip_type}; {duration}; {remaining}; {expires_at}.' });
  assert.equal(renderVipResponse(config, 'success', { ...variables, vip_type: 'stream_session', duration: null, expires_at: null }),
    'Stream Session VIP; until this stream session ends; until this stream session ends; stream end (after disconnect grace).');
  assert.equal(renderVipResponse(DEFAULT_VIP_RESPONSES, 'success', { ...variables, vip_type: 'stream_session', duration: null }),
    '@viewer_1, you now have Stream Session VIP (until this stream session ends)!');
});

test('existing session refusal uses the blocking session even when the requested VIP is permanent', () => {
  const config = normalizeVipResponses({ alreadySession: '{remaining}; {expires_at}; {reason}' });
  assert.equal(renderVipResponse(config, 'alreadySession', { ...variables, vip_type: 'permanent', duration: null }),
    'until this stream session ends; stream end (after disconnect grace); You had Stream Session VIP when this request was checked.');
  assert.equal(selectVipResponseOutcome({ status: 'refunded', twitchStatus: 'CANCELED', failureReason: 'alreadySession' }), 'alreadySession');
  assert.equal(selectVipResponseOutcome({ status: 'refund_pending', twitchStatus: 'UNFULFILLED', failureReason: 'alreadySession' }), 'refundPending');
  const temporaryBlock = normalizeVipResponses({ alreadyTemporary: '{remaining}; {expires_at}' });
  assert.equal(renderVipResponse(temporaryBlock, 'alreadyTemporary', { ...variables, vip_type: 'stream_session' }),
    '1 day 1 hour; 2026-12-16 12:34:56 UTC');
});

test('a blocked Permanent VIP request still reports the existing Temporary VIP expiry and frozen remaining time', () => {
  const config = normalizeVipResponses({ alreadyTemporary: '{remaining} remained then, until {expires_at}.' });
  assert.equal(renderVipResponse(config, 'alreadyTemporary', { ...variables, vip_type: 'permanent', duration: null }),
    '1 day 1 hour remained then, until 2026-12-16 12:34:56 UTC.');
  const message = renderVipResponse(DEFAULT_VIP_RESPONSES, 'alreadyTemporary', variables);
  assert.match(message, /had active Temporary VIP when this request was checked/);
  assert.match(message, /1 day 1 hour remaining then/);
});

test('disabled, blank, missing, and corrupt saved templates all fail closed without changing lifecycle behavior', () => {
  assert.equal(renderVipResponse({ ...DEFAULT_VIP_RESPONSES, enabled: false }, 'success', variables), '');
  assert.equal(renderVipResponse({ ...DEFAULT_VIP_RESPONSES, success: '' }, 'success', variables), '');
  assert.equal(renderVipResponse({ enabled: true }, 'success', variables), '');
  assert.equal(renderVipResponse({ enabled: true, success: '{secret}' }, 'success', variables), '');
  assert.equal(renderVipResponse({ enabled: true, success: 42 }, 'success', variables), '');
  assert.equal(renderVipResponse(DEFAULT_VIP_RESPONSES, 'sendNow', variables), '');
  assert.equal(renderVipResponse(null, 'success', variables), '');
});

test('substituted values cannot inject recursive placeholders, CTCP actions, or leading Twitch commands', () => {
  const config = normalizeVipResponses({ success: '{reward} {display_name} {user}' });
  const message = renderVipResponse(config, 'success', { ...variables,
    reward: 'VIP {reason}', display_name: '\u0001ACTION test\r\nname\u0001', user: '@Viewer_1' });
  assert.equal(message, 'VIP {reason} ACTION test name viewer_1');
  assert.equal(renderVipResponse(config, 'success', { ...variables, reward: '/vip someone' }), '');
  assert.equal(renderVipResponse(config, 'success', { ...variables, reward: '.ban someone' }), '');
  assert.equal(renderVipResponse(normalizeVipResponses({ success: '{user}' }), 'success', { user: '/ban someone' }), 'viewer');
});

test('long rendered messages stop at 500 code points without splitting emoji', () => {
  const config = normalizeVipResponses({ success: 'Welcome {display_name}!' });
  const message = renderVipResponse(config, 'success', { ...variables, display_name: '😀'.repeat(500) });
  assert.equal(Array.from(message).length, MAX_VIP_RESPONSE_LENGTH);
  assert.equal(Array.from(message).at(-1), '…');
  assert.doesNotMatch(message, /[\uD800-\uDFFF]/u);
  assert.equal(renderVipResponse(normalizeVipResponses({ success: '😀'.repeat(500) }), 'success', variables), '😀'.repeat(500));
});

test('reason comes from an allowlisted summary and never from raw exceptions or supplied secrets', () => {
  const config = normalizeVipResponses(Object.fromEntries(RESPONSE_KEYS.map((key) => [key, '{reason}'])));
  const unsafe = { ...variables, reason: 'Bearer top-secret-token: raw HTTP failure', lastError: 'password=secret' };
  for (const outcome of RESPONSE_KEYS) assert.doesNotMatch(renderVipResponse(config, outcome, unsafe), /Bearer|secret|password|HTTP/);
  assert.equal(renderVipResponse(config, 'failed', { ...unsafe, reason: 'rejected' }), 'A moderator rejected this VIP request.');
  assert.equal(renderVipResponse(config, 'refundPending', unsafe), 'The Channel Point refund has not been confirmed yet.');
});

test('session failures have friendly allowlisted reasons after a confirmed refund', () => {
  const config = normalizeVipResponses({ failed: '{reason} Your points were refunded.' });
  const reasons = {
    sessionOffline: 'This request was outside a verified live stream session.',
    sessionEnded: 'The stream session tied to this request has ended.',
    sessionLimit: 'This reward has already reached its limit for this stream session.'
  };
  for (const [failureReason, wording] of Object.entries(reasons)) {
    const outcome = selectVipResponseOutcome({ status: 'refunded', twitchStatus: 'CANCELED', failureReason });
    assert.equal(outcome, 'failed');
    assert.equal(renderVipResponse(config, outcome, { ...variables, reason: failureReason }), `${wording} Your points were refunded.`);
  }
});

test('notices claim success or refunded points only with matching confirmed Twitch terminal status', () => {
  assert.equal(selectVipResponseOutcome({ status: 'fulfilled', twitchStatus: 'FULFILLED' }), 'success');
  for (const failureReason of ['alreadyTemporary', 'alreadySession', 'alreadyPermanent', 'assignmentFailed', 'rejected']) {
    assert.equal(selectVipResponseOutcome({ status: 'refunded', twitchStatus: 'CANCELED', failureReason }),
      failureReason.startsWith('already') ? failureReason : 'failed');
  }
  for (const op of [null, { status: 'fulfilled' }, { status: 'fulfilled', twitchStatus: 'UNFULFILLED' },
    { status: 'fulfilled', twitchStatus: 'CANCELED' }, { status: 'fulfill_pending', twitchStatus: 'UNFULFILLED' },
    { status: 'refunded', twitchStatus: 'UNFULFILLED', failureReason: 'alreadyTemporary' },
    { status: 'refunded', twitchStatus: 'FULFILLED' }, { status: 'canceled', twitchStatus: 'CANCELED' },
    { status: 'external_fulfilled', twitchStatus: 'FULFILLED' }, { status: 'pending', twitchStatus: 'UNFULFILLED' },
    { status: 'done', source: 'manual' }, { status: 'review', source: 'manual' }]) {
    assert.equal(selectVipResponseOutcome(op), null, JSON.stringify(op));
  }
});

test('uncertain and pending-refund notices never claim returned points or a successful assignment', () => {
  assert.equal(selectVipResponseOutcome({ status: 'review', twitchStatus: 'UNFULFILLED' }), 'review');
  assert.equal(selectVipResponseOutcome({ status: 'refund_pending', twitchStatus: 'UNFULFILLED' }), 'refundPending');
  assert.equal(selectVipResponseOutcome({ status: 'refund_pending', twitchStatus: 'CANCELED' }), null);
  assert.equal(selectVipResponseOutcome({ status: 'refund_pending', twitchStatus: 'FULFILLED' }), null);
  for (const outcome of ['review', 'refundPending']) {
    const message = renderVipResponse(DEFAULT_VIP_RESPONSES, outcome, variables);
    assert.doesNotMatch(message, /were refunded|now have/i);
  }
});

test('missing optional values have safe text and do not leak invalid dates or arbitrary numbers', () => {
  const config = normalizeVipResponses({ review: '{user}; {display_name}; {reward}; {duration}; {remaining}; {expires_at}; {points}.' });
  assert.equal(renderVipResponse(config, 'review', { duration: NaN, remaining: -1, expires_at: 'bad date', points: Infinity }),
    'viewer; viewer; VIP reward; duration unavailable; time unavailable; not available; unknown.');
});
