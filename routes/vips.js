'use strict';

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
        if (resultKey === 'state') res.setHeader?.('Cache-Control', 'no-store');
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

  const body = (req) => req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const duration = (req) => ({ durationAmount: body(req).durationAmount, durationUnit: body(req).durationUnit });
  app.get('/vips/state', requireModSession, handler((manager) => manager.getState(), 'state'));
  app.post('/vips/rewards', requireModSession, handler((manager, req) => manager.createReward(body(req)), 'reward'));
  app.patch('/vips/rewards/:rewardId', requireModSession,
    handler((manager, req) => manager.updateReward(String(req.params.rewardId || ''), body(req)), 'reward'));
  app.post('/vips/grants', requireModSession,
    handler((manager, req) => manager.grant({ username: body(req).username, ...duration(req) }), 'grant'));
  app.post('/vips/grants/:userId/extend', requireModSession,
    handler((manager, req) => manager.extend(String(req.params.userId || ''), duration(req)), 'grant'));
  app.post('/vips/grants/:userId/revoke', requireModSession,
    handler((manager, req) => manager.revoke(String(req.params.userId || '')), 'grant'));
  app.post('/vips/grants/:userId/permanent', requireModSession,
    handler((manager, req) => manager.makePermanent(String(req.params.userId || '')), 'grant'));
  app.post('/vips/redemptions/:redemptionId/retry', requireModSession,
    handler((manager, req) => manager.retryRedemption(String(req.params.redemptionId || '')), 'redemption'));
  app.post('/vips/redemptions/:redemptionId/reject', requireModSession,
    handler((manager, req) => manager.rejectRedemption(String(req.params.redemptionId || '')), 'redemption'));
}

module.exports = { registerVipRoutes };
