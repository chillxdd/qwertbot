'use strict';

// Both VIP notice senders use the same pacing/backoff and durable delivery
// sequence. Keep the caller's identity validator, key namespace, and freshness
// policy separate: redemption notices permit an optional proof, Booster notices
// require one. Never transform the frozen message after the delivery claim.
const CHAT_RATE_LIMIT = 15;
const CHAT_RATE_WINDOW_MS = 60000;
const CHAT_SPACING_MS = 4000;
const CHAT_MIN_BACKOFF_MS = 30000;
const vipNoticeRateKey = (channel) => `qwertbot-vip-responses:${channel}`;
function notSent(message, extra = {}) {
  return Object.assign(new Error(message), { deliveryState: 'NOT_SENT', retryable: false, ...extra });
}

function createVipNoticeDelivery({ getBroadcasterId, sendMessage, deliveryService, operationContext, gate,
  payloadFor, kind, requireBeforeSend = false, targetError, pacingError, obsoleteError }) {
  async function assertTarget(payload) {
    try {
      await operationContext.assertOperation();
      if (String(await getBroadcasterId() || '') !== payload.broadcasterId) throw notSent(targetError);
    } catch (err) {
      // Failure before a chat request exists is known unsent.
      if (!err.deliveryState) err.deliveryState = 'NOT_SENT';
      throw err;
    }
  }
  async function sendResponseNotice(notice) {
    const payload = payloadFor(notice);
    return operationContext.runOperation(async () => {
      await assertTarget(payload);
      return deliveryService.deliver({ key: payload.key, kind, payload: { ...payload, message: payload.text },
        send: async (saved) => {
          const frozen = payloadFor(saved);
          await assertTarget(frozen);
          try {
            if (!await gate.tryReserve(CHAT_SPACING_MS)) {
              throw notSent(pacingError, { retryable: true, retryAfterMs: CHAT_SPACING_MS });
            }
            const hasProof = typeof notice.beforeSend === 'function';
            if (hasProof ? !await notice.beforeSend() : requireBeforeSend) {
              throw notSent(obsoleteError, { noticeObsolete: true });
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
              const delay = Math.max(CHAT_MIN_BACKOFF_MS, Number(err.retryAfterMs) || 0);
              err.retryAfterMs = delay;
              try { await gate.backoff?.(delay); } catch (_) { /* Preserve actual delivery evidence. */ }
            }
            throw err;
          }
        }
      });
    }, { deliveryScope: null, recoveryScope: null });
  }
  return sendResponseNotice;
}
module.exports = { CHAT_RATE_LIMIT, CHAT_RATE_WINDOW_MS, vipNoticeRateKey, notSent, createVipNoticeDelivery };
