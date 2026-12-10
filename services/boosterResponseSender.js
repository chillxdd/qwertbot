'use strict';

const context = require('./reliability/context');
const delivery = require('./reliability/delivery');
const { createRateGate } = require('./reliability/rateGate');
const { isVipResponseCommand } = require('./vipResponses');
const notSent = (message, extra = {}) => Object.assign(new Error(message), { deliveryState: 'NOT_SENT', retryable: false, ...extra });

function createBoosterResponseSender({ channelName, getBroadcasterId, sendMessage,
  deliveryService = delivery, operationContext = context, rateGate } = {}) {
  const channel = String(channelName || '').replace(/^#/, '').toLowerCase();
  if (!/^[a-z0-9_]{1,25}$/.test(channel) || typeof getBroadcasterId !== 'function' || typeof sendMessage !== 'function') {
    throw new Error('Booster response sender needs a channel, broadcaster identity, and chat sender.');
  }
  // Share the existing VIP response budget, including its spacing and backoff.
  const gate = rateGate || createRateGate({ key: `qwertbot-vip-responses:${channel}`, limit: 15, windowMs: 60000 });
  function payloadFor(notice = {}) {
    const { transitionId, broadcasterId, outcome, text, key } = notice;
    if (typeof transitionId !== 'string' || !/^[A-Za-z0-9:_-]{1,300}$/.test(transitionId) ||
      typeof broadcasterId !== 'string' || !/^\d{1,25}$/.test(broadcasterId) ||
      notice.channelName !== channel || !['granted', 'removed'].includes(outcome) ||
      key !== `booster-response:${channel}:${broadcasterId}:${transitionId}`) {
      throw notSent('The Booster response does not match this channel or confirmed action.');
    }
    if (typeof text !== 'string' || !text.trim() || Array.from(text).length > 500 ||
      /[\u0000-\u001f\u007f]/u.test(text) || isVipResponseCommand(text.trim())) {
      throw notSent('Booster responses must be plain chat text containing 1–500 characters.');
    }
    return { transitionId, broadcasterId, outcome, text, key, channelName: channel };
  }
  async function target(payload) {
    try {
      await operationContext.assertOperation();
      if (String(await getBroadcasterId() || '') !== payload.broadcasterId) throw notSent('The connected broadcaster changed.');
    } catch (error) { error.deliveryState ||= 'NOT_SENT'; throw error; }
  }
  async function sendResponseNotice(notice) {
    const payload = payloadFor(notice);
    return operationContext.runOperation(async () => {
      await target(payload);
      return deliveryService.deliver({ key: payload.key, kind: 'booster_vip_response', payload: { ...payload, message: payload.text },
        send: async (saved) => {
          const frozen = payloadFor(saved);
          await target(frozen);
          try {
            if (!await gate.tryReserve(4000)) throw notSent('Booster response is waiting for a chat slot.', { retryable: true, retryAfterMs: 4000 });
            if (typeof notice.beforeSend !== 'function' || !await notice.beforeSend()) {
              throw notSent('The Booster response is no longer current.', { noticeObsolete: true });
            }
            await operationContext.assertOperation();
          } catch (error) { error.deliveryState ||= 'NOT_SENT'; throw error; }
          try { return await sendMessage(channel, frozen.text); }
          catch (error) {
            if (Number(error.status) === 429) {
              error.retryAfterMs = Math.max(30000, Number(error.retryAfterMs) || 0);
              try { await gate.backoff?.(error.retryAfterMs); } catch (_) { /* Keep delivery evidence. */ }
            }
            throw error;
          }
        }
      });
    }, { deliveryScope: null, recoveryScope: null });
  }
  async function getResponseNoticeStatus(key) {
    if (typeof key !== 'string' || !key.startsWith(`booster-response:${channel}:`)) throw notSent('Booster response belongs to another channel.');
    return deliveryService.get(key);
  }
  return { sendResponseNotice, getResponseNoticeStatus };
}

module.exports = { createBoosterResponseSender };
