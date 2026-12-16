'use strict';

const { createVipStore } = require('./vipStore');
const { withDistributedLock } = require('./reliability/distributedLock');
const context = require('./reliability/context');
const { boostingStatus, snowflake } = require('./discordMembers');
const { DEFAULT_BOOSTER_RESPONSES, BOOSTER_RESPONSE_TOKENS, validateBoosterResponses, renderBoosterResponse } = require('./boosterResponses');

const DEFAULT_SETTINGS = Object.freeze({ enabled: false, guildId: '', removalGraceMinutes: 5,
  syncIntervalMinutes: 10, generation: 1, responses: DEFAULT_BOOSTER_RESPONSES });
const NOTICE_LIFETIME_MS = 15 * 60000;
const LIMIT = 10000;
const stamp = (value) => { const ms = new Date(value || 0).getTime(); return Number.isFinite(ms) ? ms : 0; };
const invalid = (message, status = 400) => Object.assign(new Error(message), { status, code: 'BOOSTER_VALIDATION_ERROR' });
function safeError(error) {
  return /^(DISCORD_|BOOSTER_|VIP_|TWITCH_VIP_)/.test(error?.code || '')
    ? String(error.message || '').slice(0, 500)
    : 'Verification could not be completed. Existing VIP benefits were preserved; check Diagnostics and retry.';
}
function settingsPatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Booster settings must be a JSON object.');
  const out = {};
  for (const key of Object.keys(input)) {
    if (!['enabled', 'guildId', 'removalGraceMinutes', 'syncIntervalMinutes', 'responses'].includes(key)) throw invalid('Unknown Booster VIP setting.');
    if (key === 'enabled') {
      if (typeof input.enabled !== 'boolean') throw invalid('Booster VIP enabled must be true or false.');
      out.enabled = input.enabled;
    } else if (key === 'guildId') {
      if (typeof input.guildId !== 'string') throw invalid('Discord Server ID must be text containing a numeric Discord ID.');
      out.guildId = input.guildId.trim();
      if (out.guildId) snowflake(out.guildId, 'Discord Server ID');
    } else if (key === 'responses') out.responses = validateBoosterResponses(input.responses);
    else {
      const minimum = key === 'syncIntervalMinutes' ? 1 : 0;
      if (!Number.isInteger(input[key]) || input[key] < minimum || input[key] > 60) {
        throw invalid(`${key === 'syncIntervalMinutes' ? 'Fallback sync interval' : 'Removal grace'} must be a whole number from ${minimum} to 60 minutes.`);
      }
      out[key] = input[key];
    }
  }
  return out;
}
function publicSettings(value) {
  return { enabled: value.enabled, guildId: value.guildId, removalGraceMinutes: value.removalGraceMinutes,
    syncIntervalMinutes: value.syncIntervalMinutes, responses: { ...value.responses } };
}

function createDiscordBoosterVipManager({ channelName, vipManager, viewerLinks, discordApi, discordBot,
  getStreamStatus = () => ({ streamStateInitialized: true, streamLive: false }), expectsLiveNotice = () => false,
  twitchApi, getBroadcasterId, store: suppliedStore, now = Date.now,
  withLock = withDistributedLock, operationContext = context, logger = console,
  sendResponseNotice = null, getResponseNoticeStatus = null } = {}) {
  const channel = String(channelName || '').replace(/^#/, '').toLowerCase();
  if (!/^[a-z0-9_]{1,25}$/.test(channel) || !vipManager || !viewerLinks || !discordApi) throw new Error('Booster VIP needs a channel, VIP manager, account links, and Discord API.');
  const store = suppliedStore || createVipStore({ scope: channel, now });
  let running = false;
  let timer = null;
  let wakeTimer = null;
  let inFlight = null;
  // A live cleanup can run only during the opening sweep. Late retries
  // may still grant VIP, but must not take badges away during play.
  const openingMs = 5 * 60000;
  let verifying = null;
  async function onlineReady(id) {
    const status = getStreamStatus();
    if (!id || !status.streamLive || !status.currentStreamId ||
        ![status.currentStreamId, status.streamSegmentIds?.[0]].includes(id)) return;
    await guard();
    await store.set('booster_live_notice', status.currentStreamId, { ready: true });
    poke();
  }
  function boundary() {
    const state = getStreamStatus();
    if (!state.streamStateInitialized || state.streamReconnecting) return '';
    if (state.streamLive && state.currentStreamId) return 'start:' + state.currentStreamId;
    if (!state.streamLive && state.lastEndedStreamId && state.lastStreamLifecycleEventType === 'offline')
      return 'end:' + state.lastEndedStreamId;
    return '';
  }
  function opening(key) {
    const state = getStreamStatus();
    return key.startsWith('start:') && boundary() === key &&
      now() - stamp(state.logicalStreamStartedAt) < openingMs;
  }
  let fullRequestedAt = 0;
  let discoveryRequested = false;
  let lastGatewayRetryAt = 0;
  const dirty = new Set();
  const sourceId = (settings, link) => `${settings.guildId}:${link.revisionId}:${settings.generation}`;
  const guard = () => operationContext.assertOperation();
  async function lock(fn) {
    return withLock(`qwertbot-boosters:${channel}`, async (lease) => {
      await guard(); await lease.assertOwned();
      return fn(lease);
    }, { ttlMs: 60000, waitMs: 25000 });
  }
  async function settings() {
    const row = await store.get('booster_settings', 'current');
    if (!row) return { ...DEFAULT_SETTINGS, responses: { ...DEFAULT_BOOSTER_RESPONSES } };
    const patch = settingsPatch(Object.fromEntries(['enabled', 'guildId', 'removalGraceMinutes', 'syncIntervalMinutes', 'responses']
      .filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]])));
    if (!Number.isSafeInteger(row.generation) || row.generation < 1) throw invalid('Saved Booster settings need review before synchronization.', 503);
    const result = { ...DEFAULT_SETTINGS, ...patch, enabledAt: row.enabledAt || row.createdAt, generation: row.generation,
      responses: { ...DEFAULT_BOOSTER_RESPONSES, ...(patch.responses || {}) } };
    if (result.enabled && !result.guildId) throw invalid('Enabled Booster VIP has no Discord Server ID. Check settings.', 503);
    return result;
  }
  async function list(kind, fields = {}) {
    const rows = await store.list(kind, fields, { limit: LIMIT + 1 });
    if (rows.length > LIMIT) throw invalid('Booster history needs pagination before synchronization can continue safely.', 503);
    return rows;
  }
  function poke({ discordUserId = '', full = false, discover = false } = {}) {
    if (discordUserId) dirty.add(discordUserId);
    if (full) fullRequestedAt = now();
    if (discover) discoveryRequested = true;
    if (!running || wakeTimer || inFlight) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      void operationContext.detached(() => cycle()).catch((error) => logger.warn?.('[Booster VIP]', safeError(error)));
    }, 150);
    wakeTimer.unref?.();
  }
  async function persistObservation(id, values) { await guard(); return store.set('booster_observation', id, values); }
  async function currentLink(link, config) {
    const [current, currentConfig] = await Promise.all([viewerLinks.getLinkById(link.id), settings()]);
    return Boolean(current?.status === 'active' && current.revisionId === link.revisionId &&
      current.twitchId === link.twitchId && current.discordId === link.discordId &&
      currentConfig.enabled && currentConfig.guildId === config.guildId && currentConfig.generation === config.generation);
  }
  async function retireSources(config, links) {
    const sources = await vipManager.getBoosterEntitlements();
    const active = new Map(links.filter((link) => link.status === 'active').map((link) => [sourceId(config, link), link]));
    for (const source of sources) {
      if (source.retired || (config.enabled && active.has(source.sourceId))) continue;
      const reason = !config.enabled ? 'feature_disabled' : source.guildId !== config.guildId ? 'guild_changed'
        : links.some((link) => link.status === 'active' && link.discordId === source.discordUserId && link.twitchId === source.twitchUserId)
          ? 'configuration_changed' : 'account_unlinked';
      await guard();
      await vipManager.syncBoosterEntitlement({ ...source, eligible: false, retired: true,
        observedAt: new Date(now()), removalGraceMinutes: config.removalGraceMinutes, reason });
    }
  }
  async function readMember(config, userId, roleIds, { verifyGuild = false } = {}) {
    const observedAt = new Date(now());
    if (verifyGuild) await discordApi.getGuild(config.guildId);
    const member = await discordApi.getMember(config.guildId, userId);
    const boosting = boostingStatus(member, roleIds);
    if (boosting === null) throw Object.assign(new Error('Discord did not provide a confirmed boosting status. Existing VIP benefits were preserved.'), { code: 'DISCORD_STATUS_UNKNOWN', status: 503 });
    return { observedAt, member, boosting };
  }
  async function checkCooldown(config, link = null) {
    const state = await store.get('booster_status', 'current');
    const observation = link ? await store.get('booster_observation', sourceId(config, link)) : null;
    const retryAt = Math.max(state?.guildId === config.guildId ? stamp(state?.retryAt) : 0, stamp(observation?.retryAt));
    if (retryAt > now()) throw Object.assign(new Error('Discord verification is waiting for its retry cooldown.'), {
      code: 'DISCORD_RATE_LIMITED', retryAfterMs: retryAt - now(), status: 503
    });
  }
  async function checkLink(link, config, roleIds, key) {
    const id = sourceId(config, link);
    const previous = await store.get('booster_observation', id);
    if (stamp(previous?.retryAt) > now()) return false;
    const startedAt = new Date(now());
    try {
      const result = await readMember(config, link.discordId, roleIds);
      if (!await currentLink(link, config)) return false;
      await persistObservation(id, { linkId: link.id, guildId: config.guildId, generation: config.generation,
        twitchUserId: link.twitchId, discordUserId: link.discordId, boosting: result.boosting,
        discordUsername: result.member?.username || link.discord.username, lastCheckedAt: result.observedAt,
        error: '', retryAt: null });
      await guard();
      if (key && key !== boundary()) return false;
      const ending = key.startsWith('end:');
      const cleanup = ending || opening(key);
      let verifyRemovalAt = null;
      // An end check never creates a new grant. A manual or link check
      // during a broadcast cannot turn a negative into a revocation.
      if (!(ending && result.boosting) && (result.boosting || cleanup ||
          (!getStreamStatus().streamLive && !getStreamStatus().streamReconnecting))) {
        verifying = { id, key, boosting: result.boosting, at: now() };
        try {
          const source = await vipManager.syncBoosterEntitlement({ sourceId: id, guildId: config.guildId,
            discordUserId: link.discordId, twitchUserId: link.twitchId,
            username: link.twitch.login, displayName: link.twitch.displayName,
            eligible: result.boosting, observedAt: result.observedAt,
            removalGraceMinutes: cleanup ? 0 : config.removalGraceMinutes,
            reason: result.boosting ? 'active_server_boost' : result.member ? 'boost_ended' : 'left_server' });
          if (!cleanup && !result.boosting && stamp(source?.removalAt) > now()) {
            verifyRemovalAt = source.removalAt;
          }
        } finally { verifying = null; }
      }
      await persistObservation(id, { ...(key ? { completedBoundary: key } : {}), verifyRemovalAt, syncCompletedAt: new Date(now()) });
      dirty.delete(link.discordId);
      return true;
    } catch (error) {
      if (error.cancelled) throw error;
      if (await currentLink(link, config)) await persistObservation(id, {
        linkId: link.id, guildId: config.guildId, generation: config.generation,
        twitchUserId: link.twitchId, discordUserId: link.discordId, boosting: null,
        lastCheckedAt: startedAt, pendingBoundary: key || boundary(), error: safeError(error), retryAt: new Date(now() + Math.max(30000, Number(error.retryAfterMs) || 0))
      });
      // Unknown is kept in the observation ledger; it is deliberately never
      // converted to eligible:false in the entitlement lifecycle.
      if (error.code === 'DISCORD_RATE_LIMITED') throw error;
      return false;
    }
  }
  async function discover(config, roleIds, activeLinks) {
    let scan = await store.get('booster_scan', config.guildId);
    if (scan?.generation !== config.generation) scan = null;
    if (stamp(scan?.retryAt) > now()) return scan.lastError || '';
    const scanStartedAt = scan?.cursor ? scan.startedAt : new Date(now());
    let cursor = scan?.cursor || '';
    for (let page = 0; page < 2; page++) {
      const members = await discordApi.listMembersPage(config.guildId, { after: cursor });
      if ((await settings()).generation !== config.generation) return;
      for (const member of members) {
        const eligible = boostingStatus(member, roleIds);
        if (eligible === true && !activeLinks.has(member.id)) {
          await guard();
          await store.set('booster_discovery', `${config.guildId}:${member.id}`, { guildId: config.guildId,
            generation: config.generation, discordUserId: member.id, discordUsername: member.username,
            boosting: true, lastSeenAt: new Date(now()), scanStartedAt });
        } else if (eligible === false || activeLinks.has(member.id)) {
          const existing = await store.get('booster_discovery', `${config.guildId}:${member.id}`);
          if (existing) { await guard(); await store.set('booster_discovery', existing.id, { boosting: false, lastSeenAt: new Date(now()) }); }
        }
      }
      const last = members.reduce((maximum, member) => BigInt(member.id) > BigInt(maximum || '0') ? member.id : maximum, '');
      if (members.length === 1000 && (!last || (cursor && BigInt(last) <= BigInt(cursor)))) {
        throw Object.assign(new Error('Discord member pagination did not advance. The discovery scan will retry safely.'), { code: 'DISCORD_PAGE_INVALID' });
      }
      cursor = members.length < 1000 ? '' : last;
      await guard();
      await store.set('booster_scan', config.guildId, { guildId: config.guildId, generation: config.generation,
        startedAt: scanStartedAt, cursor, completedAt: cursor ? null : new Date(now()), lastError: '', retryAt: null });
      if (!cursor) {
        // Absence only hides a discovery suggestion. It never revokes a VIP.
        for (const row of await list('booster_discovery', { guildId: config.guildId })) {
          if (row.boosting && stamp(row.lastSeenAt) < stamp(scanStartedAt)) {
            await guard(); await store.set('booster_discovery', row.id, { boosting: false });
          }
        }
        break;
      }
    }
    discoveryRequested = Boolean(cursor);
  }
  async function notices() {
    if (typeof vipManager.getBoosterTransitions !== 'function') return;
    const [config, shared] = await Promise.all([settings(), vipManager.getSettings()]);
    for (const transition of await vipManager.getBoosterTransitions()) {
      const existing = await store.get('booster_notice', transition.id);
      if (!existing) {
        const link = transition.discordUserId ? await viewerLinks.getLinkByDiscord(transition.discordUserId) : null;
        const state = await store.get('booster_status', 'current');
        const text = shared?.responses?.enabled === true ? renderBoosterResponse(config.responses, transition.type, {
          user: transition.username, display_name: transition.displayName,
          discord_user: link?.discord?.username, server: state?.guildName
        }) : '';
        await guard();
        await store.insert('booster_notice', transition.id, { transition, text,
          key: `booster-response:${channel}:${transition.broadcasterId}:${transition.id}`,
          status: text ? 'pending' : 'muted', expiresAt: new Date(stamp(transition.confirmedAt) + NOTICE_LIFETIME_MS),
          availableAt: new Date(now()), attempts: 0 });
      }
      await guard(); await vipManager.ackBoosterTransition(transition.id);
    }
    for (const row of await list('booster_notice', { status: 'pending' })) {
      if (stamp(row.availableAt) > now()) continue;
      if (stamp(row.expiresAt) <= now() || !config.responses.enabled || !config.responses[row.transition?.type]?.trim() ||
        shared?.responses?.enabled !== true || !sendResponseNotice) {
        await guard(); await store.set('booster_notice', row.id, { status: 'suppressed' }); continue;
      }
      try {
        const prior = getResponseNoticeStatus ? await getResponseNoticeStatus(row.key) : null;
        if (prior?.state === 'sent') { await guard(); await store.set('booster_notice', row.id, { status: 'sent' }); continue; }
        if (prior?.recoveryClosed || ['unknown', 'sending'].includes(prior?.state)) {
          await guard(); await store.set('booster_notice', row.id, { status: 'review', error: 'The response may have been sent. It will not be resent automatically.' }); continue;
        }
        const transition = row.transition;
        await sendResponseNotice({ key: row.key, transitionId: transition.id, broadcasterId: transition.broadcasterId,
          channelName: channel, outcome: transition.type, text: row.text,
          beforeSend: async () => {
            const [currentConfig, currentShared, broadcaster] = await Promise.all([settings(), vipManager.getSettings(), getBroadcasterId()]);
            if (!currentConfig.responses.enabled || !currentConfig.responses[transition.type]?.trim() || currentShared?.responses?.enabled !== true ||
              String(broadcaster) !== transition.broadcasterId || stamp(row.expiresAt) <= now()) return false;
            const vip = await twitchApi.getVip(transition.twitchUserId);
            if (transition.type === 'removed') return !vip;
            const sources = await vipManager.getBoosterEntitlements();
            return Boolean(vip && sources.some((source) => source.sourceId === transition.sourceId && source.active && !source.retired));
          }
        });
        await guard(); await store.set('booster_notice', row.id, { status: 'sent', sentAt: new Date(now()) });
      } catch (error) {
        if (error.cancelled) throw error;
        const unknown = error.deliveryState !== 'NOT_SENT';
        const obsolete = error.noticeObsolete === true || (!unknown && error.retryable !== true);
        await guard(); await store.set('booster_notice', row.id, {
          status: unknown ? 'review' : obsolete ? 'suppressed' : 'pending',
          error: unknown ? 'The response may have been sent. It will not be resent automatically.' : 'The response could not be sent yet.',
          attempts: Number(row.attempts || 0) + 1, availableAt: new Date(now() + Math.max(10000, Number(error.retryAfterMs) || 0))
        });
      }
    }
  }
  async function runCycle() {
    return lock(async (lease) => {
      const config = await settings();
      const links = await viewerLinks.listLinks({ includeRetired: true });
      await retireSources(config, links);
      discordBot?.setMemberTracking?.(config.enabled);
      if (!config.enabled) {
        await guard(); await store.set('booster_status', 'current', { lastSyncAt: new Date(now()), lastError: '', guildId: config.guildId, generation: config.generation, guildFound: false });
        await notices(); return;
      }
      const started = now();
      if (!getStreamStatus().streamStateInitialized) return;
      const active = links.filter((link) => link.status === 'active');
      const observations = new Map((await list('booster_observation')).map((row) => [row.id, row]));
      const key = boundary();
      const state = getStreamStatus();
      const previousStatus = await store.get('booster_status', 'current');
      if (previousStatus?.guildId === config.guildId && stamp(previousStatus.retryAt) > now()) {
        await notices(); return;
      }
      const ready = !key.startsWith('start:') || !expectsLiveNotice() ||
        (await store.get('booster_live_notice', state.currentStreamId))?.ready;
      const ending = key.startsWith('end:');
      const holders = ending ? new Set((await vipManager.getBoosterEntitlements())
        .filter(row => row.active || (row.ownsVip && row.vipType === 'booster')).map(row => row.twitchUserId)) : null;
      const due = [];
      for (const link of active) {
        const observation = observations.get(sourceId(config, link));
        if (stamp(observation?.retryAt) > now()) continue;
        const linkedAt = stamp(link.createdAt);
        const needsBoundary = key && ready && observation?.completedBoundary !== key &&
          (ending ? holders.has(link.twitchId) && linkedAt <= stamp(state.lastStreamEndedAt)
                  : linkedAt <= stamp(state.logicalStreamStartedAt));
        const removalDue = !state.streamLive && !state.streamReconnecting &&
          observation?.verifyRemovalAt && stamp(observation.verifyRemovalAt) <= now();
        const targeted = removalDue || dirty.has(link.discordId) || (!observation && linkedAt > 0 &&
          linkedAt >= stamp(config.enabledAt) && (!key || linkedAt > stamp(state.streamLive ? state.logicalStreamStartedAt : state.lastStreamEndedAt))) ||
          (ready && observation?.error && observation.pendingBoundary === key) ||
          stamp(observation?.syncCompletedAt || observation?.lastCheckedAt) < fullRequestedAt;
        if (needsBoundary || targeted) due.push({ link, key: needsBoundary ? key : '' });
      }
      due.sort((a,b) => Number(dirty.has(b.link.discordId)) - Number(dirty.has(a.link.discordId)));
      const scan = discoveryRequested ? await store.get('booster_scan', config.guildId) : null;
      const needDiscovery = discoveryRequested && stamp(scan?.retryAt) <= now();
      if (!due.length && !needDiscovery) { await notices(); return; }
      let guild;
      let roles;
      try {
        guild = await discordApi.getGuild(config.guildId);
        roles = await discordApi.getRoles(config.guildId);
      } catch (error) {
        await guard(); await store.set('booster_status', 'current', { lastSyncAt: new Date(now()), guildId: config.guildId, generation: config.generation,
          guildFound: false, lastError: safeError(error), retryAt: new Date(now() + Math.max(30000, Number(error.retryAfterMs) || 0)) });
        await notices(); return;
      }
      for (const work of due.slice(0, 10)) {
        if (key !== boundary()) break;
        if (now() - started > 20000) break;
        await lease.assertOwned(); await guard();
        if ((await settings()).generation !== config.generation) break;
        try { await checkLink(work.link, config, roles, work.key); }
        catch (error) {
          if (error.cancelled) throw error;
          await guard();
          await store.set('booster_status', 'current', { guildId: config.guildId, generation: config.generation,
            lastError: safeError(error), retryAt: new Date(now() + Math.max(30000, Number(error.retryAfterMs) || 0)) });
          return;
        }
      }
      let discoveryError = scan?.lastError || '';
      try { if (needDiscovery && now() - started < 20000) discoveryError = await discover(config, roles, new Set(active.map((link) => link.discordId))) || ''; }
      catch (error) {
        discoveryError = safeError(error);
        await guard(); await store.set('booster_scan', config.guildId, { guildId: config.guildId, generation: config.generation,
          lastError: discoveryError, retryAt: new Date(now() + Math.max(60000, Number(error.retryAfterMs) || 0)) });
      }
      await guard(); await store.set('booster_status', 'current', { guildId: config.guildId, generation: config.generation, guildName: guild.name,
        guildFound: true, lastSyncAt: new Date(now()), lastError: discoveryError, retryAt: null });
      await notices();
    });
  }
  function cycle() {
    if (inFlight) return inFlight;
    inFlight = operationContext.runOperation(runCycle).finally(() => { inFlight = null; });
    return inFlight;
  }
  // This callback runs inside the VIP lifecycle's lock. It must not acquire our
  // worker lock or call syncBoosterEntitlement, which would invert lock order.
  async function canRemove({ userId, sources, boosterOnly = true }) {
    try {
      const state = getStreamStatus();
      if (sources) {
        // Ordinary expiry of an unrelated VIP must not poll Discord.
        if (!boosterOnly) return true;
        if (verifying && !verifying.boosting && sources.some(row => row.sourceId === verifying.id) &&
            (opening(verifying.key) || verifying.key.startsWith('end:') && boundary() === verifying.key)) {
          const link = await viewerLinks.getLinkByTwitch(userId);
          const config = await settings();
          return Boolean(link && sourceId(config, link) === verifying.id && await currentLink(link, config) &&
            boundary() === verifying.key);
        }
        if (!state.streamStateInitialized || state.streamLive || state.streamReconnecting) return false;
      }
      const config = await settings();
      if (!config.enabled) return true;
      const link = await viewerLinks.getLinkByTwitch(userId);
      if (!link || link.status !== 'active') return true;
      if (sources) {
        const obs = await store.get('booster_observation', sourceId(config, link));
        return obs?.boosting === false && !obs.error && stamp(obs.lastCheckedAt) >= now() - 60000 &&
          !getStreamStatus().streamLive && !getStreamStatus().streamReconnecting && await currentLink(link, config);
      }
      await checkCooldown(config, link);
      const roles = await discordApi.getRoles(config.guildId);
      const result = await readMember(config, link.discordId, roles, { verifyGuild: true });
      if (!await currentLink(link, config)) return false;
      if (result.boosting) { poke({ discordUserId: link.discordId }); return false; }
      return true;
    } catch (_) { return false; }
  }
  async function canGrant({ source }) {
    try {
      if (!source || source.retired || source.eligible !== true) return false;
      const config = await settings();
      if (!config.enabled) return false;
      const link = await viewerLinks.getLinkByTwitch(source.twitchUserId);
      if (!(link?.status === 'active' && link.discordId === source.discordUserId &&
        source.guildId === config.guildId && source.sourceId === sourceId(config, link))) return false;
      if (verifying?.id === source.sourceId && verifying.boosting && now() - verifying.at < 30000)
        return (!verifying.key || verifying.key === boundary()) && await currentLink(link, config);
      // A previously confirmed boost can keep an existing benefit through an
      // outage, but a new physical grant needs a fresh positive observation.
      await checkCooldown(config, link);
      const roles = await discordApi.getRoles(config.guildId);
      const result = await readMember(config, link.discordId, roles, { verifyGuild: true });
      return result.boosting === true && await currentLink(link, config);
    } catch (_) { return false; }
  }
  async function updateSettings(input) {
    const patch = settingsPatch(input);
    const saved = await lock(async () => {
      const previous = await settings();
      const next = { ...previous, ...patch, responses: { ...previous.responses, ...(patch.responses || {}) } };
      if (next.enabled && (!next.guildId || !discordApi.ready())) throw invalid('Set a Discord Server ID and DISCORD_BOT_TOKEN before enabling Booster VIP.');
      if (next.enabled !== previous.enabled || next.guildId !== previous.guildId) { next.generation = previous.generation + 1; next.enabledAt = new Date(now()); }
      await guard(); await store.set('booster_settings', 'current', next);
      return next;
    });
    discordBot?.setMemberTracking?.(saved.enabled);
    poke();
    return publicSettings(saved);
  }
  async function requestSync() {
    await guard();
    const config = await settings();
    const gateway = discordBot?.status?.() || {};
    const retry = !gateway.online && now() - lastGatewayRetryAt >= 30000;
    if (config.enabled) discordBot?.setMemberTracking?.(true, { retry });
    if (retry) lastGatewayRetryAt = now();
    poke({ full: true, discover: true });
    return { message: 'Verification queued. Member rows will update as Discord and Twitch confirm their status.' };
  }
  async function addManualLink({ discordUserId, twitchUsername } = {}) {
    snowflake(discordUserId, 'Discord Member ID');
    if (typeof twitchUsername !== 'string' || !/^@?[a-z0-9_]{1,25}$/i.test(twitchUsername.trim())) throw invalid('Enter a valid Twitch username.');
    const config = await settings();
    if (!config.guildId) throw invalid('Save the Discord Server ID first.');
    await discordApi.getGuild(config.guildId);
    const member = await discordApi.getMember(config.guildId, discordUserId);
    if (!member || member.bot) throw invalid('This personal Discord account is not a member of the configured server.');
    const twitch = await twitchApi.resolveUser(twitchUsername.trim().replace(/^@/, '').toLowerCase());
    await guard();
    const link = await viewerLinks.saveManualLink({ twitch: { id: twitch.id, login: twitch.login, displayName: twitch.display_name || twitch.login },
      discord: { id: member.id, username: member.username, displayName: member.displayName || member.username } }, { actor: 'authenticated_webui' });
    poke({ discordUserId: link.discordId });
    return { message: 'Moderator-verified account link saved. Booster eligibility verification is queued.' };
  }
  async function unlink(id) {
    await guard();
    await viewerLinks.unlinkLink(id, { actor: 'authenticated_webui', reason: 'moderator_unlinked' });
    poke();
    return { message: 'Accounts unlinked. Only Booster benefits from this link will end after the removal grace.' };
  }
  async function verify(id) {
    const link = await viewerLinks.getLinkById(id);
    if (!link || link.status !== 'active') throw invalid('This active account link was not found.', 404);
    await guard(); poke({ discordUserId: link.discordId });
    return { message: 'Fresh verification queued for this linked viewer.' };
  }
  async function setPaused(userId, paused) {
    if (typeof userId !== 'string' || !/^\d{1,25}$/.test(userId) || typeof paused !== 'boolean') throw invalid('A valid Twitch user ID and true/false paused value are required.');
    await guard(); await vipManager.setBoosterPaused(userId, paused);
    const link = await viewerLinks.getLinkByTwitch(userId);
    poke({ discordUserId: link?.discordId || '' });
    return { message: paused ? 'Automatic Booster VIP grants are paused for this viewer. Their current valid benefit remains.' : 'Automatic Booster VIP grants resumed. Fresh eligibility verification is queued.' };
  }
  async function getState() {
    const [config, links, sources, observations, discovered, state, controls] = await Promise.all([
      settings(), viewerLinks.listLinks(), vipManager.getBoosterEntitlements(), list('booster_observation'),
      list('booster_discovery'), store.get('booster_status', 'current'), list('booster_control')
    ]);
    const gateway = discordBot?.status?.() || {};
    const linkConfig = viewerLinks.configuration();
    const matchingStatus = state?.guildId === config.guildId && state?.generation === config.generation;
    const guildFound = matchingStatus && state?.guildFound === true;
    const connectionUnknown = matchingStatus && !guildFound && Boolean(state?.lastError);
    const byObservation = new Map(observations.map((row) => [row.id, row]));
    const members = links.filter((link) => link.status === 'active').map((link) => {
      const id = sourceId(config, link);
      const source = sources.find((row) => row.sourceId === id);
      const observation = byObservation.get(id);
      const allSources = sources.filter((row) => row.twitchUserId === link.twitchId);
      const paused = controls.some((control) => control.twitchUserId === link.twitchId && control.paused) || allSources.some((row) => row.paused);
      const labels = new Set();
      if (allSources.some((row) => row.active)) labels.add('Booster VIP');
      for (const row of allSources) {
        if (row.ownsVip && row.vipType === 'permanent') labels.add('Permanent VIP');
        if (row.ownsVip && row.vipType === 'temporary') labels.add('Temporary VIP');
        if (row.ownsVip && row.vipType === 'stream_session') labels.add('Stream Session VIP');
      }
      return { linkId: link.id, discordUserId: link.discordId, discordUsername: observation?.discordUsername || link.discord.username,
        twitchUserId: link.twitchId, twitchUsername: link.twitch.login, linked: true, linkSource: link.source || 'viewer',
        boosting: !config.enabled || connectionUnknown ? null : observation?.boosting ?? null, lastCheckedAt: observation?.lastCheckedAt || null,
        vipStatus: !config.enabled ? 'disabled' : source?.state || 'pending',
        paused, manualPaused: paused,
        removalDueAt: source?.removalAt || allSources.find((row) => row.removalAt && row.active)?.removalAt || null,
        sourceLabels: [...labels], error: observation?.error || (connectionUnknown ? state.lastError : '') || source?.lastError || '' };
    });
    const linkedDiscord = new Set(links.map((link) => link.discordId));
    return { settings: publicSettings(config), connection: {
      ready: Boolean(config.enabled && discordApi.ready() && guildFound), botConnected: gateway.online === true,
      guildFound, memberIntent: !config.enabled ? 'disabled' : !gateway.online && gateway.lastCloseCode === 4014 ? 'missing'
        : gateway.memberTracking ? 'requested' : 'unknown',
      guildName: matchingStatus ? state?.guildName || '' : '', error: config.enabled && !gateway.online && gateway.lastCloseCode === 4014
        ? 'Enable Server Members Intent in the Discord Developer Portal, then press Sync now.'
        : config.enabled && !gateway.online && gateway.lastError ? gateway.lastError : matchingStatus ? state?.lastError || '' : ''
    }, linking: { ...linkConfig }, members,
    unlinkedBoosters: discovered.filter((row) => row.guildId === config.guildId && row.generation === config.generation && row.boosting &&
      !linkedDiscord.has(row.discordUserId)).map((row) => ({ discordUserId: row.discordUserId, discordUsername: row.discordUsername, boosting: true })),
    lastSyncAt: state?.lastSyncAt || null, lastError: matchingStatus ? state?.lastError || '' : '',
    responseDefaults: { ...DEFAULT_BOOSTER_RESPONSES }, responseTokens: [...BOOSTER_RESPONSE_TOKENS] };
  }
  async function start() {
    if (running) return;
    await store.initialize();
    await guard(); await store.insert('booster_settings', 'current', { ...DEFAULT_SETTINGS, responses: { ...DEFAULT_BOOSTER_RESPONSES } });
    running = true;
    const config = await settings(); discordBot?.setMemberTracking?.(config.enabled);
    timer = setInterval(() => {
      if (running) void operationContext.detached(() => cycle()).catch((error) => logger.warn?.('[Booster VIP]', safeError(error)));
    }, 30000);
    timer.unref?.();
    poke();
  }
  function quiesce() {
    running = false; clearInterval(timer); timer = null; clearTimeout(wakeTimer); wakeTimer = null;

  }
  async function stop() { quiesce(); if (inFlight) await inFlight; }
  return { start, quiesce, stop, cycle, onlineReady, poke, canRemove, canGrant, getState, updateSettings, requestSync,
    addManualLink, unlink, verify, setPaused, getSettings: async () => publicSettings(await settings()) };
}

module.exports = { createDiscordBoosterVipManager, settingsPatch, DEFAULT_SETTINGS, NOTICE_LIFETIME_MS };
