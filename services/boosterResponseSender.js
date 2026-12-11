'use strict';

const context = require('./reliability/context');
const delivery = require('./reliability/delivery');
const { createRateGate } = require('./reliability/rateGate');
const { isPlainNoticeText } = require('./vipResponseText');
const { CHAT_RATE_LIMIT, CHAT_RATE_WINDOW_MS, vipNoticeRateKey, notSent, createVipNoticeDelivery } = require('./vipNoticeDelivery');

function createBoosterResponseSender({ channelName, getBroadcasterId, sendMessage,
  deliveryService = delivery, operationContext = context, rateGate } = {}) {
  const channel = String(channelName || '').replace(/^#/, '').toLowerCase();
  if (!/^[a-z0-9_]{1,25}$/.test(channel) || typeof getBroadcasterId !== 'function' || typeof sendMessage !== 'function') {
    throw new Error('Booster response sender needs a channel, broadcaster identity, and chat sender.');
  }
  // Share the existing VIP response budget, including its spacing and backoff.
  const gate = rateGate || createRateGate({ key: vipNoticeRateKey(channel), limit: CHAT_RATE_LIMIT, windowMs: CHAT_RATE_WINDOW_MS });
  function payloadFor(notice = {}) {
    const { transitionId, broadcasterId, outcome, text, key } = notice;
    if (typeof transitionId !== 'string' || !/^[A-Za-z0-9:_-]{1,300}$/.test(transitionId) ||
      typeof broadcasterId !== 'string' || !/^\d{1,25}$/.test(broadcasterId) ||
      notice.channelName !== channel || !['granted', 'removed'].includes(outcome) ||
      key !== `booster-response:${channel}:${broadcasterId}:${transitionId}`) {
      throw notSent('The Booster response does not match this channel or confirmed action.');
    }
    if (!isPlainNoticeText(text)) {
      throw notSent('Booster responses must be plain chat text containing 1–500 characters.');
    }
    return { transitionId, broadcasterId, outcome, text, key, channelName: channel };
  }
  const sendResponseNotice = createVipNoticeDelivery({ getBroadcasterId, sendMessage, deliveryService, operationContext, gate,
    payloadFor, kind: 'booster_vip_response', requireBeforeSend: true, targetError: 'The connected broadcaster changed.',
    pacingError: 'Booster response is waiting for a chat slot.', obsoleteError: 'The Booster response is no longer current.' });
  async function getResponseNoticeStatus(key) {
    if (typeof key !== 'string' || !key.startsWith(`booster-response:${channel}:`)) throw notSent('Booster response belongs to another channel.');
    return deliveryService.get(key);
  }
  return { sendResponseNotice, getResponseNoticeStatus };
}

module.exports = { createBoosterResponseSender };
