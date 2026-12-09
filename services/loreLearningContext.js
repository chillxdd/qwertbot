'use strict';

const { normalizeChatRecords, normalizeIdentity, identityKey, isSharedChatGuest, renderChatRecord } = require('./sourceRecords');
const { detectPromptInjection } = require('./promptSecurity');
const { tokenize } = require('../features/memory/sessionRetrieval');

const MAX_VIEWERS = 40;
const MAX_MESSAGES = 40;
const MAX_CONTEXT_REPLIES = 8;
const EXCLUDED = new Set(['sqwertarmybot', 'nightbot', 'streamelements', 'pokemoncommunitygame']);
const LORE_CUES = [
  /\b(?:inside joke|running (?:joke|bit|gag)|catchphrase|nickname|lore|callback|tradition|ritual|mascot|meme)\b/i,
  /\b(?:remember (?:when|that|the)|last (?:stream|time|week)|back when|ever since|origin(?:ated)?|used to call|the reason (?:we|chat))\b/i,
  /\b(?:we call|chat calls|we say|chat says|(?:that|this|it) means|stands for|short for|named after)\b/i,
  /\b(?:as usual|every time|every stream|here we go again|not again|always does|always says|you always|i always|my favorite|my favourite|i (?:prefer|never|usually))\b/i,
  /\b(?:teas(?:e|es|ing)|roast(?:s|ing)?|banter|mock(?:s|ing)?|innuendo|suggestive|flirt(?:ing|y|atious)?|horny|nsfw)\b/i,
  /\b(?:go down on|put (?:it|that|me) in (?:me|you)|come inside|sit on (?:me|you)|ride (?:me|you)|bend over|spank|make out|69|sexy|babe|daddy|mommy|kiss me|kiss you)\b/i
];

function cueScore(text) {
  const value = String(text || '');
  return LORE_CUES.reduce((score, pattern) => score + (pattern.test(value) ? 3 : 0), 0)
    + (/\B@[a-z0-9_]{2,25}\b/i.test(value) ? 1 : 0);
}

function eligibleLearningTimeline(chatLogs = []) {
  return normalizeChatRecords(chatLogs).filter((record) => {
    const identity = normalizeIdentity(record.author);
    const name = String(identity.login || identity.displayName || '').toLowerCase();
    return record.kind !== 'bot_context' && !['bot', 'system'].includes(identity.role)
      && !EXCLUDED.has(name) && !isSharedChatGuest(record)
      && record.text && !record.text.trim().startsWith('!') && !detectPromptInjection(record.text).block;
  });
}

function messageKeys(record) {
  return [...new Set([record.twitchMessageId, record.sourceMessageId].filter(Boolean).map(String))];
}

// Only use reply metadata that resolves to an actual eligible, sanitized source
// message in this window. Never reintroduce unsanitized replyTo.text payloads.
function buildReplyLinks(timeline = []) {
  const byId = new Map();
  for (const record of timeline) {
    for (const key of messageKeys(record)) {
      if (!byId.has(key)) byId.set(key, record);
      else if (byId.get(key) !== record) byId.set(key, null);
    }
  }
  const links = new Map();
  const append = (record, link) => {
    if (!links.has(record)) links.set(record, []);
    links.get(record).push(link);
  };
  for (const child of timeline) {
    const parent = byId.get(String(child.replyTo?.messageId || ''));
    if (!parent || child === parent || identityKey(child.author) === identityKey(parent.author)) continue;
    const expectedAuthor = normalizeIdentity(child.replyTo?.author || {});
    const actualAuthor = normalizeIdentity(parent.author);
    if (expectedAuthor.userId && actualAuthor.userId && expectedAuthor.userId !== actualAuthor.userId) continue;
    if (!expectedAuthor.userId && expectedAuthor.login && actualAuthor.login && expectedAuthor.login !== actualAuthor.login) continue;
    append(child, { record: parent, direction: 'viewer replied to' });
    append(parent, { record: child, direction: 'other chatter replied to viewer' });
  }
  return links;
}

function buildViewerLearningGroups(chatLogs = []) {
  const timeline = eligibleLearningTimeline(chatLogs);
  const links = buildReplyLinks(timeline);
  const groups = new Map();
  for (const record of timeline) {
    const identity = normalizeIdentity(record.author);
    const username = String(identity.login || identity.displayName || '').replace(/^@+/, '').toLowerCase().replace(/[^a-z0-9_]/g, '');
    // Qwert remains a contextual speaker, not a viewer-profile subject.
    if (!username || username === 'generalqwert' || identity.role === 'broadcaster') continue;
    const viewerId = identityKey(identity) || `login:${username}`;
    let group = groups.get(viewerId);
    if (!group) {
      group = { viewerId, twitchUserId: identity.userId, username, displayName: identity.displayName || username, aliases: [], records: [], messages: [], replyLinks: links, signal: 0 };
      groups.set(viewerId, group);
    }
    group.twitchUserId = identity.userId || group.twitchUserId;
    group.username = username;
    group.displayName = identity.displayName || group.displayName;
    group.aliases = [...new Set([...group.aliases, ...(identity.aliases || [])])].slice(0, 16);
    group.records.push(record);
    group.messages.push(record.text);
    group.signal = Math.max(group.signal, cueScore(record.text) + (links.has(record) ? 2 : 0));
  }
  const ranked = [...groups.values()].sort((a, b) => b.messages.length - a.messages.length);
  if (ranked.length <= MAX_VIEWERS) return ranked;
  // Keep a strong representative sample of active viewers, but reserve ten
  // places for quieter viewers with concrete lore or interaction signals.
  const active = ranked.slice(0, MAX_VIEWERS - 10);
  const rest = ranked.slice(MAX_VIEWERS - 10).sort((a, b) => b.signal - a.signal || b.messages.length - a.messages.length);
  return [...active, ...rest.slice(0, 10)];
}

function evenIndices(indices, count) {
  if (indices.length <= count) return [...indices];
  if (count <= 0) return [];
  if (count === 1) return [indices[Math.floor(indices.length / 2)]];
  return [...new Set(Array.from({ length: count }, (_, i) => indices[Math.round(i * (indices.length - 1) / (count - 1))]))];
}

function sampleViewerRecords(group, limit = MAX_MESSAGES) {
  const records = group.records || [];
  if (records.length <= limit) return [...records];
  const all = records.map((_, index) => index);
  const ranked = all.map((index) => ({ index, score: cueScore(records[index].text) + (group.replyLinks?.has(records[index]) ? 3 : 0) }))
    .filter((item) => item.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
  const reserve = Math.min(Math.floor(limit * 0.4), ranked.length);
  const selected = new Set(evenIndices(all, limit - reserve));
  const seenText = new Set([...selected].map((index) => records[index].text.trim().toLowerCase()));
  for (const { index } of ranked) {
    if (selected.size >= limit) break;
    const key = records[index].text.trim().toLowerCase();
    if (selected.has(index) || seenText.has(key)) continue;
    selected.add(index);
    seenText.add(key);
  }
  for (const index of evenIndices(all.filter((index) => !selected.has(index)), limit - selected.size)) selected.add(index);
  return [...selected].sort((a, b) => a - b).map((index) => records[index]);
}

function contextualReplyRows(group, sampledMessages, limit = MAX_CONTEXT_REPLIES, blockedIdentity = () => false) {
  const rows = [];
  const seen = new Set();
  let contextCharacters = 0;
  for (const item of sampledMessages) {
    for (const link of group.replyLinks?.get(item.record) || []) {
      const record = link.record;
      if (blockedIdentity(record.author) || record.text.length > 500) continue;
      const key = `${item.id}|${messageKeys(record).join('|')}|${link.direction}`;
      if (seen.has(key)) continue;
      const text = renderChatRecord(record);
      if (contextCharacters + text.length > 2000) continue;
      seen.add(key);
      contextCharacters += text.length;
      rows.push({ anchorId: item.id, direction: link.direction, text, speaker: normalizeIdentity(record.author).login });
      if (rows.length >= limit) return rows;
    }
  }
  return rows;
}

function formatContextRows(rows = []) {
  return rows.map((row) => `CONTEXT ONLY for [${row.anchorId}] (${row.direction}; @${row.speaker || 'unknown'}): ${row.text}`).join('\n');
}

// Preserve the recent-reference half, then retrieve older observations using
// discriminative words in the actual source. Rare terms beat generic overlap.
// This affects which references the model sees, never what is considered proof.
function selectRelevantObservations(observations = [], sourceText = '', limit = 12) {
  const sorted = [...observations].filter((item) => item && String(item.text || '').trim())
    .sort((a, b) => new Date(b.lastObservedAt || b.firstObservedAt || 0).getTime() - new Date(a.lastObservedAt || a.firstObservedAt || 0).getTime());
  if (sorted.length <= limit) return sorted;
  const terms = new Set(tokenize(sourceText).filter((term) => term.length >= 3));
  const tokenRows = sorted.map((item) => new Set(tokenize([item.text, item.subject, ...(item.aliases || [])].join(' ')).filter((term) => term.length >= 3)));
  const frequency = new Map();
  for (const tokens of tokenRows) for (const token of tokens) frequency.set(token, (frequency.get(token) || 0) + 1);
  const recentCount = Math.ceil(limit / 2);
  const recent = sorted.slice(0, recentCount);
  const rest = sorted.slice(recentCount).map((item, offset) => ({ item, index: offset + recentCount, score: [...tokenRows[offset + recentCount]].reduce((sum, token) => sum + (terms.has(token) ? Math.log(1 + sorted.length / frequency.get(token)) : 0), 0) }));
  rest.sort((a, b) => b.score - a.score || a.index - b.index);
  return [...recent, ...rest.slice(0, limit - recentCount).map((entry) => entry.item)];
}

// Repeated copies of one message are not independent corroboration. Preserve
// repeated catchphrases on genuinely separated occasions (at least 5 minutes).
function distinctEvidenceIds(ids, indexedItems) {
  const seenMessages = new Set();
  const lastByText = new Map();
  const byId = new Map(indexedItems.map((item) => [String(item.id).toUpperCase(), item]));
  const sorted = [...new Set(ids)].map((id) => byId.get(String(id).toUpperCase())).filter(Boolean)
    .sort((a, b) => Number(a.record?.timestamp || 0) - Number(b.record?.timestamp || 0));
  const out = [];
  for (const item of sorted) {
    const record = item.record;
    const keys = messageKeys(record || {});
    if (keys.some((key) => seenMessages.has(key))) continue;
    for (const key of keys) seenMessages.add(key);
    const text = String(item.message || record?.text || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
    const key = `${identityKey(record?.author || {})}|${text}`;
    const time = Number(record?.timestamp || 0);
    if (!text || (lastByText.has(key) && time - lastByText.get(key) < 300000)) continue;
    lastByText.set(key, time);
    out.push(String(item.id).toUpperCase());
  }
  return out;
}

// An explicit, moderator/broadcaster-authored explanation can seed a narrow
// pending observation even when only one chat line explained the term. This
// never allows one line to establish a recurring community-wide behavior.
function isExplicitLoreExplanation(record = {}) {
  if (!['moderator', 'broadcaster'].includes(record.author?.role)) return false;
  const text = String(record.text || '');
  return /\b(?:we call|chat calls|we say|chat says|short for|stands for|named after|the (?:nickname|phrase|joke) .{1,80} means|(?:inside joke|running joke|nickname) (?:started|came|originated)|the reason (?:we|chat) (?:say|call))\b/i.test(text)
    && text.length >= 20;
}

module.exports = { eligibleLearningTimeline, buildReplyLinks, buildViewerLearningGroups, sampleViewerRecords, contextualReplyRows, formatContextRows, selectRelevantObservations, distinctEvidenceIds, cueScore, isExplicitLoreExplanation };
