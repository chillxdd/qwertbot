'use strict';

const context = require('./reliability/context');
const delivery = require('./reliability/delivery');
const { createRateGate } = require('./reliability/rateGate');
const { isPlainNoticeText } = require('./vipResponseText');
const { CHAT_RATE_LIMIT, CHAT_RATE_WINDOW_MS, vipNoticeRateKey, notSent, createVipNoticeDelivery } = require('./vipNoticeDelivery');

const OUTCOMES = new Set(['success', 'alreadyTemporary', 'alreadyPermanent', 'alreadySession', 'failed', 'review', 'refundPending']);
const normalizeChannel = (value) => String(value || '').trim().replace(/^#/, '').toLowerCase();

// VIP replies have their own durable keys and must not inherit the recap
// inbox's stream lifetime or its event-message delivery scope.
function createVipResponseSender({ channelName, getBroadcasterId, sendMessage,
  deliveryService = delivery, operationContext = context, rateGate } = {}) {
  const channel = normalizeChannel(channelName);
  if (!channel || typeof getBroadcasterId !== 'function' || typeof sendMessage !== 'function') {
    throw new Error('VIP response sender requires a channel, broadcaster identity, and chat sender.');
  }
  // This uses a separate counter from Gemini; it does not call a model. A
  // nonblocking reservation lets the notice worker retry without holding up VIP
  // assignment, refunds, or expiry while waiting for a chat slot.
  const gate = rateGate || createRateGate({ key: vipNoticeRateKey(channel), limit: CHAT_RATE_LIMIT, windowMs: CHAT_RATE_WINDOW_MS });

  function payloadFor(notice = {}) {
    const payload = {
      key: notice.key, channelName: normalizeChannel(notice.channelName), broadcasterId: String(notice.broadcasterId || ''),
      redemptionId: String(notice.redemptionId || ''), outcome: notice.outcome, text: notice.text
    };
    if (payload.channelName !== channel || !/^\d+$/.test(payload.broadcasterId) ||
      !payload.redemptionId || payload.redemptionId.length > 200 || !OUTCOMES.has(payload.outcome)) {
      throw notSent('The VIP response does not match this channel or redemption.');
    }
    if (payload.key !== `vip-response:${channel}:${payload.broadcasterId}:${payload.redemptionId}:${payload.outcome}`) {
      throw notSent('The VIP response delivery key does not match its recorded outcome.');
    }
    if (!isPlainNoticeText(payload.text)) {
      throw notSent('VIP responses must be plain chat text containing 1–500 characters.');
    }
    return payload;
  }

  const sendResponseNotice = createVipNoticeDelivery({ getBroadcasterId, sendMessage, deliveryService, operationContext, gate,
    payloadFor, kind: 'vip_response', targetError: 'The connected broadcaster changed. This VIP response was not sent.',
    pacingError: 'VIP chat response is waiting for a chat slot.',
    obsoleteError: 'This VIP response is no longer current and was not sent.' });

  async function getResponseNoticeStatus(key) {
    if (typeof key !== 'string' || !key.startsWith(`vip-response:${channel}:`)) {
      throw notSent('The VIP response delivery key belongs to another channel.');
    }
    return deliveryService.get(key);
  }

  return { sendResponseNotice, getResponseNoticeStatus };
}

module.exports = { createVipResponseSender };
