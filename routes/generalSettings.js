const { normalizeGraceMinutes } = require('../services/streamReactionGrace');

function registerGeneralSettingsRoutes(app, { requireModSession, getDatabaseConnected, streamReactionGrace }) {
  const available = () => getDatabaseConnected() && streamReactionGrace;
  const unavailable = (res) => res.status(503).json({ success: false, error: 'Stream settings require MongoDB to be connected.' });

  app.post('/general-settings/stream-lifecycle', requireModSession, async (_req, res) => {
    if (!available()) return unavailable(res);
    try {
      return res.json({ success: true, streamLifecycle: await streamReactionGrace.getSettings() });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message || 'Could not load stream settings.' });
    }
  });

  app.post('/general-settings/stream-lifecycle/save', requireModSession, async (req, res) => {
    if (!available()) return unavailable(res);
    let graceMinutes;
    try {
      if (!Number.isInteger(req.body?.graceMinutes)) throw new Error('Reconnect grace must be a whole number from 0 to 60 minutes.');
      graceMinutes = normalizeGraceMinutes(req.body.graceMinutes);
    } catch (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
    try {
      return res.json({ success: true, streamLifecycle: await streamReactionGrace.saveSettings({ graceMinutes }) });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message || 'Could not save stream settings.' });
    }
  });
}

module.exports = { registerGeneralSettingsRoutes };
