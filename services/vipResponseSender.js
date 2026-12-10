'use strict';

const context = require('./reliability/context');
const delivery = require('./reliability/delivery');
const { createRateGate } = require('./reliability/rateGate');
const { isVipResponseCommand } = require('./vipResponses');

const OUTCOMES = new Set(['success', 'alreadyTemporary', 'alreadyPermanent', 'alreadySession', 'failed', 'review', 'refundPending']);
const normalizeChannel = (value) => String(value || '').trim().replace(/^#/, '').toLowerCase();

function notSent(message, extra = {}) {
  return Object.assign(new Error(message), { deliveryState: 'NOT_SENT', retryable: false, ...extra });
}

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
  const gate = rateGate || createRateGate({ key: `qwertbot-vip-responses:${channel}`, limit: 15, windowMs: 60000 });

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
    if (typeof payload.text !== 'string' || !payload.text.trim() || Array.from(payload.text).length > 500 ||
      /[\u0000-\u001f\u007f]/u.test(payload.text) || isVipResponseCommand(payload.text.trim())) {
      throw notSent('VIP responses must be plain chat text containing 1–500 characters.');
    }
    return payload;
  }

  async function assertTarget(payload) {
    try {
      await operationContext.assertOperation();
      if (String(await getBroadcasterId() || '') !== payload.broadcasterId) {
        throw notSent('The connected broadcaster changed. This VIP response was not sent.');
      }
    } catch (err) {
      // These checks happen before a chat request exists.
      if (!err.deliveryState) err.deliveryState = 'NOT_SENT';
      throw err;
    }
  }

  async function sendResponseNotice(notice) {
    const payload = payloadFor(notice);
    return operationContext.runOperation(async () => {
      await assertTarget(payload);
      return deliveryService.deliver({ key: payload.key, kind: 'vip_response', payload: { ...payload, message: payload.text },
        send: async (saved) => {
          const frozen = payloadFor(saved);
          await assertTarget(frozen);
          try {
            if (!await gate.tryReserve(4000)) {
              throw notSent('VIP chat response is waiting for a chat slot.', { retryable: true, retryAfterMs: 4000 });
            }
            if (typeof notice.beforeSend === 'function' && !await notice.beforeSend()) {
              throw notSent('This VIP response is no longer current and was not sent.', { noticeObsolete: true });
            }
            await operationContext.assertOperation();
          } catch (err) {
            if (!err.deliveryState) err.deliveryState = 'NOT_SENT';
            throw err;
          }
          try {
            return await sendMessage(frozen.channelName, frozen.text);
          } catch (err) {
            if (Number(err?.status) === 429) {
              const delay = Math.max(30000, Number(err.retryAfterMs) || 0);
              err.retryAfterMs = delay;
              try { await gate.backoff?.(delay); } catch (_) { /* Preserve the actual delivery outcome. */ }
            }
            throw err;
          }
        }
      });
    }, { deliveryScope: null, recoveryScope: null });
  }

  async function getResponseNoticeStatus(key) {
    if (typeof key !== 'string' || !key.startsWith(`vip-response:${channel}:`)) {
      throw notSent('The VIP response delivery key belongs to another channel.');
    }
    return deliveryService.get(key);
  }

  return { sendResponseNotice, getResponseNoticeStatus };
}

module.exports = { createVipResponseSender };
