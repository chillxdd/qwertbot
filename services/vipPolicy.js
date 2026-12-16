'use strict';

// Shared VIP policy and reward configuration. No database or network access.
const { DEFAULT_VIP_RESPONSES, normalizeVipResponses } = require('./vipResponses');

const DURATION_UNITS = Object.freeze({ minutes: 60, hours: 3600, days: 86400, weeks: 604800 });
const MAX_DURATION_SECONDS = 365 * 86400;
const VERIFICATION_MAX_AGE_MS = 5 * 60000;
const NOTICE_LIFETIME_MS = 15 * 60000;
const FIRST_COLLECTION_MS = 2000;
const LEGACY_RESPONSES = Object.freeze({ ...DEFAULT_VIP_RESPONSES, enabled: false });
const WORK_STATES = ['pending', 'granting', 'fulfill_pending', 'refund_pending'];
const BLOCKING_STATES = ['granting', 'review', 'fulfill_pending'];
const TERMINAL_STATES = ['fulfilled', 'refunded', 'canceled', 'external_fulfilled', 'done', 'failed'];
const finiteTime = (value) => Number.isFinite(new Date(value).getTime()) ? new Date(value).getTime() : 0;
const isPointsRedemption = (op) => !op?.source || op.source === 'redemption';
function problem(message, status = 400) { return Object.assign(new Error(message), { status, deliveryState: 'NOT_SENT' }); }
function integer(value, label, min, max) {
  if (value === '' || value === null || typeof value === 'boolean') throw problem(`${label} must be a whole number.`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) throw problem(`${label} must be a whole number between ${min} and ${max}.`);
  return result;
}
function normalizeDuration(input = {}) {
  const durationUnit = String(input.durationUnit || '').toLowerCase();
  if (!Object.hasOwn(DURATION_UNITS, durationUnit)) throw problem('Choose minutes, hours, days, or weeks.');
  const durationAmount = integer(input.durationAmount, 'Duration', 1, MAX_DURATION_SECONDS);
  const durationSeconds = durationAmount * DURATION_UNITS[durationUnit];
  if (durationSeconds > MAX_DURATION_SECONDS) throw problem('Each VIP duration must be between 1 minute and 365 days.');
  return { durationAmount, durationUnit, durationSeconds };
}
function vipTypeOf(record) {
  // Old v37.2 rewards/receipts are temporary. Only an explicit permanent grant
  // is permanent; a revoked/expired record with no expiry is never upgraded.
  return record?.vipType === 'booster' ? 'booster' : record?.vipType === 'stream_session' ? 'stream_session' :
    record?.vipType === 'permanent' || record?.status === 'permanent' ? 'permanent' : 'temporary';
}
function vipLabel(type) { return type === 'booster' ? 'Booster VIP' : type === 'permanent' ? 'Permanent VIP' : type === 'stream_session' ? 'Stream Session VIP' : 'Temporary VIP'; }
function normalizeEntitlement(input = {}) {
  const vipType = input.vipType === undefined ? 'temporary' : String(input.vipType).trim().toLowerCase();
  if (!['temporary', 'permanent', 'stream_session'].includes(vipType)) throw problem('VIP type must be Temporary VIP, Permanent VIP, or Stream Session VIP.');
  return vipType !== 'temporary'
    ? { vipType, durationAmount: null, durationUnit: null, durationSeconds: null }
    : { vipType, ...normalizeDuration(input) };
}
function normalizeReward(input = {}, current = {}) {
  const merged = { ...current, ...input };
  const title = String(merged.title || '').trim();
  const prompt = String(merged.prompt || '').trim();
  if (!title || title.length > 45) throw problem('Reward title must contain 1–45 characters.');
  if (prompt.length > 200) throw problem('Reward description must be at most 200 characters.');
  for (const field of ['enabled', 'paused', 'maxRedemptionsEnabled']) {
    if (Object.hasOwn(input, field) && typeof input[field] !== 'boolean') throw problem(`${field} must be true or false.`);
  }
  const responseMode = input.responseMode ?? current.responseMode ?? (Object.keys(current).length ? 'override' : 'inherit');
  if (!['inherit', 'override'].includes(responseMode)) throw problem('Choose shared responses or a reward response override.');
  return { title, prompt, cost: integer(merged.cost, 'Channel Point cost', 1, 1000000000),
    ...normalizeEntitlement(merged), enabled: merged.enabled !== false, paused: merged.paused === true,
    responseMode,
    responses: normalizeVipResponses(input.responses === undefined ? {} : input.responses,
      current.responses || (Object.keys(current).length ? LEGACY_RESPONSES : DEFAULT_VIP_RESPONSES)),
    globalCooldownSeconds: integer(merged.globalCooldownSeconds ?? 0, 'Reward cooldown', 0, 604800),
    maxRedemptionsEnabled: merged.maxRedemptionsEnabled === true,
    maxRedemptions: integer(merged.maxRedemptions ?? 10, 'Maximum redemptions', 1, 1000000000),
    maxPerStream: integer(input.maxPerStream ?? (vipTypeOf(merged) === 'stream_session' && vipTypeOf(current) !== 'stream_session' ? 1 : merged.maxPerStream ?? 0), 'Per-stream limit', 0, 1000000000),
    maxPerUserPerStream: integer(merged.maxPerUserPerStream ?? 0, 'Per-viewer limit', 0, 1000000000) };
}
function normalizeSettings(input = {}, current = {}) {
  const reconnectGraceMinutes = Object.hasOwn(input, 'reconnectGraceMinutes') ? input.reconnectGraceMinutes : current.reconnectGraceMinutes ?? 5;
  if (typeof reconnectGraceMinutes !== 'number' || !Number.isInteger(reconnectGraceMinutes) || reconnectGraceMinutes < 0 || reconnectGraceMinutes > 60) {
    throw problem('Reconnect grace must be a whole number from 0 to 60 minutes.');
  }
  return { reconnectGraceMinutes, responses: normalizeVipResponses(input.responses === undefined ? {} : input.responses, current.responses || DEFAULT_VIP_RESPONSES) };
}
function effectiveRewardResponses(reward, settings) {
  const global = normalizeSettings({}, settings).responses;
  const mode = reward?.responseMode || (reward ? 'override' : 'inherit');
  const selected = mode === 'inherit' ? global : normalizeVipResponses(reward?.responses || {}, LEGACY_RESPONSES);
  return { ...selected, enabled: global.enabled === true && selected.enabled === true };
}
function rewardBody(config) {
  return { title: config.title, prompt: config.prompt, cost: config.cost,
    is_enabled: config.enabled, is_paused: config.paused, is_user_input_required: false,
    // Never auto-fulfill at redemption: points must remain refundable until VIP
    // assignment and its durable expiry have both been confirmed.
    should_redemptions_skip_request_queue: false,
    is_global_cooldown_enabled: config.globalCooldownSeconds > 0,
    ...(config.globalCooldownSeconds > 0 ? { global_cooldown_seconds: config.globalCooldownSeconds } : {}),
    // Stream-session quotas count confirmed grants, not Twitch redemption
    // attempts, so a refunded ineligible viewer cannot consume the winner slot.
    is_max_per_stream_enabled: config.vipType !== 'stream_session' && config.maxPerStream > 0,
    ...(config.vipType !== 'stream_session' && config.maxPerStream > 0 ? { max_per_stream: config.maxPerStream } : {}),
    is_max_per_user_per_stream_enabled: config.maxPerUserPerStream > 0,
    ...(config.maxPerUserPerStream > 0 ? { max_per_user_per_stream: config.maxPerUserPerStream } : {}) };
}
function durationHistory(current, next, effectiveAt) {
  const history = Array.isArray(current?.durationHistory) && current.durationHistory.length
    ? [...current.durationHistory]
    : [{ effectiveAt: new Date(0), ...normalizeEntitlement(current || next), maxPerStream: (current || next).maxPerStream ?? 0 }];
  if (current && (vipTypeOf(current) !== next.vipType || Number(current.durationSeconds) !== Number(next.durationSeconds))) {
    history.push({ effectiveAt: new Date(effectiveAt), ...normalizeEntitlement(next), maxPerStream: next.maxPerStream ?? 0 });
  }
  return history;
}
function durationAtRedemption(reward, redeemedAt) {
  const time = finiteTime(redeemedAt);
  const history = Array.isArray(reward.durationHistory) ? reward.durationHistory : [];
  let result = reward;
  for (const version of history) {
    if (finiteTime(version.effectiveAt) <= time) result = version;
  }
  return { ...normalizeEntitlement(result), ...(vipTypeOf(result) === 'stream_session'
    ? { sessionQuotaLimit: Number(result.maxPerStream ?? reward.maxPerStream ?? 1) } : {}) };
}

module.exports = { DURATION_UNITS, MAX_DURATION_SECONDS, VERIFICATION_MAX_AGE_MS, NOTICE_LIFETIME_MS, FIRST_COLLECTION_MS,
  LEGACY_RESPONSES, WORK_STATES, BLOCKING_STATES, TERMINAL_STATES, finiteTime, isPointsRedemption, problem, vipTypeOf, vipLabel,
  normalizeDuration, normalizeEntitlement, normalizeReward, normalizeSettings, effectiveRewardResponses, rewardBody, durationHistory, durationAtRedemption };
