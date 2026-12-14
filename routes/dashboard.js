const path = require('path');
const {
  MAX_COMMAND_NAME_LENGTH,
  MAX_PUBLIC_DESCRIPTION_LENGTH,
  MAX_TRIGGER_LENGTH,
  MAX_TRIGGERS,
  MAX_RESPONSES,
  MAX_RESPONSE_LENGTH,
  MAX_COOLDOWN_SECONDS,
  DEFAULT_COMMAND_COOLDOWN_SECONDS,
  DEFAULT_GLOBAL_COOLDOWN_SECONDS
} = require('../services/customCommands');
const { MAX_STREAM_LORE_LENGTH } = require('../services/streamLore');
const { MAX_PERSISTENT_PIN_MESSAGE_LENGTH, MAX_PERSISTENT_PIN_MESSAGES, DEFAULT_PERSISTENT_PIN_ROTATION_SECONDS, MIN_PERSISTENT_PIN_ROTATION_SECONDS, MAX_PERSISTENT_PIN_ROTATION_SECONDS, DEFAULT_PERSISTENT_PIN_HOLD_SECONDS, MAX_PERSISTENT_PIN_HOLD_SECONDS } = require('../services/persistentStreamPin');
const {
  MAX_TIMER_NAME_LENGTH, MIN_TIMER_INTERVAL_SECONDS, MAX_TIMER_INTERVAL_SECONDS, MAX_TIMER_RESPONSES, MAX_TIMER_RESPONSE_LENGTH,
  MAX_START_DELAY_SECONDS, MAX_JITTER_SECONDS, MAX_MINIMUM_CHAT_MESSAGES, MAX_MINIMUM_VIEWERS
} = require('../services/chatTimers');
const { MAX_BOT_PERSONALITY_NAME_LENGTH, MAX_BOT_PERSONALITY_LENGTH, MAX_BOT_PERSONALITY_COOLDOWN_SECONDS } = require('../services/botPersonality');
const { getRuntimeDiagnostics } = require('../services/runtimeDiagnostics');
const { getGeminiClientStatus } = require('../services/geminiClient');
const { getAuthStatus } = require('../services/twitchAuth');
const { getBroadcasterAuthStatus } = require('../services/twitchBroadcasterAuth');
const { REQUIRED_BOT_APP_SCOPES, REQUIRED_BROADCASTER_APP_SCOPES } = require('../services/twitchChat');
const { REQUIRED_EVENTSUB_SCOPES, getEventSubStatus } = require('../services/twitchEventSub');

function registerDashboardRoutes(app, options) {
  const {
    requireModSession,
    modSessionManager,
    dashboardPassword,
    modSessionLifetimeMs,
    channelName,
    botUsername,
    twitchClientId,
    twitchClientSecret,
    botScopes,
    broadcasterScopes,
    getRecapManager,
    getRuntimeStatus = () => ({}),
    getBotPersonalityManager,
    getDatabaseConnected,
    getBotConnected,
    getUsingMongoOAuth,
    viewsDir,
    adminPath
  } = options;

  // The dashboard polls /status regularly. Keep authorization/readiness data in
  // a short-lived in-process cache so an open browser tab does not repeatedly
  // read the same two OAuth documents from Atlas.
  const STATUS_AUTH_CACHE_MS = 60 * 1000;
  let statusAuthCache = null;
  let statusAuthCacheExpiresAt = 0;
  let statusAuthCachePromise = null;

  function emptyAuthSnapshot() {
    return {
      authStatus: { stored: false, username: null, twitchUserId: null, scopes: [], updatedAt: null },
      broadcasterAuthStatus: { stored: false, username: null, twitchUserId: null, scopes: [], updatedAt: null },
      chatApiStatus: { ready: false, botMissingScopes: [...REQUIRED_BOT_APP_SCOPES], broadcasterMissingScopes: [...REQUIRED_BROADCASTER_APP_SCOPES] }
    };
  }

  function chatReadinessFromAuth(authStatus, broadcasterAuthStatus) {
    const botMissingScopes = REQUIRED_BOT_APP_SCOPES.filter((scope) => !(authStatus.scopes || []).includes(scope));
    const broadcasterMissingScopes = REQUIRED_BROADCASTER_APP_SCOPES.filter((scope) => !(broadcasterAuthStatus.scopes || []).includes(scope));
    return {
      ready: Boolean(authStatus.twitchUserId && broadcasterAuthStatus.twitchUserId && !botMissingScopes.length && !broadcasterMissingScopes.length),
      botMissingScopes,
      broadcasterMissingScopes
    };
  }

  async function getCachedStatusAuthSnapshot() {
    if (!getDatabaseConnected()) return emptyAuthSnapshot();
    const now = Date.now();
    if (statusAuthCache && statusAuthCacheExpiresAt > now) return statusAuthCache;
    if (statusAuthCachePromise) return statusAuthCachePromise;

    statusAuthCachePromise = (async () => {
      const [authStatus, broadcasterAuthStatus] = await Promise.all([
        getAuthStatus(), getBroadcasterAuthStatus()
      ]);
      const snapshot = {
        authStatus,
        broadcasterAuthStatus,
        chatApiStatus: chatReadinessFromAuth(authStatus, broadcasterAuthStatus)
      };
      statusAuthCache = snapshot;
      statusAuthCacheExpiresAt = Date.now() + STATUS_AUTH_CACHE_MS;
      return snapshot;
    })().finally(() => { statusAuthCachePromise = null; });

    return statusAuthCachePromise;
  }

  app.get('/webui-config', (req, res) => {
    res.json({
      success: true,
      channelName: channelName || 'generalqwert',
      botUsername: botUsername || '',
      maxStreamLoreLength: MAX_STREAM_LORE_LENGTH,
      maxBotPersonalityNameLength: MAX_BOT_PERSONALITY_NAME_LENGTH,
      maxBotPersonalityLength: MAX_BOT_PERSONALITY_LENGTH,
      maxBotPersonalityCooldownSeconds: MAX_BOT_PERSONALITY_COOLDOWN_SECONDS,
      timers: {
        maxTimerNameLength: MAX_TIMER_NAME_LENGTH,
        minIntervalSeconds: MIN_TIMER_INTERVAL_SECONDS,
        maxIntervalSeconds: MAX_TIMER_INTERVAL_SECONDS,
        maxResponses: MAX_TIMER_RESPONSES,
        maxResponseLength: MAX_TIMER_RESPONSE_LENGTH,
        maxStartDelaySeconds: MAX_START_DELAY_SECONDS,
        maxJitterSeconds: MAX_JITTER_SECONDS,
        maxMinimumChatMessages: MAX_MINIMUM_CHAT_MESSAGES,
        maxMinimumViewers: MAX_MINIMUM_VIEWERS,
        maxPersistentPinMessageLength: MAX_PERSISTENT_PIN_MESSAGE_LENGTH,
        maxPersistentPinMessages: MAX_PERSISTENT_PIN_MESSAGES,
        defaultPersistentPinRotationSeconds: DEFAULT_PERSISTENT_PIN_ROTATION_SECONDS,
        minPersistentPinRotationSeconds: MIN_PERSISTENT_PIN_ROTATION_SECONDS,
        maxPersistentPinRotationSeconds: MAX_PERSISTENT_PIN_ROTATION_SECONDS,
        defaultPersistentPinHoldSeconds: DEFAULT_PERSISTENT_PIN_HOLD_SECONDS,
        maxPersistentPinHoldSeconds: MAX_PERSISTENT_PIN_HOLD_SECONDS
      },
      customCommands: {
        maxCommandNameLength: MAX_COMMAND_NAME_LENGTH,
        maxPublicDescriptionLength: MAX_PUBLIC_DESCRIPTION_LENGTH,
        maxTriggerLength: MAX_TRIGGER_LENGTH,
        maxTriggers: MAX_TRIGGERS,
        maxResponses: MAX_RESPONSES,
        maxResponseLength: MAX_RESPONSE_LENGTH,
        maxCooldownSeconds: MAX_COOLDOWN_SECONDS,
        defaultCommandCooldownSeconds: DEFAULT_COMMAND_COOLDOWN_SECONDS,
        defaultGlobalCooldownSeconds: DEFAULT_GLOBAL_COOLDOWN_SECONDS
      }
    });
  });

  app.get('/health', (req, res) => res.status(getRuntimeStatus().databaseReady ? 200 : 503).send(getRuntimeStatus().databaseReady ? 'OK' : 'Database not ready'));

  app.get('/status', async (req, res) => {
    const recapManager = getRecapManager();
    const recapStatus = recapManager ? recapManager.getStatus() : {
      streamLive: false,
      streamStateInitialized: false,
      currentStreamTitle: null,
      currentStreamCategory: null,
      currentStreamGameId: null,
      loggingMessages: false,
      recapPaused: false,
      collectionPaused: false,
      recapSystemStopped: false,
      messagesInWindow: 0,
      twitchEventsInWindow: 0,
      contextChangesInWindow: 0,
      recapInProgress: false,
      nextRecapAt: null,
      pausedRemainingMs: null
    };

    let { authStatus, broadcasterAuthStatus, chatApiStatus } = emptyAuthSnapshot();
    const eventSubStatus = getEventSubStatus();
    let botMissingAllScopes = [...botScopes];
    let broadcasterMissingAllScopes = [...broadcasterScopes];

    try {
      if (getDatabaseConnected()) {
        ({ authStatus, broadcasterAuthStatus, chatApiStatus } = await getCachedStatusAuthSnapshot());
        botMissingAllScopes = botScopes.filter((scope) => !(authStatus.scopes || []).includes(scope));
        broadcasterMissingAllScopes = broadcasterScopes.filter((scope) => !(broadcasterAuthStatus.scopes || []).includes(scope));
      }
    } catch (err) {
      console.error('[OAuth] Could not load Twitch authorization status:', err.message || err);
    }


    res.json({
      success: true,
      runtime: getRuntimeStatus(),
      qwert: {
        live: recapStatus.streamLive,
        reconnecting: Boolean(recapStatus.streamReconnecting),
        reconnectDeadline: recapStatus.reconnectDeadline || null,
        statusKnown: recapStatus.streamStateInitialized,
        twitchUrl: `https://www.twitch.tv/${channelName}`,
        title: recapStatus.currentStreamTitle,
        category: recapStatus.currentStreamCategory,
        gameId: recapStatus.currentStreamGameId,
        startedAt: recapStatus.twitchStreamStartedAt,
        uptimeMs: recapStatus.streamUptimeMs
      },
      bot: {
        recoveryRequired: recapStatus.recoveryRequired,
        recoveryReason: recapStatus.recoveryReason,
        recoveryDeliveryKey: recapStatus.recoveryDeliveryKey,
        capacityReached: recapStatus.capacityReached,
        lastPersistenceError: recapStatus.lastPersistenceError,
        windowBytes: recapStatus.windowBytes,
        startupGraceUntil: recapStatus.startupGraceUntil,
        learningInProgress: recapStatus.learningInProgress,
        previewInProgress: recapStatus.previewInProgress,
        online: getBotConnected(),
        loggingMessages: recapStatus.loggingMessages,
        recapPaused: recapStatus.recapPaused,
        collectionPaused: Boolean(recapStatus.collectionPaused),
        recapSystemStopped: Boolean(recapStatus.recapSystemStopped),
        messagesInWindow: recapStatus.messagesInWindow,
        twitchEventsInWindow: recapStatus.twitchEventsInWindow || 0,
        contextChangesInWindow: recapStatus.contextChangesInWindow,
        recapInProgress: recapStatus.recapInProgress,
        nextRecapAt: recapStatus.nextRecapAt,
        pausedRemainingMs: recapStatus.pausedRemainingMs
      },
      database: { connected: getDatabaseConnected() },
      oauth: {
        configured: Boolean(twitchClientId && twitchClientSecret),
        stored: authStatus.stored,
        username: authStatus.username,
        scopes: authStatus.scopes,
        updatedAt: authStatus.updatedAt,
        usingMongoOAuth: getUsingMongoOAuth(),
        botMissingScopes: botMissingAllScopes,
        broadcaster: {
          stored: broadcasterAuthStatus.stored,
          username: broadcasterAuthStatus.username,
          scopes: broadcasterAuthStatus.scopes,
          updatedAt: broadcasterAuthStatus.updatedAt,
          missingScopes: broadcasterMissingAllScopes
        },
        chatApiReady: Boolean(chatApiStatus.ready)
      },
      eventsub: {
        requiredScopes: REQUIRED_EVENTSUB_SCOPES,
        optionalScopes: eventSubStatus.optionalScopes || [],
        lastEnsureAt: eventSubStatus.lastEnsureAt,
        lastEnsureError: eventSubStatus.lastEnsureError,
        subscriptions: eventSubStatus.lastEnsureResults,
        lastEventAt: eventSubStatus.lastEventAt
      }
    });
  });

  app.post('/mod-login', (req, res) => {
    if (!dashboardPassword) return res.status(500).json({ success: false, error: 'DASHBOARD_PASSWORD is not configured on the server.' });
    if (!modSessionManager.isValidPassword(req.body.password)) return res.status(401).json({ success: false, error: 'Incorrect password!' });
    modSessionManager.createSession(res);
    return res.json({ success: true, expiresInMs: modSessionLifetimeMs });
  });

  app.get('/mod-session', (req, res) => res.json({ success: true, authenticated: modSessionManager.hasValidSession(req) }));

  app.post('/mod-logout', (req, res) => {
    modSessionManager.clearSession(req, res);
    return res.json({ success: true });
  });

  async function buildRuntimeDiagnostics() {
    const recapManager = getRecapManager();
    const recapStatus = recapManager?.getStatus?.() || {};
    const taggedStatus = getBotPersonalityManager?.()?.getRecapCollisionStatus?.() || {};
    const runtime = getRuntimeDiagnostics();
    const gemini = getGeminiClientStatus();
    const recapPrimaryQuota = { enabled: false, model: null, used: 0, limit: 0, remaining: 0, source: 'removed_lite_only' };

    return {
      runtime,
      gemini,
      recapPrimaryQuota,
      taggedQuestions: {
        inFlight: Number(taggedStatus.taggedQuestionsInFlight || 0)
      },
      recap: {
        inProgress: Boolean(recapStatus.recapInProgress),
        paused: Boolean(recapStatus.recapPaused),
        collectionPaused: Boolean(recapStatus.collectionPaused),
        stopped: Boolean(recapStatus.recapSystemStopped),
        messagesInWindow: Number(recapStatus.messagesInWindow || 0),
        twitchEventsInWindow: Number(recapStatus.twitchEventsInWindow || 0),
        quality: recapStatus.lastRecapQuality || null,
        lastPrimaryModel: recapStatus.lastRecapPrimaryModel || null,
        lastPrimaryPremium: Boolean(recapStatus.lastRecapPrimaryPremium),
        lastPrimaryFallback: Boolean(recapStatus.lastRecapPrimaryFallback),
        lastPrimaryFallbackReason: recapStatus.lastRecapPrimaryFallbackReason || null,
        lastPrimaryAt: recapStatus.lastRecapPrimaryAt || null,
        lastEditorModel: recapStatus.lastRecapEditorModel || null,
        lastEditorAttempted: Boolean(recapStatus.lastRecapEditorAttempted),
        lastEditorSelected: Boolean(recapStatus.lastRecapEditorSelected),
        lastEditorFailed: Boolean(recapStatus.lastRecapEditorFailed),
        lastEditorReason: recapStatus.lastRecapEditorReason || null,
        lastEditorAt: recapStatus.lastRecapEditorAt || null
      },
      services: {
        databaseConnected: Boolean(getDatabaseConnected()),
        botConnected: Boolean(getBotConnected()),
        streamLive: Boolean(recapStatus.streamLive),
        streamStateKnown: Boolean(recapStatus.streamStateInitialized)
      }
    };
  }

  app.post('/runtime-diagnostics', requireModSession, async (req, res) => {
    try {
      const diagnostics = await buildRuntimeDiagnostics();
      return res.json({ success: true, diagnostics });
    } catch (err) {
      console.error('[Runtime Diagnostics] Could not collect runtime diagnostics:', err.message || err);
      return res.status(500).json({
        success: false,
        error: err.message || 'Could not collect runtime diagnostics.'
      });
    }
  });


  app.get('/', (req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.sendFile(path.join(viewsDir, 'command-platforms.html'));
  });

  app.get('/privacy', (req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.sendFile(path.join(viewsDir, 'privacy.html'));
  });

  app.get('/terms', (req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.sendFile(path.join(viewsDir, 'terms.html'));
  });

  app.get('/ttvcommands', (req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.sendFile(path.join(viewsDir, 'commands.html'));
  });

  // Legacy public URL retained so old bot messages/bookmarks keep working.
  app.get('/commands', (req, res) => res.redirect(302, '/ttvcommands'));

  app.get(adminPath, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    return res.sendFile(path.join(viewsDir, 'admin.html'));
  });
}

module.exports = { registerDashboardRoutes };
