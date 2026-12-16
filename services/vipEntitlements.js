'use strict';

const BOOSTER_OBSERVATION_MAX_AGE_MS = 10 * 60000;
const RETIRED_BOOSTER_REASONS = new Set(['account_unlinked', 'guild_changed', 'feature_disabled', 'configuration_changed']);
const time = (value) => value == null ? 0 : new Date(value).getTime();
function invalid(message) { return Object.assign(new Error(message), { status: 400, deliveryState: 'NOT_SENT' }); }
function normalizeBoosterObservation(input, now) {
  if (!input || typeof input !== 'object') throw invalid('A verified Booster VIP observation is required.');
  const sourceId = String(input.sourceId || '');
  const guildId = String(input.guildId || '');
  const discordUserId = String(input.discordUserId || '');
  const twitchUserId = String(input.twitchUserId || '');
  if (!/^[A-Za-z0-9:_-]{1,250}$/.test(sourceId)) throw invalid('Invalid Booster VIP source ID.');
  if (!/^\d{16,22}$/.test(guildId) || !/^\d{16,22}$/.test(discordUserId) || !/^\d{1,25}$/.test(twitchUserId)) throw invalid('Booster VIP needs stable Discord server, Discord user, and Twitch user IDs.');
  if (typeof input.eligible !== 'boolean') throw invalid('Booster status must be explicitly confirmed active or inactive.');
  const observedAt = time(input.observedAt);
  if (!Number.isFinite(observedAt) || observedAt <= 0 || observedAt > now + 30000) throw invalid('A valid Booster verification timestamp is required.');
  const removalGraceMinutes = input.removalGraceMinutes ?? 5;
  if (typeof removalGraceMinutes !== 'number' || !Number.isInteger(removalGraceMinutes) || removalGraceMinutes < 0 || removalGraceMinutes > 60) throw invalid('Booster removal grace must be a whole number from 0 to 60 minutes.');
  const reason = String(input.reason || (input.eligible ? 'booster_active' : 'booster_inactive')).slice(0, 300);
  const retired = input.retired === true || RETIRED_BOOSTER_REASONS.has(reason);
  if (retired && input.eligible) throw invalid('A retired Booster VIP source cannot be active.');
  return { sourceId, guildId, discordUserId, twitchUserId, username: String(input.username || '').replace(/^@/, '').toLowerCase().slice(0, 25),
    displayName: String(input.displayName || input.username || '').slice(0, 100), eligible: input.eligible,
    observedAt: new Date(observedAt), removalGraceMinutes, reason, retired };
}
function applyBoosterObservation(current, next) {
  if (current) {
    for (const key of ['guildId', 'discordUserId', 'twitchUserId']) if (current[key] !== next[key]) throw invalid('A Booster VIP source cannot change its linked account identity.');
    if (current.retired || (!next.retired && time(next.observedAt) <= time(current.observedAt))) return { changed: false, source: current };
    if (next.retired && time(next.observedAt) < time(current.observedAt)) next = { ...next, observedAt: current.observedAt };
  }
  const everEligible = Boolean(current?.everEligible || next.eligible);
  let removalAt = null;
  if (!next.eligible && everEligible) removalAt = current && !current.eligible && current.removalAt && next.removalGraceMinutes > 0
    ? current.removalAt : new Date(time(next.observedAt) + next.removalGraceMinutes * 60000);
  return { changed: true, source: { ...next, everEligible,
    firstEligibleAt: current?.firstEligibleAt || (next.eligible ? next.observedAt : null),
    removalAt, retired: Boolean(next.retired || current?.retired) } };
}
function boosterSourceActive(source, now) { return source?.eligible === true || Boolean(source?.everEligible && time(source.removalAt) > now); }
function boosterSourceFreshForGrant(source, now) {
  return source?.eligible === true && !source.retired && now - time(source.observedAt) <= BOOSTER_OBSERVATION_MAX_AGE_MS;
}

module.exports = { normalizeBoosterObservation, applyBoosterObservation, boosterSourceActive, boosterSourceFreshForGrant,
  BOOSTER_OBSERVATION_MAX_AGE_MS, RETIRED_BOOSTER_REASONS };
