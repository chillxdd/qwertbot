'use strict';

// Read-only projections for the VIP Manager WebUI; never mutate a grant or redemption.
const { DEFAULT_VIP_RESPONSES, normalizeVipResponses } = require('./vipResponses');
const { finiteTime, vipTypeOf, isPointsRedemption, TERMINAL_STATES, VERIFICATION_MAX_AGE_MS, LEGACY_RESPONSES, effectiveRewardResponses } = require('./vipPolicy');

function operationView(op, notices = [], now = Date.now) {
  const applied = op.applied === true || op.phase === 'applied';
  const terminal = TERMINAL_STATES.includes(op.status);
  const vipType = vipTypeOf(op);
  const recovery = op.recovery || { verificationId: '', checkedAt: null, vipStatus: 'unknown', redemptionStatus: 'UNKNOWN', vipError: '', redemptionError: '' };
  const fresh = Boolean(recovery.verificationId && !recovery.stale && finiteTime(recovery.checkedAt) > 0 && now() - finiteTime(recovery.checkedAt) <= VERIFICATION_MAX_AGE_MS);
  const uncertain = !applied && op.phase === 'dispatched' && op.mode === 'add' && ['review', 'granting'].includes(op.status);
  const queueOpen = recovery.redemptionStatus === 'UNFULFILLED' || (!isPointsRedemption(op) && recovery.redemptionStatus === 'NOT_APPLICABLE');
  const canConfirm = uncertain && fresh && queueOpen && recovery.vipStatus === 'present' && recovery.confirmationEligible === true;
  const canRetry = !terminal && ['pending', 'granting', 'review', 'refund_pending', 'fulfill_pending'].includes(op.status) &&
    (!uncertain || (fresh && queueOpen && recovery.vipStatus === 'absent')) && !(op.status === 'review' && applied);
  let recoveryReason = '';
  if (terminal) {
    if (op.status === 'canceled' || op.status === 'refunded') recoveryReason = 'Twitch canceled this redemption and returned its points. Any unconfirmed existing VIP was left unchanged.';
    else if (op.status === 'external_fulfilled') recoveryReason = 'Twitch already fulfilled this redemption. It cannot be refunded through the reward queue; check any unconfirmed VIP manually.';
    if (op.sessionQuotaHeld) recoveryReason += ' Its original stream-session winner slot remains reserved until Twitch confirms that the unconfirmed VIP is absent.';
  } else if (uncertain) {
    if (!fresh) recoveryReason = 'Verify Twitch status before choosing how to resolve the unconfirmed assignment.';
    else if (recovery.vipStatus === 'unknown' || !queueOpen) recoveryReason = 'Current Twitch status could not be confirmed. Verify again before confirming or retrying VIP assignment.';
    else if (recovery.vipStatus === 'absent') recoveryReason = 'The viewer is currently not a VIP. Retry can attempt this request again.';
    else if (canConfirm) recoveryReason = 'Twitch shows the viewer as a VIP, but membership alone does not prove who assigned it. Confirm only if this badge belongs to this request.';
    else recoveryReason = 'The saved VIP changed after this request. Confirming it would overwrite another grant, so review it manually.';
    if (vipType === 'stream_session' && fresh && recovery.sessionEligible === false) recoveryReason = recovery.sessionError || 'The original stream session is not confirmed live. This request cannot be transferred to a later session.';
    if (vipType === 'booster' && fresh && recovery.boosterEligible === false) recoveryReason = recovery.boosterError || 'The current Booster entitlement could not be confirmed. No VIP was adopted.';
  } else if (op.status === 'review' && applied) recoveryReason = 'VIP was already assigned, but its saved state conflicts with recovery. Review it manually; QwertBot will not apply it again.';
  return { redemptionId: op.id, source: op.source || 'redemption', rewardId: op.rewardId || '',
    rewardTitle: op.rewardTitle || 'Manual VIP', userId: op.userId, username: op.username,
    displayName: op.displayName || op.username, status: op.status, twitchStatus: op.twitchStatus || '',
    vipType, durationAmount: op.durationAmount ?? null, durationUnit: op.durationUnit ?? null, durationSeconds: op.durationSeconds ?? null,
    sessionId: op.sessionId || null, sessionStartedAt: op.sessionStartedAt || null, sessionQuotaHeld: op.sessionQuotaHeld === true,
    firstCollectionEndsAt: op.firstCollectionEndsAt || null,
    redeemedAt: op.redeemedAt || op.createdAt, expiresAt: applied || op.phase === 'confirmed' ? op.plannedExpiresAt || null : null,
    lastError: op.lastError || '', recovery: { ...recovery, stale: !fresh }, recoveryReason,
    confirmation: op.confirmation ? { confirmedAt: op.confirmation.confirmedAt, actor: op.confirmation.actor,
      verificationId: op.confirmation.verificationId } : null,
    failureReason: op.failureReason || '', responseNotices: notices.map((row) => ({ outcome: row.outcome, status: row.status,
      lastError: row.lastError || '', sentAt: row.sentAt || null, availableAt: row.availableAt || null, createdAt: row.createdAt })),
    canVerify: !terminal || op.status === 'external_fulfilled' || op.sessionQuotaHeld === true, canConfirm, canRetry,
    canReject: !terminal && !applied && op.phase !== 'confirmed' && !['fulfill_pending'].includes(op.status) &&
      !['CANCELED', 'FULFILLED'].includes(recovery.redemptionStatus) };
}
function rewardView(saved, remote, settings = {}) {
  return { rewardId: saved?.rewardId || remote?.id, title: remote?.title ?? saved?.title ?? '',
    prompt: remote?.prompt ?? saved?.prompt ?? '', cost: remote?.cost ?? saved?.cost ?? 0,
    configured: Boolean(saved), enabled: remote?.is_enabled ?? saved?.enabled ?? false,
    paused: remote?.is_paused ?? saved?.paused ?? false,
    manualPaused: saved?.paused === true, autoPausedReason: saved?.autoPausedReason || '',
    vipType: vipTypeOf(saved), durationAmount: vipTypeOf(saved) !== 'temporary' ? null : saved?.durationAmount ?? 7,
    durationUnit: vipTypeOf(saved) !== 'temporary' ? null : saved?.durationUnit ?? 'days',
    durationSeconds: vipTypeOf(saved) !== 'temporary' ? null : saved?.durationSeconds ?? 604800,
    responseMode: saved?.responseMode || (saved ? 'override' : 'inherit'),
    responses: normalizeVipResponses(saved?.responses || {}, saved ? LEGACY_RESPONSES : DEFAULT_VIP_RESPONSES),
    effectiveResponses: effectiveRewardResponses(saved, settings),
    globalCooldownSeconds: remote ? (remote.global_cooldown_setting?.is_enabled ? remote.global_cooldown_setting.global_cooldown_seconds : 0) : saved?.globalCooldownSeconds || 0,
    maxRedemptionsEnabled: saved?.maxRedemptionsEnabled === true, maxRedemptions: saved?.maxRedemptions ?? 10,
    autoPausePending: saved?.autoPausePending === true,
    maxPerStream: vipTypeOf(saved) === 'stream_session' ? saved?.maxPerStream ?? 1 : remote ? (remote.max_per_stream_setting?.is_enabled ? remote.max_per_stream_setting.max_per_stream : 0) : saved?.maxPerStream || 0,
    maxPerUserPerStream: remote ? (remote.max_per_user_per_stream_setting?.is_enabled ? remote.max_per_user_per_stream_setting.max_per_user_per_stream : 0) : saved?.maxPerUserPerStream || 0,
    lastError: remote?.should_redemptions_skip_request_queue ? 'This reward skips the request queue on Twitch. Save it here to restore refundable redemptions.' : saved?.autoPauseError || saved?.lastError || '' };
}

module.exports = { operationView, rewardView };
