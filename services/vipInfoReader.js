'use strict';

const { finiteTime, vipTypeOf, vipLabel } = require('./vipPolicy');
const { BOOSTER_OBSERVATION_MAX_AGE_MS } = require('./vipEntitlements');

// Explicitly read-only dependencies. Do not inject a writable VIP manager.
function createVipInfoReader({ now, broadcasterId, getVip, readRecord, listRecords, boosterSources, savedSession, scanMs }) {
  // Public chat queries deliberately do not call getState(), refreshSession(),
  // or reconciliation helpers. A read must never grant/revoke VIP, consume a
  // redemption, refresh a duration, or enumerate other viewers and rewards.
  async function getViewerVipInfo(inputUserId) {
    const userId = typeof inputUserId === 'string' && /^\d{1,25}$/.test(inputUserId) ? inputUserId : '';
    const info = { type: 'unknown', isVip: null, userId, username: '', displayName: '',
      remainingSeconds: null, expiresAt: null, checkedAt: new Date(now()), sources: [], tracked: false,
      status: 'unknown', detail: 'VIP status could not be verified. Please try again shortly.',
      sessionStatus: null, sessionGraceEndsAt: null, boosterStatus: null, boosterRemovalAt: null };
    const uncertain = (detail, status = 'unknown') => ({ ...info, type: 'unknown', status, detail,
      remainingSeconds: null, expiresAt: null, sources: [], sessionStatus: null, sessionGraceEndsAt: null,
      boosterStatus: null, boosterRemovalAt: null });
    const publicDate = (value) => finiteTime(value) > 0 ? new Date(finiteTime(value)) : null;
    const publicName = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '';
    if (!userId) return uncertain('A verified Twitch viewer identity is required to check VIP status.');
    try {
      const owner = await broadcasterId();
      // The API adapter verifies the broadcaster's user token and VIP read or
      // manage scope. Identity checks around the read also catch reconfiguration.
      const live = await getVip(userId);
      if (await broadcasterId() !== owner) return uncertain('The channel connection changed during the VIP check. Please try again.');
      info.checkedAt = new Date(now());
      if (live === null) return { ...info, type: 'none', isVip: false, status: 'none', detail: '' };
      if (!live || typeof live !== 'object' || String(live.user_id || '') !== userId) return uncertain('Twitch did not confirm this viewer\'s VIP status. Please try again shortly.');
      info.isVip = true;
      info.username = publicName(live.user_login, 25);
      info.displayName = publicName(live.user_name, 100);
      const [grant, sources, receipts] = await Promise.all([
        readRecord('grant', userId), boosterSources(userId),
        listRecords('redemption', { userId, $or: [{ phase: 'dispatched' }, { phase: 'confirmed' }] }, { limit: 1000, sort: { createdAt: -1 } })
      ]);
      if (grant && (String(grant.userId || '') !== userId || String(grant.broadcasterId || '') !== owner)) {
        return uncertain('Your VIP badge is present, but its saved channel record could not be verified.');
      }
      info.tracked = Boolean(grant?.managed || grant?.status === 'permanent');
      // Even a refunded, lost Add acknowledgement may have left a badge behind.
      // It must not silently become a proven Permanent VIP. A later committed
      // grant or a verified intervening absence can supersede that uncertainty.
      const unconfirmed = receipts.length >= 1000 || receipts.some((op) => {
        if (op.applied || grant?.lastOperationId === op.id) return false;
        if (op.phase === 'dispatched' && (op.mode !== 'add' || Number(op.lastFailureStatus) > 0)) return false;
        const attemptedAt = finiteTime(op.confirmedAt) || finiteTime(op.attemptedAt) || finiteTime(op.createdAt);
        if (op.recovery?.vipStatus === 'absent' && finiteTime(op.recovery.checkedAt) >= attemptedAt) return false;
        if (grant && Number(grant.revision || 0) > Number(op.baseRevision || 0) &&
            finiteTime(grant.grantedAt) > attemptedAt && String(op.broadcasterId || '') === owner) return false;
        return true;
      });
      if (unconfirmed) return uncertain('Your VIP badge is present, but the assignment or its duration still needs review. No expiry is confirmed.', 'review');
      const at = now();
      const sourceView = (type, status, detail, extra = {}) => ({ type, label: vipLabel(type), status,
        remainingSeconds: null, expiresAt: null, detail, ...extra });
      let booster = null;
      const retainedByBooster = Boolean(grant?.managed && (grant.retainedByBoosters || vipTypeOf(grant) === 'booster'));
      if (sources.length || retainedByBooster) {
        const [observations, config, connection, control] = await Promise.all([
          Promise.all(sources.map((source) => readRecord('booster_observation', source.sourceId))),
          readRecord('booster_settings', 'current'), readRecord('booster_status', 'current'), readRecord('booster_control', userId)
        ]);
        let active = false, unknown = false, graceEndsAt = 0;
        for (const [index, source] of sources.entries()) {
          if (String(source.twitchUserId || '') !== userId) return uncertain('Your VIP badge is present, but its Booster record could not be verified.');
          const observation = observations[index];
          const observedAt = finiteTime(source.observedAt);
          const relevantConnection = connection?.guildId === source.guildId &&
            (!config || connection.generation === config.generation);
          const connectionUnknown = relevantConnection && connection.guildFound !== true && Boolean(connection.lastError);
          const settingsChanged = config && (config.enabled !== true || config.guildId !== source.guildId ||
            !observation || observation.generation !== config.generation);
          const laterUnknown = observation && finiteTime(observation.lastCheckedAt) >= observedAt &&
            (observation.boosting == null || Boolean(observation.error) ||
              source.eligible && observation.boosting !== true);
          const identityUnknown = observation && (observation.twitchUserId != null && observation.twitchUserId !== userId ||
            observation.guildId != null && observation.guildId !== source.guildId);
          if (source.eligible === true) {
            if (!source.retired && observedAt > 0 && observedAt <= at + 30000 &&
                at - observedAt <= BOOSTER_OBSERVATION_MAX_AGE_MS && !connectionUnknown && !settingsChanged && !laterUnknown && !identityUnknown) active = true;
            else unknown = true;
          } else if (source.everEligible && finiteTime(source.removalAt) > at) {
            graceEndsAt = Math.max(graceEndsAt, finiteTime(source.removalAt));
            if (!source.retired && (connectionUnknown || laterUnknown || identityUnknown)) unknown = true;
          } else if (retainedByBooster && source.everEligible && !source.retired && (connectionUnknown || laterUnknown || identityUnknown)) {
            unknown = true;
          }
        }
        if (active) booster = sourceView('booster', 'active', '', { boosterStatus: 'active' });
        else if (unknown) booster = sourceView('booster', 'booster_unknown', 'Your VIP badge is present. Discord Booster eligibility is awaiting verification; no removal time is confirmed.', { boosterStatus: 'unknown' });
        else if (graceEndsAt) booster = sourceView('booster', 'booster_grace', 'The boost ended. VIP is in its removal grace period; removal still requires verification and no other active VIP benefit.',
          { boosterStatus: 'grace', boosterRemovalAt: new Date(graceEndsAt), remainingSeconds: Math.ceil((graceEndsAt - at) / 1000) });
        else if (retainedByBooster && (control?.state === 'unknown' || !sources.length)) booster = sourceView('booster', 'booster_unknown',
          'Your VIP badge is present. Booster removal is awaiting verification; no removal time is confirmed.', { boosterStatus: 'unknown' });
        if (booster) {
          if (control?.paused) booster.detail += ' Booster auto-grant is paused.';
          info.boosterStatus = booster.boosterStatus;
          info.boosterRemovalAt = booster.boosterRemovalAt || null;
        }
      }
      let base = null, pending = null;
      const managed = grant?.managed === true;
      const type = grant ? vipTypeOf(grant) : null;
      const currentRecord = grant && (managed && ['active', 'permanent', 'revoking', 'revoke_pending'].includes(grant.status) || grant.status === 'permanent');
      if (managed && !currentRecord && !['expired', 'revoked'].includes(grant.status)) return uncertain('Your VIP badge is present, but its saved benefit needs review.');
      if (!currentRecord) {
        base = sourceView('permanent', 'untracked', 'No QwertBot expiry is tracked for this existing VIP; its original assignment terms are not known.');
        info.tracked = false;
      } else if (['revoking', 'revoke_pending'].includes(grant.status)) {
        pending = sourceView(retainedByBooster ? 'booster' : type, 'removal_pending',
          'VIP removal has been requested, but your badge is still present on Twitch. Removal is pending.',
          { expiresAt: type === 'temporary' && !retainedByBooster ? publicDate(grant.expiresAt) : null });
      } else if (type === 'permanent') {
        base = sourceView('permanent', 'active', '');
      } else if (type === 'temporary' && !grant.baseEntitlementEnded) {
        const expiry = publicDate(grant.expiresAt);
        if (!expiry) return uncertain('Your VIP badge is present, but its Temporary VIP expiry could not be verified.');
        if (+expiry > at) base = sourceView('temporary', 'active', '',
          { remainingSeconds: Math.ceil((+expiry - at) / 1000), expiresAt: expiry });
        else pending = sourceView('temporary', 'expiry_pending', 'Your Temporary VIP time has ended, but your badge is still present. Expiry processing is pending.', { expiresAt: expiry });
      } else if (type === 'stream_session' && !grant.baseEntitlementEnded) {
        const [session, monitor] = await Promise.all([
          grant.sessionId ? savedSession(grant.sessionId) : null, readRecord('session_monitor', 'current')
        ]);
        if (session && (session.sessionId !== grant.sessionId || String(session.broadcasterId || '') !== owner)) {
          return uncertain('Your VIP badge is present, but its saved stream session could not be verified.');
        }
        const graceEndsAt = publicDate(session?.graceEndsAt);
        const freshAfter = at - Math.max(scanMs * 2, 120000);
        const verified = monitor?.verified === true && finiteTime(monitor.lastSuccessAt) >= freshAfter &&
          finiteTime(monitor.lastSuccessAt) <= at + 30000 && finiteTime(session?.lastCheckedAt) >= freshAfter &&
          finiteTime(session?.lastCheckedAt) <= at + 30000;
        info.sessionStatus = session?.status === 'ended' ? 'ended' : verified && ['live', 'grace'].includes(session?.status) &&
          (session.status !== 'grace' || graceEndsAt && +graceEndsAt > at) ? session.status : 'unknown';
        info.sessionGraceEndsAt = graceEndsAt;
        const extra = { sessionStatus: info.sessionStatus, sessionGraceEndsAt: graceEndsAt };
        if (info.sessionStatus === 'ended') pending = sourceView('stream_session', 'expiry_pending',
          'Your stream session has ended, but your VIP badge is still present. Expiry processing is pending.', extra);
        else if (info.sessionStatus === 'grace') base = sourceView('stream_session', 'session_grace',
          'The stream disconnected. Your VIP continues through reconnect grace and ends if this session does not resume; the grace deadline is not a guaranteed removal time.', extra);
        else if (info.sessionStatus === 'live') base = sourceView('stream_session', 'active', '', extra);
        else base = sourceView('stream_session', 'session_unknown',
          'Your VIP badge is present, but the current state of its stream session is awaiting verification. No removal time is confirmed.', extra);
      }
      if (!base && !pending && !booster && retainedByBooster) {
        pending = sourceView('booster', 'expiry_pending', 'The saved Booster benefit has ended, but your VIP badge is still present. Removal verification is pending.', { boosterStatus: 'unknown' });
        info.boosterStatus = 'unknown';
      }
      if (!base && !pending && !booster) return uncertain('Your VIP badge is present, but its current benefit could not be verified.');
      // Known Permanent/base benefits retain precedence over Booster coverage.
      // An expired base drops out of sources; its active Booster coverage wins.
      info.sources = [base, booster].filter(Boolean);
      const primary = pending?.status === 'removal_pending' ? pending : base || booster || pending;
      Object.assign(info, { type: primary.type, status: primary.status, detail: primary.detail,
        remainingSeconds: primary.remainingSeconds, expiresAt: primary.expiresAt });
      if (await broadcasterId() !== owner) { info.isVip = null; return uncertain('The channel connection changed during the VIP check. Please try again.'); }
      return info;
    } catch (_) {
      return uncertain(info.isVip === true ? 'Your VIP badge is present, but its saved benefit could not be verified. Please try again shortly.'
        : 'VIP status could not be verified. Please try again shortly.');
    }
  }

  return getViewerVipInfo;
}

module.exports = { createVipInfoReader };
