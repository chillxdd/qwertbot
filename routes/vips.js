'use strict';

const { validateVipResponsePatch, validateVipResponseMode } = require('../services/vipResponses');

// These are WebUI controls only. No equivalent chat command is registered.
function registerVipRoutes(app, { requireModSession, getDatabaseConnected, getVipManager }) {
  const unavailable = (res) => res.status(503).json({ success: false,
    error: 'VIP management requires an active bot and a connected MongoDB database.' });

  function handler(action, resultKey) {
    return async (req, res) => {
      const manager = typeof getVipManager === 'function' ? getVipManager() : null;
      if (!getDatabaseConnected() || !manager) return unavailable(res);
      try {
        const result = await action(manager, req);
        if (resultKey === 'state' || resultKey === 'settings') res.setHeader?.('Cache-Control', 'no-store');
        return res.json({ success: true, [resultKey]: result ?? null });
      } catch (error) {
        const requestedStatus = Number(error.status || error.httpStatus);
        const status = requestedStatus >= 400 && requestedStatus <= 599 ? requestedStatus
          : error.cancelled ? 503 : 400;
        return res.status(status).json({ success: false,
          error: error.message || 'The VIP action could not be completed.',
          code: error.code || 'VIP_ACTION_FAILED', retryable: error.retryable === true,
          retryAfterMs: Math.max(0, Number(error.retryAfterMs) || 0),
          reauthorizationRequired: error.reauthorizationRequired === true,
          outcomeUnknown: error.outcomeUnknown === true || error.deliveryState === 'UNKNOWN'
        });
      }
    };
  }

  function invalid(message) {
    return Object.assign(new Error(message), { status: 400, code: 'VIP_VALIDATION_ERROR', deliveryState: 'NOT_SENT' });
  }
  function body(req) {
    if (req.body === undefined) return {};
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw invalid('The request body must be a JSON object.');
    return req.body;
  }
  function parameter(req, name, numeric = false) {
    const value = req.params?.[name];
    if (typeof value !== 'string' || !(numeric ? /^\d{1,25}$/ : /^[A-Za-z0-9_-]{1,200}$/).test(value)) {
      throw invalid(`A valid ${name === 'userId' ? 'viewer' : name === 'rewardId' ? 'reward' : 'redemption'} ID is required.`);
    }
    return value;
  }
  function pick(input, fields) {
    return Object.fromEntries(fields.filter((field) => Object.hasOwn(input, field)).map((field) => [field, input[field]]));
  }
  function vipType(input) {
    if (Object.hasOwn(input, 'vipType') && !['temporary', 'permanent', 'stream_session'].includes(input.vipType)) {
      throw invalid('VIP type must be temporary, permanent, or stream_session.');
    }
    return Object.hasOwn(input, 'vipType') ? { vipType: input.vipType } : {};
  }
  function rewardInput(req) {
    const input = body(req);
    return { ...pick(input, ['title', 'prompt', 'cost', 'durationAmount', 'durationUnit',
      'enabled', 'paused', 'globalCooldownSeconds', 'maxRedemptionsEnabled', 'maxRedemptions', 'maxPerStream', 'maxPerUserPerStream']), ...vipType(input),
      ...(Object.hasOwn(input, 'responseMode') ? { responseMode: validateVipResponseMode(input.responseMode) } : {}),
      ...(Object.hasOwn(input, 'responses') ? { responses: validateVipResponsePatch(input.responses) } : {}) };
  }
  function settingsInput(req) {
    const input = body(req);
    const result = {};
    if (Object.hasOwn(input, 'reconnectGraceMinutes')) {
      if (!Number.isInteger(input.reconnectGraceMinutes) || input.reconnectGraceMinutes < 0 || input.reconnectGraceMinutes > 60) {
        throw invalid('Stream reconnect grace must be a whole number of minutes from 0 to 60.');
      }
      result.reconnectGraceMinutes = input.reconnectGraceMinutes;
    }
    if (Object.hasOwn(input, 'responses')) result.responses = validateVipResponsePatch(input.responses);
    return result;
  }
  const duration = (req) => pick(body(req), ['durationAmount', 'durationUnit']);
  function grantInput(req) {
    const input = body(req);
    return { username: input.username, ...vipType(input),
      ...(['permanent', 'stream_session'].includes(input.vipType) ? {} : pick(input, ['durationAmount', 'durationUnit'])) };
  }
  function confirmation(req) {
    const input = body(req);
    if (input.confirmed !== true) throw invalid('Explicit confirmation is required before adopting this VIP assignment.');
    if (typeof input.verificationId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(input.verificationId)) {
      throw invalid('Verify this redemption before confirming its VIP assignment.');
    }
    // The service rechecks this evidence against the exact receipt and current
    // Twitch state. A caller cannot supply their own user, type, expiry or actor.
    return { confirmed: true, verificationId: input.verificationId };
  }
  app.get('/vips/state', requireModSession, handler((manager) => manager.getState(), 'state'));
  app.get('/vips/settings', requireModSession, handler((manager) => manager.getSettings(), 'settings'));
  app.patch('/vips/settings', requireModSession, handler((manager, req) => manager.updateSettings(settingsInput(req)), 'settings'));
  app.post('/vips/rewards', requireModSession, handler((manager, req) => manager.createReward(rewardInput(req)), 'reward'));
  app.patch('/vips/rewards/:rewardId', requireModSession,
    handler((manager, req) => manager.updateReward(parameter(req, 'rewardId'), rewardInput(req)), 'reward'));
  app.post('/vips/grants', requireModSession,
    handler((manager, req) => manager.grant(grantInput(req)), 'grant'));
  app.post('/vips/grants/:userId/extend', requireModSession,
    handler((manager, req) => manager.extend(parameter(req, 'userId', true), duration(req)), 'grant'));
  app.post('/vips/grants/:userId/revoke', requireModSession,
    handler((manager, req) => manager.revoke(parameter(req, 'userId', true)), 'grant'));
  app.post('/vips/grants/:userId/permanent', requireModSession,
    handler((manager, req) => manager.makePermanent(parameter(req, 'userId', true)), 'grant'));
  app.post('/vips/redemptions/:redemptionId/retry', requireModSession,
    handler((manager, req) => manager.retryRedemption(parameter(req, 'redemptionId')), 'redemption'));
  app.post('/vips/redemptions/:redemptionId/reject', requireModSession,
    handler((manager, req) => manager.rejectRedemption(parameter(req, 'redemptionId')), 'redemption'));
  app.post('/vips/redemptions/:redemptionId/verify', requireModSession,
    handler((manager, req) => manager.verifyRedemption(parameter(req, 'redemptionId')), 'redemption'));
  app.post('/vips/redemptions/:redemptionId/confirm', requireModSession,
    handler((manager, req) => manager.confirmRedemption(parameter(req, 'redemptionId'), confirmation(req),
      { actor: 'authenticated_webui' }), 'redemption'));
}

module.exports = { registerVipRoutes };
