const CustomCommand = require('../models/CustomCommand');
const CustomCommandSettings = require('../models/CustomCommandSettings');
const { getFollowInfo: getTwitchFollowInfo, formatFollowAge, formatFollowDate } = require('./twitchFollowers');
const { getGameInfo: getTwitchGameInfo } = require('./twitchChannels');
const { isSharedChatGuest } = require('./sourceRecords');

const { createOwnResponseTracker } = require('../shared/ownResponseTracker');
const MAX_COMMAND_NAME_LENGTH = 80;
const MAX_PUBLIC_DESCRIPTION_LENGTH = 300;
const MAX_TRIGGER_LENGTH = 120;
const MAX_TRIGGERS = 25;
const MAX_RESPONSES = 25;
const MAX_RESPONSE_LENGTH = 500;
const MAX_COOLDOWN_SECONDS = 86400;
const MAX_RESPONSE_DELAY_SECONDS = 30;
const DEFAULT_COMMAND_COOLDOWN_SECONDS = 5;
const DEFAULT_GLOBAL_COOLDOWN_SECONDS = 5;
const RESERVED_COMMANDS = new Set(['!commands', '!recap', '!startrecap', '!stoprecap', '!optout', '!optin', '!repin', '!unpin', '!last', '!setlast', '!cliplast', '!textlast', '!clip', '!vipinfo']);
const USER_LEVELS = ['everyone', 'subscriber', 'twitch_vip', 'moderator', 'owner'];
const RESPONSE_MODES = ['equal', 'weighted', 'ifelse', 'all'];
const { normalizeInterResponseDelay, sequenceDelayMs, MAX_SEQUENCE_ACTIONS } = require('../shared/commandSequence');
const SEND_AS_MODES = ['chat', 'reply', 'announcement', 'custom_command'];
const MAX_CUSTOM_COMMAND_CHAIN_DEPTH = 10;
const ANNOUNCEMENT_COLORS = ['primary', 'blue', 'green', 'orange', 'purple'];

function normalizeTrigger(triggerType, value) {
  let trigger = String(value || '').trim().replace(/\s+/g, ' ');
  if (triggerType === 'command') {
    trigger = trigger.split(/\s+/)[0] || '';
    if (trigger && !trigger.startsWith('!')) trigger = `!${trigger}`;
  }
  return trigger.toLowerCase();
}

function normalizeResponseCondition(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  const first = raw.split(/\s+/)[0] || '';
  return first.replace(/^[^a-z0-9_@-]+|[^a-z0-9_@-]+$/gi, '');
}

function normalizeTriggerEntry(input = {}) {
  const triggerType = input.triggerType === 'inline' ? 'inline' : 'command';
  const rawTrigger = String(input.trigger || '').trim().replace(/\s+/g, ' ');
  const normalizedTrigger = normalizeTrigger(triggerType, rawTrigger);

  if (!normalizedTrigger) throw new Error('Trigger cannot be empty.');
  if (normalizedTrigger.length > MAX_TRIGGER_LENGTH) throw new Error(`Trigger cannot exceed ${MAX_TRIGGER_LENGTH} characters.`);

  if (triggerType === 'command') {
    if (!/^![a-z0-9_][a-z0-9_-]*$/i.test(normalizedTrigger)) {
      throw new Error('Command triggers must look like !command and may use letters, numbers, underscores, or hyphens.');
    }
    if (RESERVED_COMMANDS.has(normalizedTrigger)) {
      throw new Error(`${normalizedTrigger} is reserved by SqwertArmyBot.`);
    }
    if (normalizedTrigger.startsWith('!poke')) {
      throw new Error('Commands beginning with !poke are reserved for the Pokemon Community Game filter.');
    }
  }

  return {
    triggerType,
    trigger: triggerType === 'command' ? normalizedTrigger : rawTrigger,
    normalizedTrigger
  };
}

function getTriggers(command = {}) {
  if (Array.isArray(command.triggers) && command.triggers.length) {
    return command.triggers.map((entry) => ({
      triggerType: entry.triggerType === 'inline' ? 'inline' : 'command',
      trigger: String(entry.trigger || ''),
      normalizedTrigger: String(entry.normalizedTrigger || normalizeTrigger(entry.triggerType, entry.trigger))
    })).filter((entry) => entry.normalizedTrigger);
  }

  if (command.trigger || command.normalizedTrigger) {
    const triggerType = command.triggerType === 'inline' ? 'inline' : 'command';
    const trigger = String(command.trigger || command.normalizedTrigger || '');
    const normalizedTrigger = String(command.normalizedTrigger || normalizeTrigger(triggerType, trigger));
    if (normalizedTrigger) return [{ triggerType, trigger, normalizedTrigger }];
  }

  return [];
}

function validateAndNormalizeInput(input = {}) {
  const name = String(input.name || '').trim().replace(/\s+/g, ' ');
  if (!name) throw new Error('Command name cannot be empty.');
  if (name.length > MAX_COMMAND_NAME_LENGTH) throw new Error(`Command name cannot exceed ${MAX_COMMAND_NAME_LENGTH} characters.`);

  const publicDescription = String(input.publicDescription || '').replace(/\s+/g, ' ').trim();
  if (publicDescription.length > MAX_PUBLIC_DESCRIPTION_LENGTH) {
    throw new Error(`Public description cannot exceed ${MAX_PUBLIC_DESCRIPTION_LENGTH} characters.`);
  }

  const rawTriggers = Array.isArray(input.triggers) && input.triggers.length
    ? input.triggers
    : [{ triggerType: input.triggerType, trigger: input.trigger }];

  if (rawTriggers.length > MAX_TRIGGERS) throw new Error(`A custom command can have at most ${MAX_TRIGGERS} triggers.`);
  const triggers = rawTriggers.map(normalizeTriggerEntry);
  if (!triggers.length) throw new Error('Add at least one trigger.');

  const seen = new Set();
  for (const trigger of triggers) {
    const key = `${trigger.triggerType}:${trigger.normalizedTrigger}`;
    if (seen.has(key)) throw new Error(`Duplicate trigger: ${trigger.trigger}.`);
    seen.add(key);
  }

  const responses = (Array.isArray(input.responses) ? input.responses : [])
    .map((value) => String(value || '').trim())
    .filter(Boolean);

  if (responses.length < 1) throw new Error('Add at least one response.');
  if (responses.length > MAX_RESPONSES) throw new Error(`A command can have at most ${MAX_RESPONSES} responses.`);
  for (const response of responses) {
    if (response.length > MAX_RESPONSE_LENGTH) {
      throw new Error(`Each response can contain at most ${MAX_RESPONSE_LENGTH} characters.`);
    }
  }

  const responseMode = RESPONSE_MODES.includes(String(input.responseMode || '').toLowerCase())
    ? String(input.responseMode).toLowerCase()
    : 'equal';
  const rawWeights = Array.isArray(input.responseWeights) ? input.responseWeights : [];
  const responseWeights = responses.map((_, index) => {
    const value = Number(rawWeights[index] ?? 1);
    if (Number.isFinite(value) && value >= 0) return value;
    return responseMode === 'weighted' ? NaN : 1;
  });
  if (responseMode === 'weighted') {
    if (responseWeights.some((value) => !Number.isFinite(value) || value < 0)) {
      throw new Error('Every response weight must be a number greater than or equal to 0.');
    }
    if (!responseWeights.some((value) => value > 0)) {
      throw new Error('Weighted responses need at least one response with a weight greater than 0.');
    }
  }

  const rawConditions = Array.isArray(input.responseConditions) ? input.responseConditions : [];
  const responseConditions = responses.map((_, index) => normalizeResponseCondition(rawConditions[index]));
  if (responseMode === 'ifelse') {
    const nonBlank = responseConditions.filter(Boolean);
    if (new Set(nonBlank).size !== nonBlank.length) throw new Error('If/Else response words must be unique.');
    if (responseConditions.filter((value) => !value).length > 1) throw new Error('If/Else mode can have only one blank Else response.');
    if (responseConditions.some((value) => value.length > 80)) throw new Error('If/Else match words cannot exceed 80 characters.');
  }

  const sendAs = SEND_AS_MODES.includes(String(input.sendAs || '').toLowerCase())
    ? String(input.sendAs).toLowerCase()
    : 'chat';
  const announcementColor = ANNOUNCEMENT_COLORS.includes(String(input.announcementColor || '').toLowerCase())
    ? String(input.announcementColor).toLowerCase()
    : 'primary';

  const userLevel = USER_LEVELS.includes(String(input.userLevel || '').toLowerCase())
    ? String(input.userLevel).toLowerCase()
    : 'everyone';

  const probability = Number(input.probability);
  if (!Number.isFinite(probability) || probability < 0 || probability > 100) {
    throw new Error('Probability must be between 0 and 100. Decimals are allowed.');
  }

  const cooldownSeconds = Number(input.cooldownSeconds ?? DEFAULT_COMMAND_COOLDOWN_SECONDS);
  if (!Number.isFinite(cooldownSeconds) || cooldownSeconds < 0 || cooldownSeconds > MAX_COOLDOWN_SECONDS) {
    throw new Error(`Cooldown must be between 0 and ${MAX_COOLDOWN_SECONDS} seconds.`);
  }

  const cooldownResponse = String(input.cooldownResponse || '').trim();
  if (cooldownResponse.length > MAX_RESPONSE_LENGTH) {
    throw new Error(`Cooldown response can contain at most ${MAX_RESPONSE_LENGTH} characters.`);
  }

  const responseDelaySeconds = Number(input.responseDelaySeconds ?? 0);
  if (!Number.isFinite(responseDelaySeconds) || responseDelaySeconds < 0 || responseDelaySeconds > MAX_RESPONSE_DELAY_SECONDS) {
    throw new Error(`Response delay must be between 0 and ${MAX_RESPONSE_DELAY_SECONDS} seconds.`);
  }

  const primary = triggers[0];
  return {
    name,
    publicDescription,
    triggers,
    // Mirror the first trigger into the legacy fields for backwards compatibility.
    triggerType: primary.triggerType,
    trigger: primary.trigger,
    normalizedTrigger: primary.normalizedTrigger,
    responses,
    responseMode,
    responseWeights,
    responseConditions,
    avoidImmediateRepeat: responseMode === 'equal' && responses.length >= 2 && input.avoidImmediateRepeat === true,
    sendAs,
    announcementColor,
    userLevel,
    probability,
    cooldownSeconds: Math.round(cooldownSeconds * 1000) / 1000,
    cooldownResponse,
    responseDelaySeconds: Math.round(responseDelaySeconds * 1000) / 1000,
    interResponseDelaySeconds: normalizeInterResponseDelay(input.interResponseDelaySeconds),
    enabled: input.enabled !== false
  };
}

function commandToClient(command) {
  const triggers = getTriggers(command);
  const primary = triggers[0] || { triggerType: 'command', trigger: '', normalizedTrigger: '' };
  const fallbackName = String(command.name || primary.trigger || 'Custom Command').trim();
  return {
    id: String(command._id),
    name: fallbackName,
    publicDescription: String(command.publicDescription || ''),
    triggers: triggers.map(({ triggerType, trigger }) => ({ triggerType, trigger })),
    // Keep these fields in the response for older UI/client compatibility.
    triggerType: primary.triggerType,
    trigger: primary.trigger,
    responses: Array.isArray(command.responses) ? command.responses : [],
    responseMode: RESPONSE_MODES.includes(command.responseMode) ? command.responseMode : 'equal',
    responseWeights: Array.isArray(command.responseWeights) ? command.responseWeights : [],
    responseConditions: Array.isArray(command.responseConditions) ? command.responseConditions : [],
    avoidImmediateRepeat: command.responseMode === 'equal' && Array.isArray(command.responses) && command.responses.length >= 2 && command.avoidImmediateRepeat === true,
    lastResponseIndex: Number.isInteger(Number(command.lastResponseIndex)) ? Number(command.lastResponseIndex) : -1,
    sendAs: SEND_AS_MODES.includes(command.sendAs) ? command.sendAs : 'chat',
    announcementColor: ANNOUNCEMENT_COLORS.includes(command.announcementColor) ? command.announcementColor : 'primary',
    userLevel: USER_LEVELS.includes(command.userLevel) ? command.userLevel : 'everyone',
    probability: Number(command.probability ?? 100),
    cooldownSeconds: Number(command.cooldownSeconds ?? 0),
    cooldownResponse: String(command.cooldownResponse || ''),
    responseDelaySeconds: Number(command.responseDelaySeconds ?? 0),
    interResponseDelaySeconds: sequenceDelayMs(command) / 1000,
    enabled: command.enabled !== false,
    counter: Number(command.counter || 0),
    createdAt: command.createdAt || null,
    updatedAt: command.updatedAt || null
  };
}

function getCommandQuery(message) {
  const raw = String(message || '').trim();
  const parts = raw.split(/\s+/);
  return {
    token: String(parts[0] || '').toLowerCase(),
    query: parts.slice(1).join(' ').trim()
  };
}

function findInlineQuery(rawMessage, normalizedTrigger) {
  const raw = String(rawMessage || '');
  const lower = raw.toLowerCase();
  const index = lower.indexOf(normalizedTrigger);
  if (index === -1) return '';
  return raw.slice(index + normalizedTrigger.length).trim();
}

function firstTarget(query, fallback) {
  const first = String(query || '').trim().split(/\s+/)[0] || '';
  const target = first.replace(/^@+/, '').trim();
  return target || fallback;
}

function replaceAllToken(text, token, value) {
  return text.split(token).join(String(value ?? ''));
}

const MAX_RANDOM_DECIMAL_PLACES = 5;

function randomIntegerInclusive(min, max) {
  const low = Math.ceil(Number(min));
  const high = Math.floor(Number(max));
  if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low > high) return null;
  const span = high - low + 1;
  if (!Number.isSafeInteger(span) || span <= 0) return null;
  return Math.floor(Math.random() * span) + low;
}

function randomNumberInclusive(min, max, decimalPlaces = 0) {
  const rawDecimals = Number(decimalPlaces);
  if (!Number.isInteger(rawDecimals) || rawDecimals < 0) return null;
  const decimals = Math.min(rawDecimals, MAX_RANDOM_DECIMAL_PLACES);
  const scale = 10 ** decimals;
  const low = Math.ceil(Number(min) * scale);
  const high = Math.floor(Number(max) * scale);
  if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low > high) return null;
  const scaled = randomIntegerInclusive(low, high);
  if (scaled === null) return null;
  return (scaled / scale).toFixed(decimals);
}

function ordinalize(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? '');

  const integer = Math.trunc(number);
  const absolute = Math.abs(integer);
  const mod100 = absolute % 100;
  const mod10 = absolute % 10;
  const suffix = mod100 >= 11 && mod100 <= 13
    ? 'th'
    : mod10 === 1
      ? 'st'
      : mod10 === 2
        ? 'nd'
        : mod10 === 3
          ? 'rd'
          : 'th';
  return `${integer}${suffix}`;
}

function renderResponse(template, context) {
  const user = String(context.user || 'viewer');
  const query = String(context.query || '');
  const toUser = firstTarget(query, user);
  const count = String(context.count ?? 0);
  const counter = ordinalize(context.count ?? 0);
  const followAge = String(context.followAge || '');
  const followDate = String(context.followDate || '');
  const game = String(context.game || '');

  let output = String(template || '');
  output = output.replace(/\$\(random\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:\s+(\d+))?\)/gi, (match, min, max, decimals) => {
    if (decimals === undefined) {
      const value = randomIntegerInclusive(min, max);
      return value === null ? match : String(value);
    }
    const value = randomNumberInclusive(min, max, decimals);
    return value === null ? match : value;
  });

  const randomUsers = Array.isArray(context.randomUsers) ? [...context.randomUsers] : [];
  output = output.replace(/\$\(randomuser\)/gi, () => {
    const chatter = randomUsers.shift();
    return String(chatter?.displayName || chatter?.login || user);
  });

  const pairs = [
    ['$(user)', user], ['$user', user],
    ['$(touser)', toUser], ['$touser', toUser],
    ['$(query)', query], ['$query', query],
    ['$(counter)', counter], ['$counter', counter],
    ['$(count)', count], ['$count', count],
    ['$(followage)', followAge], ['$followage', followAge],
    ['$(followdate)', followDate], ['$followdate', followDate],
    ['$(game)', game], ['$game', game]
  ];

  for (const [token, value] of pairs) output = replaceAllToken(output, token, value);

  return Array.from(output).slice(0, MAX_RESPONSE_LENGTH).join('').trim();
}

function templateNeedsFollowInfo(template) {
  return /\$\(follow(?:age|date)\)|\$follow(?:age|date)\b/i.test(String(template || ''));
}

function templateNeedsGameInfo(template) {
  return /\$\(game\)|\$game\b/i.test(String(template || ''));
}

async function resolveGameContext({ template, query, displayName, getGameInfo = getTwitchGameInfo }) {
  if (!templateNeedsGameInfo(template)) return { game: '' };
  const target = firstTarget(query, displayName);
  const info = await getGameInfo({ viewerLogin: target });
  if (!info?.foundUser) throw new Error(`Twitch user ${target} was not found.`);
  return { game: String(info.gameName || 'no category') };
}

async function resolveFollowContext({ template, query, displayName, getFollowInfo = getTwitchFollowInfo }) {
  if (!templateNeedsFollowInfo(template)) return { followAge: '', followDate: '' };

  const target = firstTarget(query, displayName);
  const info = await getFollowInfo({ viewerLogin: target });
  if (!info?.foundUser) {
    throw new Error(`Twitch user ${target} was not found.`);
  }
  if (!info?.isFollowing || !info?.followedAt) {
    return { followAge: 'not following', followDate: 'not following' };
  }

  return {
    followAge: formatFollowAge(info.followedAt),
    followDate: formatFollowDate(info.followedAt)
  };
}

function normalizeIfElseWord(query) {
  return normalizeResponseCondition(String(query || '').trim().split(/\s+/)[0] || '');
}

function chooseResponseTemplate(command, responses, query) {
  const mode = RESPONSE_MODES.includes(command?.responseMode) ? command.responseMode : 'equal';
  if (!responses.length) return { template: '', index: -1, mode };

  if (mode === 'weighted') {
    const weights = responses.map((_, index) => {
      const value = Number(command?.responseWeights?.[index] ?? 1);
      return Number.isFinite(value) && value > 0 ? value : 0;
    });
    const total = weights.reduce((sum, value) => sum + value, 0);
    if (total <= 0) return { template: '', index: -1, mode };
    let roll = Math.random() * total;
    for (let index = 0; index < responses.length; index += 1) {
      roll -= weights[index];
      if (roll < 0) return { template: responses[index], index, mode };
    }
    return { template: responses[responses.length - 1], index: responses.length - 1, mode };
  }

  if (mode === 'ifelse') {
    const conditions = responses.map((_, index) => String(command?.responseConditions?.[index] || '').trim().toLowerCase());
    const word = normalizeIfElseWord(query);
    let index = conditions.findIndex((condition) => condition && condition === word);
    if (index === -1) index = conditions.findIndex((condition) => !condition);
    return index === -1 ? { template: '', index: -1, mode } : { template: responses[index], index, mode };
  }

  const allIndexes = responses.map((_, index) => index);
  const lastIndex = Number(command?.lastResponseIndex);
  const avoidRepeat = mode === 'equal' && command?.avoidImmediateRepeat === true && responses.length >= 2 && Number.isInteger(lastIndex) && lastIndex >= 0 && lastIndex < responses.length;
  const candidates = avoidRepeat ? allIndexes.filter((index) => index !== lastIndex) : allIndexes;
  const index = candidates[Math.floor(Math.random() * candidates.length)];
  return { template: responses[index], index, mode };
}

function getViewerUserLevel(tags = {}) {
  // A duplicated Shared Chat message proves participation in the current
  // combined chat, but it does not prove subscriber/VIP/mod/owner status in
  // GeneralQwert's room. Treat guest-origin invocations as viewer-level only.
  if (isSharedChatGuest({ tags })) return 'everyone';
  const badges = tags.badges || {};
  if (badges.broadcaster === '1') return 'owner';
  if (tags.mod === true || tags.mod === '1' || badges.moderator === '1') return 'moderator';
  if (badges.vip === '1') return 'twitch_vip';
  if (tags.subscriber === true || tags.subscriber === '1' || badges.subscriber || badges.founder) return 'subscriber';
  return 'everyone';
}

function meetsUserLevel(tags = {}, required = 'everyone') {
  const hierarchy = { everyone: 0, subscriber: 1, twitch_vip: 2, moderator: 3, owner: 4 };
  const actual = getViewerUserLevel(tags);
  const requiredLevel = USER_LEVELS.includes(required) ? required : 'everyone';
  return hierarchy[actual] >= hierarchy[requiredLevel];
}

function createCustomCommandManager({ channelName, sendMessage, sendAnnouncement = null, getRandomChatters = null, getFollowInfo = getTwitchFollowInfo, getGameInfo = getTwitchGameInfo, runNativeCommand = null, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const normalizedChannel = String(channelName || '').toLowerCase().trim();
  let cache = [];
  let globalCooldownSeconds = DEFAULT_GLOBAL_COOLDOWN_SECONDS;
  let lastGlobalResponseAt = 0;
  let globalResponseInFlight = false;
  const lastTriggeredAt = new Map();
  const activeSequences = new Set();
  const { note: noteOwnResponse, consume: consumeOwnResponse } = createOwnResponseTracker();

  async function refreshCache() {
    cache = await CustomCommand.find({ channelName: normalizedChannel }).sort({ createdAt: 1 }).lean();
    return cache;
  }

  async function refreshSettings() {
    const settings = await CustomCommandSettings.findOne({ channelName: normalizedChannel }).lean();
    const value = Number(settings?.globalCooldownSeconds ?? DEFAULT_GLOBAL_COOLDOWN_SECONDS);
    globalCooldownSeconds = Number.isFinite(value)
      ? Math.max(0, Math.min(MAX_COOLDOWN_SECONDS, value))
      : DEFAULT_GLOBAL_COOLDOWN_SECONDS;
    return { globalCooldownSeconds };
  }

  async function initialize() {
    await Promise.all([refreshCache(), refreshSettings()]);
    console.log(`[Custom Commands] Loaded ${cache.length} command(s) from MongoDB. Global cooldown: ${globalCooldownSeconds}s.`);
  }

  async function getSettings() {
    await refreshSettings();
    return { globalCooldownSeconds };
  }

  async function saveSettings(input = {}) {
    const value = Number(input.globalCooldownSeconds ?? DEFAULT_GLOBAL_COOLDOWN_SECONDS);
    if (!Number.isFinite(value) || value < 0 || value > MAX_COOLDOWN_SECONDS) {
      throw new Error(`Global cooldown must be between 0 and ${MAX_COOLDOWN_SECONDS} seconds.`);
    }
    const normalized = Math.round(value * 1000) / 1000;
    await CustomCommandSettings.findOneAndUpdate(
      { channelName: normalizedChannel },
      { $set: { globalCooldownSeconds: normalized } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    );
    globalCooldownSeconds = normalized;
    return { globalCooldownSeconds };
  }

  function isGlobalCoolingDown(now = Date.now()) {
    const globalCooldownMs = Math.max(0, Number(globalCooldownSeconds || 0) * 1000);
    return globalResponseInFlight || (globalCooldownMs > 0 && now - lastGlobalResponseAt < globalCooldownMs);
  }

  function acquireGlobalResponseSlot() {
    if (isGlobalCoolingDown()) return false;
    globalResponseInFlight = true;
    return true;
  }

  function releaseGlobalResponseSlot({ sent = false } = {}) {
    if (sent) lastGlobalResponseAt = Date.now();
    globalResponseInFlight = false;
  }

  async function listCommands() {
    await refreshCache();
    return cache.map(commandToClient);
  }

  async function assertTriggersAvailable(triggers, excludingId = '') {
    const docs = await CustomCommand.find({ channelName: normalizedChannel }).lean();
    const wanted = new Set(triggers.map((trigger) => `${trigger.triggerType}:${trigger.normalizedTrigger}`));
    for (const doc of docs) {
      if (excludingId && String(doc._id) === excludingId) continue;
      for (const existing of getTriggers(doc)) {
        if (wanted.has(`${existing.triggerType}:${existing.normalizedTrigger}`)) {
          throw new Error(`Trigger ${existing.trigger} is already used by another custom command.`);
        }
      }
    }
  }

  async function saveCommand(input = {}) {
    const normalized = validateAndNormalizeInput(input);
    const id = String(input.id || '').trim();
    await assertTriggersAvailable(normalized.triggers, id);
    let saved;

    try {
      if (id) {
        saved = await CustomCommand.findOneAndUpdate(
          { _id: id, channelName: normalizedChannel },
          { $set: normalized },
          { new: true, runValidators: true }
        );
        if (!saved) throw new Error('Custom command was not found.');
      } else {
        saved = await CustomCommand.create({ channelName: normalizedChannel, ...normalized });
      }
    } catch (err) {
      if (err?.code === 11000) throw new Error('One of those custom-command triggers is already in use.');
      throw err;
    }

    await refreshCache();
    console.log(`[Custom Commands] ${id ? 'Updated' : 'Created'} command with ${normalized.triggers.length} trigger(s).`);
    return commandToClient(saved);
  }

  async function deleteCommand(id) {
    const deleted = await CustomCommand.findOneAndDelete({ _id: id, channelName: normalizedChannel });
    if (!deleted) throw new Error('Custom command was not found.');
    lastTriggeredAt.delete(String(id));
    await refreshCache();
    console.log(`[Custom Commands] Deleted command with ${getTriggers(deleted).length} trigger(s).`);
    return true;
  }

  async function setEnabled(id, enabled) {
    const updated = await CustomCommand.findOneAndUpdate(
      { _id: id, channelName: normalizedChannel },
      { $set: { enabled: Boolean(enabled) } },
      { new: true, runValidators: true }
    );
    if (!updated) throw new Error('Custom command was not found.');
    await refreshCache();
    return commandToClient(updated);
  }

  async function setCounter(id, value) {
    const numericValue = Number(value);
    if (!Number.isInteger(numericValue) || numericValue < 0) {
      throw new Error('Counter must be a whole integer greater than or equal to 0.');
    }

    const updated = await CustomCommand.findOneAndUpdate(
      { _id: id, channelName: normalizedChannel },
      { $set: { counter: numericValue } },
      { new: true, runValidators: true }
    );
    if (!updated) throw new Error('Custom command was not found.');
    await refreshCache();
    return commandToClient(updated);
  }


  function findMatch(rawMessage) {
    const raw = String(rawMessage || '').trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();
    const { token, query } = getCommandQuery(raw);

    // Exact !command triggers take priority across all custom commands.
    for (const command of cache) {
      if (command.enabled === false) continue;
      const trigger = getTriggers(command).find((entry) => entry.triggerType === 'command' && entry.normalizedTrigger === token);
      if (trigger) return { command, trigger, query };
    }

    // For inline phrases, prefer the longest matching phrase to avoid a short
    // trigger stealing a message from a more specific trigger.
    const inlineMatches = [];
    for (const command of cache) {
      if (command.enabled === false) continue;
      for (const trigger of getTriggers(command)) {
        if (trigger.triggerType === 'inline' && lower.includes(trigger.normalizedTrigger)) {
          inlineMatches.push({ command, trigger });
        }
      }
    }
    inlineMatches.sort((a, b) => b.trigger.normalizedTrigger.length - a.trigger.normalizedTrigger.length);
    if (!inlineMatches.length) return null;
    const match = inlineMatches[0];
    return {
      ...match,
      query: findInlineQuery(raw, match.trigger.normalizedTrigger)
    };
  }

  async function handleMessage({ rawMessage, displayName, tags = {}, systemInvocation = false, invocationChain = [], sequenceContext = null }) {
    const match = findMatch(rawMessage);
    if (!match) return { matched: false };

    const command = match.command;
    const matchedTrigger = match.trigger;
    const commandId = String(command._id);
    const chain = Array.isArray(invocationChain) ? invocationChain.map((value) => String(value)) : [];

    if (chain.includes(commandId)) {
      return {
        matched: true,
        triggerType: matchedTrigger.triggerType,
        trigger: matchedTrigger.trigger,
        responded: false,
        reason: 'command_loop'
      };
    }

    if (chain.length >= MAX_CUSTOM_COMMAND_CHAIN_DEPTH) {
      return {
        matched: true,
        triggerType: matchedTrigger.triggerType,
        trigger: matchedTrigger.trigger,
        responded: false,
        reason: 'command_chain_too_deep'
      };
    }

    if (!systemInvocation && !meetsUserLevel(tags, command.userLevel || 'everyone')) {
      return {
        matched: true,
        triggerType: matchedTrigger.triggerType,
        trigger: matchedTrigger.trigger,
        responded: false,
        reason: 'userlevel',
        requiredUserLevel: command.userLevel || 'everyone'
      };
    }

    if (activeSequences.has(commandId)) {
      return { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger, responded: false, reason: 'sequence_in_progress' };
    }

    const now = Date.now();
    if (!systemInvocation && !sequenceContext?.ownsGlobalSlot && isGlobalCoolingDown(now)) {
      return {
        matched: true,
        triggerType: matchedTrigger.triggerType,
        trigger: matchedTrigger.trigger,
        responded: false,
        reason: 'global_cooldown'
      };
    }

    const cooldownMs = Math.max(0, Number(command.cooldownSeconds || 0) * 1000);
    const previous = lastTriggeredAt.get(commandId) || 0;

    if (!systemInvocation && cooldownMs > 0 && now - previous < cooldownMs) {
      const cooldownTemplate = String(command.cooldownResponse || '').trim();
      if (!cooldownTemplate) {
        return { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger, responded: false, reason: 'cooldown' };
      }

      const randomUserCount = (cooldownTemplate.match(/\$\(randomuser\)/gi) || []).length;
      let randomUsers = [];
      if (randomUserCount > 0) {
        if (typeof getRandomChatters !== 'function') {
          return { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger, responded: false, reason: 'randomuser_unavailable' };
        }
        try {
          randomUsers = await getRandomChatters(randomUserCount);
        } catch (err) {
          console.error('[Custom Commands] Could not resolve $(randomuser) for cooldown response:', err.message || err);
          return { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger, responded: false, reason: 'randomuser_error' };
        }
        if (randomUsers.length < randomUserCount) {
          return { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger, responded: false, reason: 'no_random_chatter' };
        }
      }

      let followContext = { followAge: '', followDate: '' };
      let gameContext = { game: '' };
      try {
        followContext = await resolveFollowContext({
          template: cooldownTemplate,
          query: match.query,
          displayName,
          getFollowInfo
        });
        gameContext = await resolveGameContext({
          template: cooldownTemplate,
          query: match.query,
          displayName,
          getGameInfo
        });
      } catch (err) {
        console.error('[Custom Commands] Could not resolve Twitch variable for cooldown response:', err.message || err);
        return { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger, responded: false, reason: 'twitch_lookup_error' };
      }

      const renderedCooldown = renderResponse(cooldownTemplate, {
        user: displayName,
        query: match.query,
        count: Number(command.counter || 0),
        randomUsers,
        ...followContext,
        ...gameContext
      });
      if (!renderedCooldown) {
        return { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger, responded: false, reason: 'cooldown' };
      }

      const ownsCooldownSlot = !sequenceContext?.ownsGlobalSlot;
      if (ownsCooldownSlot && !acquireGlobalResponseSlot()) {
        return { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger, responded: false, reason: 'global_cooldown' };
      }

      noteOwnResponse(renderedCooldown);
      let result;
      let sent = false;
      try {
        const cooldownSendAs = SEND_AS_MODES.includes(command.sendAs) ? command.sendAs : 'chat';
        const replyParentMessageId = String(tags?.id || tags?.['message-id'] || '').trim();
        const sendOptions = cooldownSendAs === 'reply' && replyParentMessageId
          ? { replyParentMessageId }
          : {};
        // Cooldown notices stay conversational. Announcement commands never
        // broadcast cooldown messages as announcements.
        result = await sendMessage(normalizedChannel, renderedCooldown, sendOptions);
        sent = true;
      } finally {
        if (sent && sequenceContext) sequenceContext.sent = true;
        if (ownsCooldownSlot) releaseGlobalResponseSlot({ sent });
      }
      return {
        matched: true,
        triggerType: matchedTrigger.triggerType,
        trigger: matchedTrigger.trigger,
        responded: true,
        reason: 'cooldown',
        cooldownResponse: true,
        message: renderedCooldown,
        sendMethod: result?.method || 'unknown'
      };
    }

    const probability = Math.max(0, Math.min(100, Number(command.probability ?? 100)));
    if (!systemInvocation && (probability <= 0 || Math.random() * 100 >= probability)) {
      return { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger, responded: false, reason: 'probability' };
    }

    const currentResponses = Array.isArray(command.responses) ? command.responses.filter(Boolean) : [];
    if (!currentResponses.length) {
      return { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger, responded: false, reason: 'no_response' };
    }

    const ordered = command.responseMode === 'all';
    const selections = ordered
      ? currentResponses.map((template, index) => ({ template, index, mode: 'all' }))
      : [chooseResponseTemplate(command, currentResponses, match.query)];
    const baseResult = { matched: true, triggerType: matchedTrigger.triggerType, trigger: matchedTrigger.trigger };
    if (!selections[0]?.template) {
      return { ...baseResult, responded: false, reason: selections[0]?.mode === 'ifelse' ? 'ifelse_no_match' : 'no_response' };
    }

    // A whole ordered invocation owns one global response slot. Its internal
    // delegates inherit ONLY that slot, not elevated permissions, probability,
    // or command-specific cooldown exemptions. Other chat commands wait/deny
    // exactly as they do for an ordinary in-flight response.
    const rootSequence = ordered && !sequenceContext;
    const context = sequenceContext || (ordered ? { ownsGlobalSlot: false, sent: false, remaining: MAX_SEQUENCE_ACTIONS } : null);
    let globalSlotAcquired = false;
    let updated = null;
    let completed = 0;
    let lastResult = null;
    let lastRendered = '';
    let firstFailure = '';
    let sent = false;
    let excludeProfileBehavior = false;
    let sendAs = SEND_AS_MODES.includes(command.sendAs) ? command.sendAs : 'chat';
    const fail = (reason) => { if (!firstFailure) firstFailure = reason; };

    if (rootSequence && !systemInvocation) {
      if (!acquireGlobalResponseSlot()) return { ...baseResult, responded: false, reason: 'global_cooldown' };
      globalSlotAcquired = true;
      context.ownsGlobalSlot = true;
    }
    if (ordered) activeSequences.add(commandId);

    async function prepareTemplate(template) {
      const randomUserCount = (String(template).match(/\$\(randomuser\)/gi) || []).length;
      let randomUsers = [];
      if (randomUserCount > 0) {
        if (typeof getRandomChatters !== 'function') return { reason: 'randomuser_unavailable' };
        try { randomUsers = await getRandomChatters(randomUserCount); }
        catch (err) {
          console.error('[Custom Commands] Could not resolve $(randomuser):', err.message || err);
          return { reason: 'randomuser_error' };
        }
        if (randomUsers.length < randomUserCount) return { reason: 'no_random_chatter' };
      }
      try {
        const followContext = await resolveFollowContext({ template, query: match.query, displayName, getFollowInfo });
        const gameContext = await resolveGameContext({ template, query: match.query, displayName, getGameInfo });
        return { randomUsers, ...followContext, ...gameContext };
      } catch (err) {
        console.error('[Custom Commands] Could not resolve Twitch variable:', err.message || err);
        return { reason: 'twitch_lookup_error' };
      }
    }

    async function dispatchResponse(rendered) {
      if (sendAs === 'custom_command') {
        const nextInvocationChain = [...chain, commandId];
        // Native commands take priority over inline custom triggers, just as
        // they do when a viewer types a command directly into Twitch chat.
        let result;
        const nativeTrigger = getCommandQuery(rendered).token;
        if (RESERVED_COMMANDS.has(nativeTrigger) && typeof runNativeCommand === 'function') {
          result = await runNativeCommand({ rawMessage: rendered, displayName, tags, systemInvocation, invocationChain: nextInvocationChain });
        }
        if (!result?.matched) {
          result = await handleMessage({ rawMessage: rendered, displayName, tags, systemInvocation, invocationChain: nextInvocationChain, sequenceContext: context });
        }
        if (!result?.matched && typeof runNativeCommand === 'function' && !RESERVED_COMMANDS.has(nativeTrigger)) {
          result = await runNativeCommand({ rawMessage: rendered, displayName, tags, systemInvocation, invocationChain: nextInvocationChain });
        }
        if (result?.excludeProfileBehavior) excludeProfileBehavior = true;
        if (!result?.matched || !(result.responded || result.executed)) {
          return { reason: result?.matched ? (result.reason || 'delegated_command_no_response') : 'delegated_command_no_match' };
        }
        return { result };
      }
      noteOwnResponse(rendered);
      let result;
      if (sendAs === 'announcement') {
        if (typeof sendAnnouncement !== 'function') throw new Error('Twitch announcements are not available.');
        result = await sendAnnouncement(rendered, { color: updated.announcementColor || 'primary' });
      } else if (sendAs === 'reply') {
        const replyParentMessageId = String(tags?.id || tags?.['message-id'] || '').trim();
        result = await sendMessage(normalizedChannel, rendered, replyParentMessageId ? { replyParentMessageId } : {});
      } else {
        result = await sendMessage(normalizedChannel, rendered);
      }
      return { result };
    }

    try {
      // Resolve the first response before the initial delay, as in the legacy
      // single-response modes. Resolve subsequent responses separately.
      const firstPrepared = await prepareTemplate(selections[0].template);
      if (!ordered && firstPrepared.reason) return { ...baseResult, responded: false, reason: firstPrepared.reason };
      const responseDelayMs = Math.max(0, Number(command.responseDelaySeconds || 0) * 1000);
      if (!systemInvocation && responseDelayMs > 0) {
        await sleep(responseDelayMs);
        if (cooldownMs > 0 && Date.now() - (lastTriggeredAt.get(commandId) || 0) < cooldownMs) {
          return { ...baseResult, responded: false, reason: 'cooldown' };
        }
      }
      if (!systemInvocation && !context?.ownsGlobalSlot && sendAs !== 'custom_command') {
        if (!acquireGlobalResponseSlot()) return { ...baseResult, responded: false, reason: 'global_cooldown' };
        globalSlotAcquired = true;
      }
      updated = await CustomCommand.findOneAndUpdate(
        { _id: command._id, channelName: normalizedChannel, enabled: true },
        { $inc: { counter: 1 } }, { new: true }
      ).lean();
      if (!updated) {
        await refreshCache();
        return { ...baseResult, responded: false, reason: 'disabled' };
      }
      sendAs = SEND_AS_MODES.includes(updated.sendAs) ? updated.sendAs : 'chat';
      for (let index = 0; index < selections.length; index += 1) {
        if (context && context.remaining <= 0) { fail('sequence_action_limit'); break; }
        if (index > 0) await sleep(sequenceDelayMs(command));
        if (context) context.remaining -= 1;
        const selection = selections[index];
        const prepared = index === 0 ? firstPrepared : await prepareTemplate(selection.template);
        if (prepared.reason) { fail(prepared.reason); continue; }
        const rendered = renderResponse(selection.template, {
          user: displayName, query: match.query, count: updated.counter, ...prepared
        });
        if (!rendered) { fail('empty_response'); continue; }
        lastRendered = rendered;
        const dispatch = await dispatchResponse(rendered);
        if (dispatch.reason) {
          fail(dispatch.reason);
          continue;
        }
        lastResult = dispatch.result;
        completed += 1;
        sent = true;
        if (context) context.sent = true;
      }
    } catch (err) {
      // A partially delivered sequence cannot be unsent. Keep its invocation
      // counter/cooldown, stop further sends and expose the partial failure.
      if (!completed) throw err;
      fail('sequence_send_failed');
      console.error('[Custom Commands] Ordered sequence stopped:', err?.message || err);
    } finally {
      if (updated && !completed) {
        await CustomCommand.updateOne(
          { _id: command._id, channelName: normalizedChannel, counter: { $gt: 0 } },
          { $inc: { counter: -1 } }
        ).catch(() => {});
      }
      if (completed && !systemInvocation) lastTriggeredAt.set(commandId, Date.now());
      if (ordered) activeSequences.delete(commandId);
      if (globalSlotAcquired) releaseGlobalResponseSlot({ sent: sent || Boolean(rootSequence && context?.sent) });
    }

    if (!completed) {
      return { ...baseResult, responded: false, reason: firstFailure || 'no_response',
        ...(excludeProfileBehavior ? { excludeProfileBehavior: true } : {}),
        delegatedCommand: sendAs === 'custom_command' ? lastRendered || undefined : undefined };
    }
    const lastIndex = ordered ? -1 : selections[0].index;
    try {
      await CustomCommand.updateOne(
        { _id: command._id, channelName: normalizedChannel }, { $set: { lastResponseIndex: lastIndex } }
      );
    } catch (err) {
      console.warn('[Custom Commands] Response sent, but last-response variety state could not be persisted:', err?.message || err);
    }
    const cached = cache.find((item) => String(item._id) === commandId);
    if (cached) { cached.counter = updated.counter; cached.lastResponseIndex = lastIndex; }
    console.log(`[Custom Commands] Triggered ${matchedTrigger.triggerType} ${matchedTrigger.trigger} -> ${ordered ? `${completed}/${selections.length} ordered responses` : `response ${lastIndex + 1}/${currentResponses.length} (${selections[0].mode})`}${firstFailure ? ` (partial: ${firstFailure})` : ''}.`);
    return {
      ...baseResult, responded: true, counter: updated.counter,
      ...(excludeProfileBehavior ? { excludeProfileBehavior: true } : {}),
      message: sendAs === 'custom_command' ? (lastResult?.message || '') : lastRendered,
      delegatedCommand: sendAs === 'custom_command' ? lastRendered : undefined,
      sendMethod: lastResult?.sendMethod || lastResult?.method || (sendAs === 'custom_command' ? 'custom_command' : 'unknown'),
      ...(ordered ? { responsesCompleted: completed, responsesTotal: selections.length, partial: completed < selections.length, ...(firstFailure ? { reason: firstFailure } : {}) } : {})
    };
  }

  return {
    initialize,
    listCommands,
    getSettings,
    saveSettings,
    saveCommand,
    deleteCommand,
    setEnabled,
    setCounter,
    handleMessage,
    consumeOwnResponse,
    refreshCache
  };
}

module.exports = {
  MAX_COMMAND_NAME_LENGTH,
  MAX_PUBLIC_DESCRIPTION_LENGTH,
  MAX_TRIGGER_LENGTH,
  MAX_TRIGGERS,
  MAX_RESPONSES,
  MAX_RESPONSE_LENGTH,
  MAX_COOLDOWN_SECONDS,
  MAX_RESPONSE_DELAY_SECONDS,
  DEFAULT_COMMAND_COOLDOWN_SECONDS,
  DEFAULT_GLOBAL_COOLDOWN_SECONDS,
  RESERVED_COMMANDS,
  USER_LEVELS,
  RESPONSE_MODES,
  SEND_AS_MODES,
  MAX_CUSTOM_COMMAND_CHAIN_DEPTH,
  ANNOUNCEMENT_COLORS,
  createCustomCommandManager,
  normalizeTrigger,
  normalizeResponseCondition,
  renderResponse,
  ordinalize,
  randomIntegerInclusive,
  randomNumberInclusive,
  MAX_RANDOM_DECIMAL_PLACES,
  getViewerUserLevel,
  meetsUserLevel,
  chooseResponseTemplate,
  validateAndNormalizeInput,
  commandToClient,
  normalizeIfElseWord,
  templateNeedsFollowInfo,
  resolveFollowContext,
  templateNeedsGameInfo,
  resolveGameContext
};
