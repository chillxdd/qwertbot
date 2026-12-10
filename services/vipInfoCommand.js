'use strict';

const { createRateGate } = require('./reliability/rateGate');
const context = require('./reliability/context');
const { isSharedChatGuest, sharedChatOriginFromTwitchTags } = require('./sourceRecords');
const { createOwnResponseTracker } = require('../shared/ownResponseTracker');
const {
  DEFAULT_VIP_INFO_RESPONSES, buildVipInfoVariables, vipInfoResponseVariant,
  renderVipInfoResponse, finalizeVipInfoMessage
} = require('./vipInfoResponses');

const VIP_INFO_COOLDOWN_MS = 5000;

function normalizeChannelName(value) {
  return String(value || '').replace(/^#/u, '').trim().toLowerCase();
}

function createVipInfoCommandManager({
  channelName, getVipManager, sendMessage, getNativeCommandResponse = null,
  rateGate = null, operationContext = context, now = () => Date.now(), logger = console
} = {}) {
  const normalizedChannel = normalizeChannelName(channelName);
  const gate = rateGate || createRateGate({
    key: `qwertbot-vipinfo:${normalizedChannel}`, limit: 1, windowMs: VIP_INFO_COOLDOWN_MS
  });
  const ownResponses = createOwnResponseTracker({ now });
  let inFlight = false;
  let nextAllowedAt = 0;

  async function handleMessage({ channel, rawMessage, displayName, tags = {}, systemInvocation = false } = {}) {
    const token = String(rawMessage || '').trim().split(/\s+/u)[0].toLowerCase();
    if (token !== '!vipinfo') return { matched: false };
    const base = { matched: true, responded: false, executed: false, excludeProfileBehavior: true };
    if (!normalizedChannel || normalizeChannelName(channel) !== normalizedChannel) {
      return { ...base, reason: 'wrong_channel' };
    }
    const origin = sharedChatOriginFromTwitchTags(tags);
    const unverifiedOrigin = origin.active && (origin.sourceRoomId || origin.sourceBroadcasterUserId) && !origin.destinationRoomId;
    if (systemInvocation || isSharedChatGuest({ tags }) || unverifiedOrigin) {
      return { ...base, reason: systemInvocation ? 'system_invocation' : 'shared_chat_guest' };
    }
    // The mutable name is only for the mention. Arguments are never treated as
    // another target: a genuine viewer can query only their own Twitch user ID.
    const userId = typeof tags['user-id'] === 'string' ? tags['user-id'].trim() : '';
    if (!/^[1-9][0-9]{0,24}$/u.test(userId)) return { ...base, reason: 'missing_identity' };
    if (typeof sendMessage !== 'function') return { ...base, reason: 'native_command_unavailable' };
    // Suppress hot spam in memory, and coordinate actual admissions across
    // workers/restarts in the existing durable rate gate. No wait queue or
    // moderator/alias exemption is used for this command.
    if (inFlight || now() < nextAllowedAt) return { ...base, reason: 'cooldown' };
    inFlight = true;
    try {
      try {
        await operationContext.assertOperation();
        if (!await gate.tryReserve(VIP_INFO_COOLDOWN_MS)) return { ...base, reason: 'cooldown' };
        nextAllowedAt = now() + VIP_INFO_COOLDOWN_MS;
      } catch (err) {
        nextAllowedAt = now() + VIP_INFO_COOLDOWN_MS;
        logger.warn?.('[VIP Info] Command admission unavailable:', err?.code || (err?.cancelled ? 'cancelled' : 'storage_or_runtime_unavailable'));
        return { ...base, reason: 'cooldown_unavailable' };
      }
      let info = null;
      try {
        const manager = typeof getVipManager === 'function' ? await getVipManager() : null;
        if (typeof manager?.getViewerVipInfo === 'function') info = await manager.getViewerVipInfo(userId);
      } catch (err) {
        logger.warn?.('[VIP Info] Could not confirm viewer VIP status:', err?.code || 'provider_unavailable');
      }
      // Guard the contract as well as the provider's network/database errors.
      // A result accidentally bound to another account must not be published.
      if (info?.userId != null && String(info.userId) !== userId) info = null;
      const variant = vipInfoResponseVariant(info);
      const variables = buildVipInfoVariables(info, { user: tags.username || displayName });
      let message;
      if (typeof getNativeCommandResponse === 'function') {
        try { message = await getNativeCommandResponse('vipinfo', variant, variables); }
        catch (err) {
          logger.warn?.('[VIP Info] Response settings unavailable; keeping silent:', err?.code || 'settings_unavailable');
          return { ...base, reason: 'response_settings_unavailable', variant };
        }
        if (typeof message !== 'string') return { ...base, reason: 'response_settings_unavailable', variant };
      }
      // Undefined is unavailable configuration; an explicit blank is a mute.
      if (message == null) message = renderVipInfoResponse(DEFAULT_VIP_INFO_RESPONSES[variant], variables);
      message = finalizeVipInfoMessage(message);
      if (!message) return { ...base, executed: true, reason: 'empty_response', variant };
      await operationContext.assertOperation();
      ownResponses.note(message);
      const sent = await sendMessage(normalizedChannel, message);
      return { ...base, responded: true, executed: true, reason: variant === 'unavailable' ? 'unavailable' : 'success',
        variant, message, sendMethod: sent?.method || 'native' };
    } catch (err) {
      logger.warn?.('[VIP Info] Response was not confirmed:', err?.code || (err?.cancelled ? 'cancelled' : 'send_unconfirmed'));
      // Never retry a chat send or bypass the reserved slot after a timeout.
      return { ...base, reason: 'native_command_error' };
    } finally { inFlight = false; }
  }

  return { handleMessage, consumeOwnResponse: ownResponses.consume };
}

module.exports = { VIP_INFO_COOLDOWN_MS, createVipInfoCommandManager };
