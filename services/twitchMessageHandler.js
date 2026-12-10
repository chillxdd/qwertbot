const { setViewerProfileOptOut, syncViewerIdentity, recordViewerCommandUsage } = require('./viewerProfiles');
const { parseLoreDirective, tryHandleLoreDirective, consumeOwnResponse: consumeLoreDirectiveResponse } = require('./loreDirectives');
const { detectPromptInjection } = require('./promptSecurity');
const { identityFromTwitchTags, sharedChatOriginFromTwitchTags, isSharedChatGuest } = require('./sourceRecords');

const { COMMANDS_URL } = require('../config/app');
const KNOWN_BOT_COMMANDS = new Set(['!commands', '!recap', '!stoprecap', '!startrecap', '!optout', '!optin', '!repin', '!unpin', '!last', '!setlast', '!cliplast', '!textlast', '!clip', '!vipinfo']);
const POKEMON_COMMUNITY_GAME_USERNAMES = new Set(['pokemoncommunitygame']);
const NIGHTBOT_RESPONSE_WINDOW = 5000;
const PROFILE_COMMAND_EXCLUSIONS = new Set(['!commands', '!optout', '!optin', '!startrecap', '!stoprecap', '!repin', '!unpin', '!last', '!setlast', '!cliplast', '!textlast', '!clip', '!vipinfo']);
const TAGGED_RECAP_CONTEXT_EXCLUDED_REASONS = new Set(['cooldown', 'prompt_injection_blocked', 'ai_failure']);

function getCommandName(message) {
  return String(message || '').trim().split(/\s+/)[0].toLowerCase();
}

function isKnownBotCommand(message) {
  return KNOWN_BOT_COMMANDS.has(getCommandName(message));
}

function isPokemonCommunityGameCommand(message) {
  return getCommandName(message).startsWith('!poke');
}

function isModOrBroadcaster(tags = {}) {
  // Never inherit moderator/broadcaster authority from another room in
  // Twitch Shared Chat. Staff-only controls must be invoked from Qwert's own
  // room, where the destination-room badges are authoritative.
  if (isSharedChatGuest({ tags })) return false;
  const badges = tags.badges || {};
  return badges.broadcaster === '1' || tags.mod === true || tags.mod === '1' || tags.mod === 1 || badges.moderator === '1';
}

function extractReplyContext(tags = {}) {
  const parentMessageId = String(tags['reply-parent-msg-id'] || '').trim();
  const parentBody = String(tags['reply-parent-msg-body'] || '').trim();
  const parentDisplayName = String(
    tags['reply-parent-display-name'] || tags['reply-parent-user-login'] || ''
  ).trim();
  const parentUserLogin = String(tags['reply-parent-user-login'] || '').trim();
  const parentUserId = String(tags['reply-parent-user-id'] || '').trim();

  if (!parentMessageId && !parentBody && !parentDisplayName && !parentUserLogin) return null;

  return {
    parentMessageId,
    parentBody,
    parentDisplayName,
    parentUserLogin,
    parentUserId
  };
}

function createTwitchMessageHandler({ getRecapManager, getCustomCommandManager, getChatTimerManager, getBotPersonalityManager, getPersistentPinManager = null, getClipCommandManager = null, getVipInfoCommandManager = null, getNativeCommandResponse = null, sendMessage, botUsername, summaryPrefix }) {
  let pendingBangMessageId = 0;
  const pendingBangMessages = [];

  function isBotHourlyRecap(username, message) {
    const normalizedUsername = String(username || '').toLowerCase().trim();
    const normalizedMessage = String(message || '').trim().toLowerCase();
    return Boolean(
      botUsername &&
      normalizedUsername === botUsername &&
      normalizedMessage.startsWith(String(summaryPrefix || '').toLowerCase())
    );
  }

  function removePendingBangMessage(id) {
    const index = pendingBangMessages.findIndex((item) => item.id === id);
    if (index !== -1) pendingBangMessages.splice(index, 1);
  }

  function recordPending(candidate) {
    const recapManager = getRecapManager();
    if (!recapManager) return false;
    return recapManager.recordChatMessage({
      displayName: candidate.displayName,
      rawMessage: candidate.rawMessage,
      tags: candidate.tags || {},
      author: identityFromTwitchTags(candidate.tags || {}, candidate.displayName),
      twitchMessageId: candidate.tags?.id || candidate.tags?.['message-id'] || '',
      timestamp: candidate.tags?.['tmi-sent-ts'] || candidate.createdAt || Date.now(),
      replyTo: extractReplyContext(candidate.tags || {})
    });
  }


  function recordCommandBehavior({ channel, username, displayName, tags = {}, rawMessage, streamLive = false, recognized = true }) {
    // Guest-origin Shared Chat behavior is valid current-stream context, but must
    // never become a permanent GeneralQwert Viewer Profile command habit.
    if (isSharedChatGuest({ tags })) return;
    const command = getCommandName(rawMessage);
    if (!command.startsWith('!') || PROFILE_COMMAND_EXCLUSIONS.has(command) || command.startsWith('!poke')) return;
    void recordViewerCommandUsage(channel, {
      username,
      displayName,
      twitchUserId: tags['user-id'] || '',
      command,
      streamLive,
      recognized
    }).catch((err) => {
      console.error(`[Viewer Profiles] Could not record command usage ${command} for ${displayName}:`, err?.message || err);
    });
  }

  function queuePotentialFakeCommand({ channel, username, displayName, tags, rawMessage, streamLive }) {
    pendingBangMessageId++;
    const pending = {
      id: pendingBangMessageId,
      username: String(username || '').toLowerCase().trim(),
      displayName,
      rawMessage,
      channel,
      tags,
      streamLive,
      createdAt: Date.now(),
      timer: null
    };

    pending.timer = setTimeout(() => {
      removePendingBangMessage(pending.id);
      // Nobody handled this bang command inside the response window, so count
      // it as an unrecognized/fake command behavior before preserving it as chat.
      recordCommandBehavior({ ...pending, recognized: false });
      recordPending(pending);
    }, NIGHTBOT_RESPONSE_WINDOW);

    pendingBangMessages.push(pending);
  }

  function handleNightbotResponse(nightbotMessage) {
    const now = Date.now();

    for (let i = pendingBangMessages.length - 1; i >= 0; i--) {
      const candidate = pendingBangMessages[i];
      if (now - candidate.createdAt > NIGHTBOT_RESPONSE_WINDOW) {
        clearTimeout(candidate.timer);
        pendingBangMessages.splice(i, 1);
        recordCommandBehavior({ ...candidate, recognized: false });
        recordPending(candidate);
      }
    }

    if (pendingBangMessages.length === 0) return;

    const lowerNightbotMessage = String(nightbotMessage || '').toLowerCase();
    let candidateIndex = -1;

    for (let i = pendingBangMessages.length - 1; i >= 0; i--) {
      const candidate = pendingBangMessages[i];
      if (candidate.username && lowerNightbotMessage.includes(`@${candidate.username}`)) {
        candidateIndex = i;
        break;
      }
    }

    if (candidateIndex === -1) candidateIndex = pendingBangMessages.length - 1;
    const candidate = pendingBangMessages[candidateIndex];
    clearTimeout(candidate.timer);
    pendingBangMessages.splice(candidateIndex, 1);
    recordCommandBehavior(candidate);
    console.log(`[Recap] Nightbot responded to ${candidate.rawMessage}; command excluded from recap logs.`);
  }

  async function handleNativeCommand({
    channel,
    rawMessage,
    displayName,
    tags = {},
    username = String(tags.username || '').toLowerCase().trim(),
    streamLive = false,
    trackBehavior = false,
    systemInvocation = false
  }) {
    const message = String(rawMessage || '').trim();
    const lowerMsg = message.toLowerCase();
    const commandName = getCommandName(message);
    const normalizedDisplayName = String(displayName || tags['display-name'] || tags.username || 'viewer');

    if (commandName === '!vipinfo') {
      const manager = typeof getVipInfoCommandManager === 'function' ? getVipInfoCommandManager() : null;
      if (!manager) return { matched: true, responded: false, executed: false,
        excludeProfileBehavior: true, reason: 'native_command_unavailable' };
      try {
        return { ...await manager.handleMessage({ channel, rawMessage: message,
          displayName: normalizedDisplayName, tags, systemInvocation }), matched: true,
        excludeProfileBehavior: true };
      } catch (err) {
        console.error('[VIP Info] Native command failed:', err?.code || 'command_unavailable');
        return { matched: true, responded: false, executed: false,
          excludeProfileBehavior: true, reason: 'native_command_error' };
      }
    }

    if (['!last', '!setlast', '!cliplast', '!textlast', '!clip'].includes(commandName)) {
      const clipCommandManager = typeof getClipCommandManager === 'function' ? getClipCommandManager() : null;
      if (!clipCommandManager) {
        return { matched: true, responded: false, executed: false, reason: 'native_command_unavailable' };
      }

      try {
        const result = await clipCommandManager.handleMessage({
          channel,
          rawMessage: message,
          displayName: normalizedDisplayName,
          tags,
          isModOrBroadcaster: isModOrBroadcaster(tags)
        });
        return {
          ...result,
          matched: true,
          executed: Boolean(result?.responded)
        };
      } catch (err) {
        console.error(`[Clips] Native clip command failed for ${normalizedDisplayName}:`, err?.message || err);
        return { matched: true, responded: false, executed: false, reason: 'native_command_error' };
      }
    }

    if (!isKnownBotCommand(message)) return { matched: false };

    if (lowerMsg === '!commands' || lowerMsg.startsWith('!commands ')) {
      if (typeof sendMessage !== 'function') {
        return { matched: true, responded: false, executed: false, reason: 'native_command_unavailable' };
      }
      const text = typeof getNativeCommandResponse === 'function'
        ? await getNativeCommandResponse('commands', 'response', { user: normalizedDisplayName })
        : `All SqwertArmyBot commands: ${COMMANDS_URL}`;
      if (text) {
        const result = await sendMessage(channel, text);
        return { matched: true, responded: true, executed: true, reason: 'success', message: text, sendMethod: result?.method || 'native' };
      }
      return { matched: true, responded: false, executed: true, reason: 'empty_response' };
    }

    if (lowerMsg === '!repin' || lowerMsg === '!unpin') {
      if (!isModOrBroadcaster(tags)) {
        return { matched: true, responded: false, executed: false, reason: 'unauthorized' };
      }
      const persistentPinManager = typeof getPersistentPinManager === 'function' ? getPersistentPinManager() : null;
      if (!persistentPinManager) {
        return { matched: true, responded: false, executed: false, reason: 'native_command_unavailable' };
      }
      try {
        if (lowerMsg === '!repin') await persistentPinManager.repin?.();
        else await persistentPinManager.unpin?.();
        // Built-in pin controls are intentionally silent in chat.
        return { matched: true, responded: false, executed: true, reason: 'success', sendMethod: 'native' };
      } catch (err) {
        console.error(`[Persistent Pin] ${lowerMsg} command failed:`, err?.message || err);
        return { matched: true, responded: false, executed: false, reason: 'native_command_error' };
      }
    }

    if (lowerMsg === '!optout' || lowerMsg === '!optin') {
      const optingOut = lowerMsg === '!optout';
      try {
        const result = await setViewerProfileOptOut(channel, {
          username,
          displayName: normalizedDisplayName,
          twitchUserId: tags['user-id'] || '',
          optedOut: optingOut
        });
        let text = '';
        let sendResult = null;
        if (typeof sendMessage === 'function') {
          const command = optingOut ? 'optout' : 'optin';
          const variant = optingOut ? 'success' : (result?.reactivated ? 'reactivated' : 'fresh');
          text = typeof getNativeCommandResponse === 'function'
            ? await getNativeCommandResponse(command, variant, { user: normalizedDisplayName, retentionDays: 30 })
            : (optingOut
              ? `@${normalizedDisplayName}, you've opted out of Viewer Profiles. Learning and profile use stop immediately. Your existing profile will be deleted after 30 days unless you opt back in.`
              : result?.reactivated
                ? `@${normalizedDisplayName}, you've opted back into Viewer Profiles. Your existing profile has been reactivated.`
                : `@${normalizedDisplayName}, you've opted back into Viewer Profiles. A new profile can now be learned over time.`);
          if (text) sendResult = await sendMessage(channel, text);
        }
        return {
          matched: true,
          responded: Boolean(text),
          executed: true,
          reason: 'success',
          message: text,
          sendMethod: sendResult?.method || 'native'
        };
      } catch (err) {
        console.error(`[Viewer Profiles] Failed to process ${lowerMsg} for ${normalizedDisplayName}:`, err?.message || err);
        let text = '';
        let sendResult = null;
        if (typeof sendMessage === 'function') {
          const command = optingOut ? 'optout' : 'optin';
          text = typeof getNativeCommandResponse === 'function'
            ? await getNativeCommandResponse(command, 'error', { user: normalizedDisplayName, retentionDays: 30 })
            : `@${normalizedDisplayName}, I couldn't update your Viewer Profile preference right now. Please try again later.`;
          if (text) sendResult = await sendMessage(channel, text);
        }
        return {
          matched: true,
          responded: Boolean(text),
          executed: false,
          reason: 'native_command_error',
          message: text,
          sendMethod: sendResult?.method || 'native'
        };
      }
    }

    const recapManager = typeof getRecapManager === 'function' ? getRecapManager() : null;
    if (!recapManager) {
      return { matched: true, responded: false, executed: false, reason: 'native_command_unavailable' };
    }

    if (lowerMsg === '!stoprecap') {
      if (!isModOrBroadcaster(tags)) {
        return { matched: true, responded: false, executed: false, reason: 'unauthorized' };
      }
      await recapManager.stopRecap({ channel, displayName: normalizedDisplayName });
      return { matched: true, responded: false, executed: true, reason: 'success', sendMethod: 'native' };
    }

    if (lowerMsg === '!startrecap') {
      if (!isModOrBroadcaster(tags)) {
        return { matched: true, responded: false, executed: false, reason: 'unauthorized' };
      }
      await recapManager.startRecap({ channel, displayName: normalizedDisplayName });
      return { matched: true, responded: false, executed: true, reason: 'success', sendMethod: 'native' };
    }

    if (lowerMsg === '!recap' || lowerMsg.startsWith('!recap ')) {
      if (trackBehavior) {
        recordCommandBehavior({ channel, username, displayName: normalizedDisplayName, tags, rawMessage: message, streamLive });
      }
      await recapManager.handleRecapCommand({ channel, displayName: normalizedDisplayName });
      return { matched: true, responded: false, executed: true, reason: 'success', sendMethod: 'native' };
    }

    return { matched: true, responded: false, executed: false, reason: 'native_command_unhandled' };
  }

  async function handleMessage(channel, tags = {}, message) {
    const recapManager = getRecapManager();
    if (!recapManager) return;

    const streamLive = Boolean(recapManager.getStatus?.().streamLive);
    const rawMessage = String(message || '').trim();
    const username = String(tags.username || '').toLowerCase().trim();
    const displayName = tags['display-name'] || tags.username || 'viewer';
    const replyContext = extractReplyContext(tags);
    const sharedChatOrigin = sharedChatOriginFromTwitchTags(tags);
    const requesterIsSharedChatGuest = isSharedChatGuest({ sharedChat: sharedChatOrigin });
    let sourceRecorded = false;
    const recordViewerSource = () => {
      if (sourceRecorded) return true;
      const recorded = recapManager.recordChatMessage({
        displayName,
        rawMessage,
        tags,
        author: identityFromTwitchTags(tags, displayName),
        twitchMessageId: tags.id || tags['message-id'] || '',
        sourceMessageId: sharedChatOrigin.sourceMessageId || '',
        timestamp: tags['tmi-sent-ts'] || Date.now(),
        replyTo: replyContext,
        sharedChat: sharedChatOrigin
      });
      if (recorded) sourceRecorded = true;
      return recorded;
    };

    if (username === 'nightbot') {
      handleNightbotResponse(rawMessage);
      return;
    }

    if (username === 'streamelements') return;
    if (POKEMON_COMMUNITY_GAME_USERNAMES.has(username)) return;
    if (isPokemonCommunityGameCommand(rawMessage)) return;
    if (isBotHourlyRecap(username, rawMessage)) return;

    // Twitch user ID is the stable viewer identity. Keep an existing Viewer Profile
    // synchronized with the mutable login/display name before any Tagged Question or
    // learning path can use it. The service caches stable identities, so this does not
    // become a Mongo query on every message once a viewer is synchronized.
    if (!requesterIsSharedChatGuest) {
      try {
        await syncViewerIdentity(channel, {
          username,
          displayName,
          twitchUserId: tags['user-id'] || ''
        });
      } catch (err) {
        console.error(`[Viewer Profiles] Could not synchronize Twitch identity for ${displayName}:`, err?.message || err);
      }
    }

    const customCommandManager = typeof getCustomCommandManager === 'function' ? getCustomCommandManager() : null;
    const chatTimerManager = typeof getChatTimerManager === 'function' ? getChatTimerManager() : null;
    const botPersonalityManager = typeof getBotPersonalityManager === 'function' ? getBotPersonalityManager() : null;
    const persistentPinManager = typeof getPersistentPinManager === 'function' ? getPersistentPinManager() : null;
    const vipInfoCommandManager = typeof getVipInfoCommandManager === 'function' ? getVipInfoCommandManager() : null;

    if (username === botUsername) {
      if (customCommandManager?.consumeOwnResponse(rawMessage)) return;
      if (chatTimerManager?.consumeOwnResponse(rawMessage)) return;
      if (botPersonalityManager?.consumeOwnResponse(rawMessage)) return;
      if (persistentPinManager?.consumeOwnResponse(rawMessage)) return;
      if (vipInfoCommandManager?.consumeOwnResponse?.(rawMessage)) return;
      if (consumeLoreDirectiveResponse(rawMessage)) return;

      // Native replies or any other bot-authored chat that reaches this point may
      // help explain viewer conversation, but it is never ordinary participant chat.
      recapManager.recordBotContextMessage?.({
        displayName,
        rawMessage,
        author: identityFromTwitchTags(tags, displayName, { isBot: true }),
        twitchMessageId: tags.id || tags['message-id'] || '',
        timestamp: tags['tmi-sent-ts'] || Date.now(),
        replyTo: replyContext
      });
      return;
    }

    // Count real viewer chat once for timer activity gates. Bot/system messages were filtered above.
    chatTimerManager?.recordViewerActivity?.();

    // VIP lookup text (including an extra @mention or question mark) is never
    // an AI prompt or viewer-lore source. Aliases enter this same native handler.
    if (getCommandName(rawMessage) === '!vipinfo') {
      return handleNativeCommand({ channel, rawMessage, displayName, tags, username, streamLive });
    }

    // Record a recognized trusted lore directive immediately, before its AI
    // extraction runs. This preserves Twitch chronology even when extraction takes
    // several seconds and later messages arrive in the meantime.
    const potentialLoreDirective = isModOrBroadcaster(tags) && parseLoreDirective(rawMessage, botUsername).matched;
    if (potentialLoreDirective) recordViewerSource();

    // A trusted mod/broadcaster can explicitly ask the bot to save/remember Stream Lore
    // by tagging it without a trailing question mark. This is a separate side-path from
    // Tagged Questions. Recognized directives still remain ordinary recap/session-memory
    // source, but only the directive handler can create an immediate pending lore proposal.
    try {
      const loreDirectiveResult = await tryHandleLoreDirective({
        channel,
        rawMessage,
        displayName,
        tags,
        botUsername,
        recapManager,
        sendMessage
      });
      if (loreDirectiveResult?.matched) {
        recordViewerSource();
        return;
      }
    } catch (err) {
      console.error(`[Lore Directive] Unexpected directive handler failure for ${displayName}:`, err?.message || err);
      recordViewerSource();
      return;
    }

    if (botPersonalityManager) {
      const parsedTaggedQuestion = botPersonalityManager.parseTaggedQuestion?.(rawMessage) || null;
      if (parsedTaggedQuestion && !detectPromptInjection(parsedTaggedQuestion).block) {
        // Same chronology rule as lore directives: persist the asker before the
        // potentially slow model call, not after the answer returns.
        recordViewerSource();
      }
      try {
        const personalityResult = await botPersonalityManager.handleTaggedQuestion({
          rawMessage,
          displayName,
          tags,
          // Reply to the viewer's current message, while separately passing the
          // Twitch reply-parent metadata as conversational context for AskAI.
          replyParentMessageId: tags.id || tags['message-id'] || '',
          replyContext,
          sharedChatOrigin
        });
        if (personalityResult?.matched) {
          // Tagged questions are normally organic viewer chat and remain part of
          // recap/session-memory source. Explicit prompt-injection attempts are
          // intentionally excluded so malicious instruction text cannot poison
          // later AI context after the direct attack has already been blocked.
          if (personalityResult?.reason !== 'prompt_injection_blocked') {
            recordViewerSource();

            // A successful normal Tagged Question answer is useful to understand
            // what viewers react to later in the hour. Record it separately as
            // context-only so the public recap can use its meaning without turning
            // SqwertArmyBot/Oakbot into a recap participant. Cooldown, security,
            // and failure boilerplate remain operational noise.
            if (
              personalityResult.responded &&
              personalityResult.message &&
              !TAGGED_RECAP_CONTEXT_EXCLUDED_REASONS.has(String(personalityResult.reason || '').trim())
            ) {
              recapManager.recordBotContextMessage?.({
                displayName: botUsername || 'SqwertArmyBot',
                rawMessage: personalityResult.message,
                timestamp: Date.now(),
                replyTo: {
                  messageId: String(tags.id || tags['message-id'] || ''),
                  text: rawMessage,
                  author: identityFromTwitchTags(tags, displayName)
                },
                metadata: {
                  source: 'tagged_question',
                  askerUserId: String(tags['user-id'] || ''),
                  requesterSharedChat: sharedChatOrigin
                }
              });
            }
          }
          return;
        }
      } catch (err) {
        console.error(`[Tagged Questions] Failed while answering tagged question from ${displayName}:`, err?.message || err);
        recordViewerSource();
        return;
      }
    }

    const nativeResult = await handleNativeCommand({
      channel,
      rawMessage,
      displayName,
      tags,
      username,
      streamLive,
      trackBehavior: true
    });
    if (nativeResult?.matched) return nativeResult;

    if (customCommandManager) {
      try {
        const customResult = await customCommandManager.handleMessage({ rawMessage, displayName, tags });
        if (customResult?.matched) {
          // Explicit !commands are operational noise and stay out of recap logs.
          // Inline triggers are still normal viewer chat, so preserve the source message.
          if (customResult.triggerType === 'inline') {
            recordViewerSource();
          } else if (customResult.triggerType === 'command' && !customResult.excludeProfileBehavior) {
            recordCommandBehavior({ channel, username, displayName, tags, rawMessage, streamLive });
          }
          return;
        }
      } catch (err) {
        console.error(`[Custom Commands] Failed while handling ${rawMessage}:`, err?.message || err);
        // If a known custom command failed to send, avoid feeding the command text to Gemini.
        if (rawMessage.startsWith('!')) return;
      }
    }

    if (rawMessage.startsWith('!')) {
      queuePotentialFakeCommand({ channel, username, displayName, tags, rawMessage, streamLive });
      return;
    }

    recordViewerSource();
  }

  return { handleMessage, handleNativeCommand };
}

module.exports = {
  createTwitchMessageHandler,
  isPokemonCommunityGameCommand,
  extractReplyContext
};
