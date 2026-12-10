'use strict';

// Response settings belong to a reward. The lifecycle snapshots them on each
// new receipt and decides when a notice is eligible; this module never sends.
const MAX_VIP_RESPONSE_LENGTH = 500;
const VIP_RESPONSE_MODES = Object.freeze(['inherit', 'override']);
const RESPONSE_KEYS = Object.freeze([
  'success', 'alreadyTemporary', 'alreadySession', 'alreadyPermanent', 'failed', 'review', 'refundPending'
]);
const VIP_RESPONSE_TOKENS = Object.freeze([
  'user', 'display_name', 'reward', 'vip_type', 'duration', 'remaining', 'expires_at', 'points', 'reason'
]);
const DEFAULT_VIP_RESPONSES = Object.freeze({
  enabled: true,
  success: '@{user}, you now have {vip_type} ({duration})!',
  alreadyTemporary: '@{user}, you had active Temporary VIP when this request was checked ({remaining} remaining then). Please wait for it to expire before redeeming VIP again. Your points were refunded.',
  alreadySession: '@{user}, you had Stream Session VIP when this request was checked. Please wait for that stream session to end before redeeming VIP again. Your points were refunded.',
  alreadyPermanent: '@{user}, you already had Permanent VIP when this request was checked. Your points were refunded.',
  failed: '@{user}, your VIP request could not be completed. Your points were refunded.',
  review: '@{user}, your VIP request needs moderator review. Its result has not been confirmed yet.',
  refundPending: '@{user}, your VIP request is awaiting refund confirmation. A moderator may need to review it.'
});
const responseKeySet = new Set(RESPONSE_KEYS);
const tokenSet = new Set(VIP_RESPONSE_TOKENS);
const allowedFields = new Set(['enabled', ...RESPONSE_KEYS]);

function invalid(message) {
  return Object.assign(new Error(message), {
    status: 400, code: 'VIP_VALIDATION_ERROR', deliveryState: 'NOT_SENT'
  });
}
function plainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function cleanText(value) {
  return value
    // Replace lone surrogates without breaking emoji or other valid pairs.
    .replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
    .replace(/[\u0000-\u001F\u007F-\u009F]+/gu, ' ')
    .replace(/[\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '')
    .replace(/\s+/gu, ' ').trim();
}
function isVipResponseCommand(value) {
  // Twitch's slash commands and IRC-style dot commands must never be emitted
  // through a configurable response. Ordinary sentence punctuation is fine.
  return /^(?:\/|\.[A-Za-z])/u.test(value);
}
function normalizeTemplate(value, field) {
  if (typeof value !== 'string') throw invalid(`VIP response ${field} must be text. Leave it blank to silence this outcome.`);
  const template = cleanText(value);
  if (Array.from(template).length > MAX_VIP_RESPONSE_LENGTH) {
    throw invalid(`VIP response ${field} must be at most ${MAX_VIP_RESPONSE_LENGTH} characters.`);
  }
  if (isVipResponseCommand(template)) throw invalid('VIP responses must be chat messages, not Twitch commands beginning with / or .');
  const remainder = template.replace(/\{([^{}]*)\}/gu, (_match, token) => {
    if (!tokenSet.has(token)) throw invalid(`Unknown VIP response placeholder. Supported placeholders: ${VIP_RESPONSE_TOKENS.map((name) => `{${name}}`).join(', ')}.`);
    return '';
  });
  if (/[{}]/u.test(remainder)) throw invalid('VIP response placeholders must use matching braces, for example {user}.');
  return template;
}

// Preserve which fields were supplied so a partial HTTP PATCH cannot reset the
// other saved templates. Reject nested client state instead of passing it on.
function validateVipResponsePatch(input) {
  if (!plainObject(input)) throw invalid('VIP responses must be a JSON object.');
  const result = {};
  for (const key of Object.keys(input)) {
    if (!allowedFields.has(key)) throw invalid(`Unknown VIP response setting: ${key}.`);
    if (key === 'enabled') {
      if (typeof input.enabled !== 'boolean') throw invalid('VIP response enabled must be true or false.');
      result.enabled = input.enabled;
    } else result[key] = normalizeTemplate(input[key], key);
  }
  return result;
}

function normalizeVipResponses(input = {}, current = DEFAULT_VIP_RESPONSES) {
  return { ...DEFAULT_VIP_RESPONSES, ...validateVipResponsePatch(current), ...validateVipResponsePatch(input) };
}

function validateVipResponseMode(value) {
  if (!VIP_RESPONSE_MODES.includes(value)) throw invalid('VIP response mode must be inherit or override.');
  return value;
}

// Exact terminal settlement evidence is required before the default text may
// claim success or returned points. Canceled/external/historical rows are not
// newly completed QwertBot requests and do not produce those notices.
function selectVipResponseOutcome(op) {
  if (!op || (op.source && op.source !== 'redemption')) return null;
  if (op.status === 'fulfilled' && op.twitchStatus === 'FULFILLED') return 'success';
  if (op.status === 'refunded' && op.twitchStatus === 'CANCELED') {
    return ['alreadyTemporary', 'alreadySession', 'alreadyPermanent'].includes(op.failureReason) ? op.failureReason : 'failed';
  }
  if (op.status === 'review') return 'review';
  if (op.status === 'refund_pending' && !['CANCELED', 'FULFILLED'].includes(op.twitchStatus)) return 'refundPending';
  return null;
}

function readableSeconds(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  let seconds = Math.floor(value);
  if (seconds === 0) return '0 seconds';
  const parts = [];
  for (const [name, unit] of [['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]]) {
    const amount = Math.floor(seconds / unit);
    seconds %= unit;
    if (amount) parts.push(`${amount} ${name}${amount === 1 ? '' : 's'}`);
    if (parts.length === 2) break;
  }
  return parts.join(' ');
}
function expiryText(value, permanent) {
  if (permanent) return 'no automatic expiry';
  if (!(typeof value === 'string' || value instanceof Date || typeof value === 'number') || value === '') return 'not available';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'not available';
  return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/u, ' UTC');
}
function reasonText(outcome, failureReason) {
  // Never interpolate an exception, HTTP response, token, or arbitrary error
  // string into public chat. Only documented semantic outcomes have wording.
  if (outcome === 'success') return 'VIP assignment was confirmed.';
  if (outcome === 'alreadyTemporary') return 'You had active Temporary VIP when this request was checked.';
  if (outcome === 'alreadySession') return 'You had Stream Session VIP when this request was checked.';
  if (outcome === 'alreadyPermanent') return 'You already had Permanent VIP when this request was checked.';
  if (outcome === 'review') return 'The VIP result could not be confirmed and needs moderator review.';
  if (outcome === 'refundPending') return 'The Channel Point refund has not been confirmed yet.';
  if (failureReason === 'rejected') return 'A moderator rejected this VIP request.';
  if (failureReason === 'alreadyBooster') return 'You had active Booster VIP when this request was checked.';
  if (failureReason === 'sessionOffline') return 'This request was outside a verified live stream session.';
  if (failureReason === 'sessionEnded') return 'The stream session tied to this request has ended.';
  if (failureReason === 'sessionLimit') return 'This reward has already reached its limit for this stream session.';
  return 'VIP assignment could not be completed.';
}
function templateVariables(outcome, input) {
  const rawUser = typeof input.user === 'string' ? cleanText(input.user).replace(/^@/u, '').toLowerCase() : '';
  const user = /^[a-z0-9_]{1,25}$/u.test(rawUser) ? rawUser : 'viewer';
  const permanent = input.vip_type === 'permanent';
  const streamSession = input.vip_type === 'stream_session';
  const describesSession = outcome === 'alreadySession' || (streamSession && !['alreadyTemporary', 'alreadyPermanent'].includes(outcome));
  const points = typeof input.points === 'number' && Number.isSafeInteger(input.points) && input.points >= 0
    ? input.points.toLocaleString('en-US') : 'unknown';
  return {
    user,
    display_name: typeof input.display_name === 'string' && cleanText(input.display_name) ? cleanText(input.display_name) : user,
    reward: typeof input.reward === 'string' && cleanText(input.reward) ? cleanText(input.reward) : 'VIP reward',
    vip_type: permanent ? 'Permanent VIP' : streamSession ? 'Stream Session VIP' : 'Temporary VIP',
    duration: permanent ? 'no automatic expiry' : streamSession ? 'until this stream session ends' : readableSeconds(input.duration, 'duration unavailable'),
    remaining: describesSession ? 'until this stream session ends' : readableSeconds(input.remaining, 'time unavailable'),
    // A Permanent VIP reward can be rejected by an existing Temporary VIP.
    // In that case expires_at describes the blocking badge, not the reward.
    expires_at: describesSession ? 'stream end (after disconnect grace)'
      : expiryText(input.expires_at, outcome === 'alreadyPermanent' || (permanent && outcome !== 'alreadyTemporary')),
    points,
    reason: reasonText(outcome, input.reason)
  };
}

function renderVipResponse(config, outcome, variables = {}) {
  if (!config || config.enabled !== true || !responseKeySet.has(outcome)) return '';
  // Invalid persisted templates fail closed. A chat configuration problem must
  // not turn a completed VIP grant or refund into a lifecycle error.
  let template;
  try { template = normalizeTemplate(config[outcome], outcome); }
  catch (_) { return ''; }
  if (!template) return '';
  const values = templateVariables(outcome, plainObject(variables) ? variables : {});
  // One replacement pass: braces in a viewer name or reward title stay literal.
  const message = cleanText(template.replace(/\{([^{}]*)\}/gu, (_match, name) => values[name]));
  if (!message || isVipResponseCommand(message)) return '';
  const characters = Array.from(message);
  return characters.length <= MAX_VIP_RESPONSE_LENGTH ? message
    : `${characters.slice(0, MAX_VIP_RESPONSE_LENGTH - 1).join('').trimEnd()}\u2026`;
}

module.exports = {
  DEFAULT_VIP_RESPONSES, RESPONSE_KEYS, VIP_RESPONSE_TOKENS, VIP_RESPONSE_MODES, MAX_VIP_RESPONSE_LENGTH,
  normalizeVipResponses, validateVipResponsePatch, validateVipResponseMode, selectVipResponseOutcome, renderVipResponse,
  isVipResponseCommand
};
