'use strict';

// !vipinfo is a read-only native command. Its templates deliberately use the
// native $(name) syntax, independently of redemption outcome notices.
const MAX_VIP_INFO_RESPONSE_LENGTH = 450;
const VIP_INFO_RESPONSE_KEYS = Object.freeze([
  'none', 'temporary', 'stream_session', 'permanent', 'booster', 'unavailable'
]);
const VIP_INFO_RESPONSE_TOKENS = Object.freeze([
  'user', 'vip_type', 'remaining', 'expires_at', 'benefits', 'status', 'detail'
]);
const DEFAULT_VIP_INFO_RESPONSES = Object.freeze({
  none: '@$(user), you do not currently have VIP in this channel. $(detail)',
  temporary: '@$(user), $(vip_type): $(remaining). $(detail)',
  stream_session: '@$(user), $(vip_type): $(remaining). $(detail)',
  permanent: '@$(user), $(vip_type): $(remaining). $(detail)',
  booster: '@$(user), $(vip_type): $(remaining). $(detail)',
  unavailable: '@$(user), I could not confirm your VIP status right now. $(detail)'
});
const TYPE_LABELS = Object.freeze({
  none: 'No VIP', temporary: 'Temporary VIP', stream_session: 'Stream Session VIP',
  permanent: 'Permanent VIP', booster: 'Booster VIP', unknown: 'VIP status unavailable'
});
const STATUS_LABELS = Object.freeze({
  none: 'No VIP', active: 'Active', untracked: 'No QwertBot expiry tracked',
  expiry_pending: 'Expiry reached; removal pending', removal_pending: 'Removal pending',
  session_grace: 'Stream reconnect grace', session_unknown: 'Stream status unconfirmed',
  booster_grace: 'Booster removal grace', booster_unknown: 'Booster status unconfirmed',
  review: 'Needs moderator review', unknown: 'Status unconfirmed'
});
const tokenSet = new Set(VIP_INFO_RESPONSE_TOKENS);
const typeSet = new Set(Object.keys(TYPE_LABELS));

function invalid(message) {
  return Object.assign(new Error(message), { status: 400, code: 'VIP_INFO_VALIDATION_ERROR' });
}

function cleanText(value) {
  return String(value ?? '')
    // Keep valid Unicode pairs, replace lone surrogates, and never emit another
    // IRC line or hidden command prefix from a configured template or variable.
    .replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
    .replace(/[\u0000-\u001F\u007F-\u009F]+/gu, ' ')
    .replace(/[\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '')
    .replace(/\s+/gu, ' ').trim();
}

function isCommand(value) {
  return /^(?:\/|\.[A-Za-z])/u.test(value);
}

function normalizeVipInfoTemplate(value, variant = 'response') {
  if (typeof value !== 'string') {
    throw invalid(`!vipinfo ${variant} must be text. Leave it blank to mute this response.`);
  }
  const template = cleanText(value);
  if (Array.from(template).length > MAX_VIP_INFO_RESPONSE_LENGTH) {
    throw invalid(`!vipinfo ${variant} must be at most ${MAX_VIP_INFO_RESPONSE_LENGTH} characters.`);
  }
  if (isCommand(template)) throw invalid('!vipinfo responses must be plain chat, not Twitch commands beginning with / or .');
  const remainder = template.replace(/\$\(([^()]*)\)/gu, (_match, token) => {
    if (!tokenSet.has(token)) {
      throw invalid(`Unsupported !vipinfo placeholder. Supported placeholders: ${VIP_INFO_RESPONSE_TOKENS.map((name) => `$(${name})`).join(', ')}.`);
    }
    return '';
  });
  if (remainder.includes('$(')) throw invalid('!vipinfo placeholders must use matching parentheses, for example $(user).');
  return template;
}

function finalizeVipInfoMessage(value) {
  const message = cleanText(value);
  if (!message || isCommand(message)) return '';
  const chars = Array.from(message);
  return chars.length <= MAX_VIP_INFO_RESPONSE_LENGTH ? message
    : `${chars.slice(0, MAX_VIP_INFO_RESPONSE_LENGTH - 1).join('').trimEnd()}\u2026`;
}

function renderVipInfoResponse(template, variables = {}) {
  let normalized;
  try { normalized = normalizeVipInfoTemplate(template); }
  catch (_) { return ''; }
  // One substitution pass. A variable value is always text, never a second
  // template or a command to execute.
  return finalizeVipInfoMessage(normalized.replace(/\$\(([^()]*)\)/gu,
    (_match, token) => cleanText(variables[token])));
}

function readableSeconds(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '';
  let seconds = Math.ceil(value);
  if (!seconds) return '0 seconds';
  const parts = [];
  for (const [name, size] of [['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]]) {
    const amount = Math.floor(seconds / size);
    seconds %= size;
    if (amount) parts.push(`${amount} ${name}${amount === 1 ? '' : 's'}`);
    if (parts.length === 2) break;
  }
  return parts.join(' ');
}

function dateText(value) {
  if (value == null || value === '') return '';
  if (!(value instanceof Date || typeof value === 'string' || typeof value === 'number')) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/u, ' UTC') : '';
}

function timeRemaining(value, checkedAt) {
  const end = dateText(value);
  const checked = dateText(checkedAt);
  if (!end || !checked) return '';
  return readableSeconds(Math.max(0, (new Date(value).getTime() - new Date(checkedAt).getTime()) / 1000));
}

function typeOf(info) {
  if (!info || typeof info !== 'object' || !typeSet.has(info.type)) return 'unknown';
  // A failed or inconsistent provider response must never become "No VIP".
  if (info.type === 'none') return info.isVip === false ? 'none' : 'unknown';
  return info.isVip === true ? info.type : 'unknown';
}

function remainingText(info, type) {
  const status = String(info?.status || 'unknown');
  if (type === 'none') return 'not applicable';
  if (type === 'unknown') return 'not confirmed';
  if (status === 'removal_pending') return 'removal pending';
  if (type === 'permanent') {
    return status === 'untracked' || info.tracked === false ? 'no QwertBot expiry tracked' : 'no automatic expiry';
  }
  if (type === 'temporary') {
    if (status === 'expiry_pending') return 'duration ended; removal pending';
    const remaining = readableSeconds(info.remainingSeconds);
    return remaining && info.remainingSeconds > 0 ? `${remaining} remaining` : 'expiry time not confirmed';
  }
  if (type === 'stream_session') {
    if (info.sessionStatus === 'ended') return 'stream session ended; removal pending';
    if (info.sessionStatus === 'grace' || status === 'session_grace') {
      const remaining = timeRemaining(info.sessionGraceEndsAt, info.checkedAt);
      return remaining ? `stream reconnect grace: ${remaining} remaining` : 'stream reconnect grace is being checked';
    }
    if (info.sessionStatus === 'live' && status !== 'session_unknown') return 'until this stream session ends';
    return 'stream session status not confirmed';
  }
  if (type === 'booster') {
    if (status === 'expiry_pending') return 'benefit ended; removal verification pending';
    if (info.boosterStatus === 'grace' || status === 'booster_grace') {
      const remaining = readableSeconds(info.remainingSeconds) || timeRemaining(info.boosterRemovalAt, info.checkedAt);
      return remaining ? `booster removal grace: ${remaining} remaining` : 'booster removal grace is being checked';
    }
    if (info.boosterStatus === 'active' && status !== 'booster_unknown') return 'while your eligible server boost remains active';
    return 'server boost status not confirmed';
  }
  return 'not confirmed';
}

function expiryText(info, type) {
  if (type === 'none') return 'not applicable';
  if (type === 'unknown') return 'not confirmed';
  if (type === 'permanent') return info.status === 'untracked' || info.tracked === false
    ? 'no QwertBot expiry tracked' : 'no automatic expiry';
  if (type === 'temporary') return dateText(info.expiresAt) || 'not confirmed';
  if (type === 'stream_session') {
    if (info.sessionStatus === 'grace') {
      const deadline = dateText(info.sessionGraceEndsAt);
      return deadline ? `${deadline} if this stream does not reconnect` : 'stream reconnect grace deadline not confirmed';
    }
    if (info.sessionStatus === 'ended') return 'stream session ended; removal pending';
    if (info.sessionStatus === 'live') return 'stream end (after reconnect grace)';
    return 'stream session status not confirmed';
  }
  if (type === 'booster') {
    if (info.boosterStatus === 'grace') {
      const deadline = dateText(info.boosterRemovalAt);
      return deadline ? `${deadline} if boosting does not resume` : 'booster removal grace deadline not confirmed';
    }
    return info.boosterStatus === 'active' ? 'no fixed expiry while your eligible server boost remains active'
      : 'server boost status not confirmed';
  }
  return 'not confirmed';
}

function buildVipInfoVariables(info, { user = '' } = {}) {
  const type = typeOf(info);
  const login = cleanText(user).replace(/^@+/u, '').toLowerCase();
  const safeUser = /^[a-z0-9_]{1,25}$/u.test(login) ? login : 'viewer';
  const sources = !['none', 'unknown'].includes(type) && Array.isArray(info?.sources) ? info.sources.filter((source) =>
    source && ['temporary', 'stream_session', 'permanent', 'booster'].includes(source.type)) : [];
  const sourceTypes = [...new Set(sources.map((source) => source.type))];
  const benefits = sourceTypes.length ? sourceTypes.map((sourceType) => {
    const source = sources.find((item) => item.type === sourceType);
    const suffix = /unknown|review/u.test(String(source.status || '')) ? ' (status unconfirmed)'
      : source.status === 'booster_grace' ? ' (removal grace)' : source.status === 'session_grace' ? ' (reconnect grace)' : '';
    return `${TYPE_LABELS[sourceType]}${suffix}`;
  }).join(' + ')
    : type === 'none' ? 'none' : type === 'unknown' ? 'not confirmed' : TYPE_LABELS[type];
  let detail = cleanText(info?.detail);
  // Keep defaults concise: the primary label/countdown already supplies these
  // facts. Preserve review, grace, external-assignment and freshness caveats.
  if (type === 'none' || type === 'temporary' && info.status === 'active' ||
      type === 'permanent' && info.status === 'active' && info.tracked !== false) detail = '';
  if (type === 'booster' && info.status === 'active') detail = 'Based on the latest verified server boost check.';
  if (type === 'unknown') {
    // The provider supplies semantic public explanations; never interpolate a
    // caught API/DB exception into chat. A verified badge can still have an
    // unknown owner/type when a grant receipt needs review.
    if (!detail) detail = info?.isVip === true
      ? 'Your VIP badge is present, but its type or expiry needs confirmation.'
      : 'Please try again shortly.';
  }
  const extraSources = sources.filter((source) => source.type !== type);
  const described = new Set();
  for (const source of extraSources) {
    if (described.has(source.type)) continue;
    described.add(source.type);
    const label = TYPE_LABELS[source.type];
    // This is coverage information, not a promise to remove the badge when the
    // primary benefit expires. Preserve uncertainty on secondary benefits too.
    const uncertain = /unknown|review/u.test(String(source.status || ''));
    let phrase = uncertain ? `${label} is also recorded; its status needs confirmation.`
      : `Also covered by ${label}${source.type === 'booster' ? ' (latest verified boost check)' : ''}.`;
    if (source.status === 'booster_grace') {
      const duration = readableSeconds(source.remainingSeconds);
      phrase = `${label} is also in removal grace${duration ? `: ${duration} remaining` : ''}; removal needs verification and no other active benefit.`;
    }
    if (source.status === 'session_grace') phrase = `${label} also continues through reconnect grace.`;
    if (!detail.includes(label)) detail = `${detail} ${phrase}`.trim();
  }
  return {
    user: safeUser,
    vip_type: TYPE_LABELS[type],
    remaining: remainingText(info || {}, type),
    expires_at: expiryText(info || {}, type),
    benefits,
    status: STATUS_LABELS[type === 'unknown' && info?.type !== 'unknown' ? 'unknown' : info?.status] || STATUS_LABELS.unknown,
    detail
  };
}

function vipInfoResponseVariant(info) {
  const type = typeOf(info);
  return type === 'unknown' ? 'unavailable' : type;
}

module.exports = {
  MAX_VIP_INFO_RESPONSE_LENGTH, VIP_INFO_RESPONSE_KEYS, VIP_INFO_RESPONSE_TOKENS,
  DEFAULT_VIP_INFO_RESPONSES, normalizeVipInfoTemplate, renderVipInfoResponse,
  finalizeVipInfoMessage, buildVipInfoVariables, vipInfoResponseVariant
};
