'use strict';

// Shared safety and formatting for VIP outcome notices and native !vipinfo.
// The caller owns placeholder syntax, template validation, and fallback text.
function cleanText(value) {
  return value
    // Unicode mode preserves valid surrogate pairs while replacing lone ones.
    .replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
    .replace(/[\u0000-\u001F\u007F-\u009F]+/gu, ' ')
    .replace(/[\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '')
    .replace(/\s+/gu, ' ').trim();
}
function isVipResponseCommand(value) {
  return /^(?:\/|\.[A-Za-z])/u.test(value);
}
function finalizeMessage(message, maxLength) {
  if (!message || isVipResponseCommand(message)) return '';
  const chars = Array.from(message);
  return chars.length <= maxLength ? message
    : `${chars.slice(0, maxLength - 1).join('').trimEnd()}\u2026`;
}
// Unlike template normalization, dispatch validation rejects an unsafe frozen
// payload rather than silently editing it or changing its durable identity.
function isPlainNoticeText(text, maxLength = 500) {
  return typeof text === 'string' && Boolean(text.trim()) && Array.from(text).length <= maxLength &&
    !/[\u0000-\u001f\u007f]/u.test(text) && !isVipResponseCommand(text.trim());
}
function readableSeconds(value, { fallback = '', round = Math.floor } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  let seconds = round(value);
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
function utcDateText(value, fallback = '') {
  if (!(typeof value === 'string' || value instanceof Date || typeof value === 'number') || value === '') return fallback;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return fallback;
  return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/u, ' UTC');
}

module.exports = { cleanText, isVipResponseCommand, finalizeMessage, isPlainNoticeText, readableSeconds, utcDateText };
