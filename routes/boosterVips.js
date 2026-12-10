'use strict';

function registerBoosterVipRoutes(app, { requireModSession, getDatabaseConnected, getBoosterManager,
  publicOrigin = '' } = {}) {
  const invalid = (message) => Object.assign(new Error(message), { status: 400, code: 'BOOSTER_VALIDATION_ERROR' });
  function body(req) {
    if (req.body === undefined) return {};
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw invalid('The request body must be a JSON object.');
    return req.body;
  }
  function only(input, allowed) {
    if (Object.keys(input).some((key) => !allowed.includes(key))) throw invalid('This action contains an unsupported field.');
    return input;
  }
  function parameter(req, name, numeric = false) {
    const value = req.params?.[name];
    if (typeof value !== 'string' || !(numeric ? /^\d{1,25}$/ : /^[A-Za-z0-9_-]{1,200}$/).test(value)) throw invalid('A valid account-link or Twitch user ID is required.');
    return value;
  }
  function handler(action, { reading = false } = {}) {
    return async (req, res) => {
      const manager = getBoosterManager?.();
      res.setHeader?.('Cache-Control', 'no-store');
      if (!getDatabaseConnected() || !manager) return res.status(503).json({ success: false, error: 'Booster VIP requires the bot and MongoDB database to be available.' });
      try {
        if (!reading) {
          const origin = req.get?.('Origin');
          if (origin && publicOrigin && origin !== publicOrigin) throw Object.assign(invalid('This action must originate from this QwertBot website.'), { status: 403 });
          const type = req.get?.('Content-Type');
          if (type && !/^application\/json(?:\s*;|$)/i.test(type)) throw invalid('Use a JSON request for this WebUI action.');
        }
        const result = await action(manager, req);
        return res.json({ success: true, ...result });
      } catch (error) {
        const requested = Number(error.status);
        return res.status(error.cancelled ? 503 : requested >= 400 && requested <= 599 ? requested : 400).json({ success: false,
          error: error.message || 'The Booster VIP action could not be completed.', code: error.code || 'BOOSTER_ACTION_FAILED',
          retryAfterMs: Math.max(0, Number(error.retryAfterMs) || 0) });
      }
    };
  }
  app.get('/vips/boosters', requireModSession, handler((manager) => manager.getState(), { reading: true }));
  app.patch('/vips/boosters/settings', requireModSession, handler(async (manager, req) => ({
    settings: await manager.updateSettings(body(req)), message: 'Booster VIP settings saved. Verification is queued.'
  })));
  app.post('/vips/boosters/sync', requireModSession, handler((manager, req) => {
    only(body(req), []); return manager.requestSync();
  }));
  app.post('/vips/boosters/links', requireModSession, handler((manager, req) => manager.addManualLink(only(body(req), ['discordUserId', 'twitchUsername']))));
  app.delete('/vips/boosters/links/:id', requireModSession, handler((manager, req) => {
    only(body(req), []); return manager.unlink(parameter(req, 'id'));
  }));
  app.post('/vips/boosters/links/:id/verify', requireModSession, handler((manager, req) => {
    only(body(req), []); return manager.verify(parameter(req, 'id'));
  }));
  app.patch('/vips/boosters/users/:twitchUserId', requireModSession, handler((manager, req) =>
    manager.setPaused(parameter(req, 'twitchUserId', true), only(body(req), ['paused']).paused)));
}

module.exports = { registerBoosterVipRoutes };
