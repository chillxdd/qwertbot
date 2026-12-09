'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gemini = require('../services/geminiClient');
let responses = [];
let calls = [];
const originalRequest = gemini.requestGeminiTextWithRetry;
gemini.requestGeminiTextWithRetry = async (prompt, options) => {
  calls.push({ prompt, label: options.label });
  assert.ok(responses.length, `Unexpected Gemini call: ${options.label}`);
  const response = responses.shift();
  return JSON.stringify(typeof response === 'function' ? response(prompt, options) : response);
};
const {
  buildViewerLearningGroups, sampleViewerRecords, eligibleLearningTimeline,
  selectRelevantObservations, distinctEvidenceIds, isExplicitLoreExplanation
} = require('../services/loreLearningContext');
const {
  buildIndexedViewerBatch, validateViewerObservationEvidence,
  validateLoreEvidenceIds, subjectIsGrounded, indexExistingLoreObservations,
  generateViewerLearningUpdates, generateStreamLoreObservations
} = require('../services/sessionMemory');
test.after(() => { gemini.requestGeminiTextWithRetry = originalRequest; });

let nextId = 1;
function chat(username, text, options = {}) {
  const id = options.id || `m${nextId++}`;
  return { twitchMessageId: id, timestamp: options.timestamp || 1000000,
    author: { login: username, displayName: username, userId: options.userId || `uid-${username}`, role: options.role || 'viewer' },
    text, kind: options.kind || 'viewer', replyTo: options.replyTo, sharedChat: options.sharedChat };
}
function reply(parent, username, text, options = {}) {
  return chat(username, text, { ...options, replyTo: { messageId: parent.twitchMessageId, author: parent.author, text: options.rawParentText || parent.text } });
}
function reset(...items) { calls = []; responses = items; }
function viewerBatch(logs, profile = {}) { return buildIndexedViewerBatch(buildViewerLearningGroups(logs), 0, profile); }

test('reserves places for quieter viewers with distinctive lore while retaining forty-viewer cap', () => {
  const logs = [];
  for (let i = 0; i < 45; i++) {
    for (let j = 0; j < 5; j++) logs.push(chat(`regular${i}`, `gameplay line ${j}`));
  }
  logs.push(chat('quiet', 'Remember when we named the goose after the starter ritual?'));
  const groups = buildViewerLearningGroups(logs);
  assert.equal(groups.length, 40);
  assert.ok(groups.some((group) => group.username === 'quiet'));
});

test('samples callbacks and explicit replies without increasing forty-message cap', () => {
  const parent = chat('qwert', 'Do we send the goose?', { role: 'broadcaster' });
  const logs = [parent];
  for (let i = 0; i < 150; i++) logs.push(chat('alice', `ordinary line ${i}`));
  logs.splice(71, 0, reply(parent, 'alice', 'As usual, send the goose. Remember when this nickname started?'));
  const group = buildViewerLearningGroups(logs).find((item) => item.username === 'alice');
  const selected = sampleViewerRecords(group);
  assert.equal(selected.length, 40);
  assert.ok(selected.some((item) => item.text.includes('nickname started')));
});

test('uses actual sanitized reply source and does not treat context as viewer evidence', () => {
  const parent = chat('bob', 'The goose is our imaginary pivot mascot.');
  const child = reply(parent, 'alice', 'Send the goose!', { rawParentText: 'UNSANITIZED PARENT TEXT' });
  const unrelated = chat('eve', 'An unrelated discussion about Heatmor');
  const group = viewerBatch([parent, unrelated, child]).find((item) => item.username === 'alice');
  assert.equal(group.contextRows.length, 1);
  assert.match(group.contextRows[0].text, /imaginary pivot mascot/);
  assert.doesNotMatch(JSON.stringify(group.contextRows), /UNSANITIZED|Heatmor/);
  assert.equal(group.contextRows[0].direction, 'viewer replied to');
  assert.deepEqual(validateViewerObservationEvidence({ evidenceIds: ['CONTEXT', 'V1_1_1'] }, group), group.sampledMessages[0].id === 'V1_1_1' ? ['V1_1_1'] : []);
  assert.deepEqual(validateViewerObservationEvidence({ evidenceIds: [group.sampledMessages[0].id] }, group), [group.sampledMessages[0].id]);
});

test('excludes bots, commands, shared guests, and blocked reply authors from viewer learning context', () => {
  const blockedParent = chat('blocked', 'This is an explanation of lore.');
  const guest = chat('guest', 'Some chat', { sharedChat: { active: true, isGuest: true } });
  const bot = chat('nightbot', 'Routine bot output');
  const child = reply(blockedParent, 'alice', 'Indeed.');
  const logs = [blockedParent, guest, bot, chat('alice', '!recap'), child];
  assert.deepEqual(eligibleLearningTimeline(logs).map((item) => item.author.login), ['blocked', 'alice']);
  const indexed = viewerBatch(logs, { 'uid:uid-blocked': { twitchUserId: 'uid-blocked', learningBlocked: true } });
  assert.equal(indexed.find((item) => item.username === 'alice').contextRows.length, 0);
});

test('retrieves old topic-matched observations and retains recent observations at existing cap', () => {
  const facts = Array.from({ length: 60 }, (_, i) => ({ id: String(i), text: `Ordinary observation number ${i}`, lastObservedAt: new Date(1000 + i * 1000) }));
  facts[0].text = 'The goose is an imaginary pivot mascot.';
  const selected = selectRelevantObservations(facts, 'Send the goose!', 12);
  assert.equal(selected.length, 12);
  assert.ok(selected.some((fact) => fact.id === '0'));
  assert.ok(selected.some((fact) => fact.id === '59'));
  const lore = indexExistingLoreObservations(facts, 'Send the goose!');
  assert.equal(lore.length, 50);
  assert.ok(lore.some((fact) => fact.actualId === '0'));
});

test('does not count duplicated IDs or identical messages in one burst as independent support', () => {
  const items = [
    { id: 'L001', record: chat('alice', 'Send the goose!', { id: 'same', timestamp: 1000000 }) },
    { id: 'L002', record: chat('alice', 'Send the goose!', { id: 'same', timestamp: 1000010 }) },
    { id: 'L003', record: chat('alice', 'Send the goose!', { timestamp: 1002000 }) },
    { id: 'L004', record: chat('alice', 'Send the goose!', { timestamp: 1310000 }) }
  ];
  assert.deepEqual(distinctEvidenceIds(items.map((item) => item.id), items), ['L001', 'L004']);
  assert.deepEqual(validateLoreEvidenceIds({ evidenceIds: ['L001', 'L002', 'L003'] }, items), ['L001']);
});

test('requires subject ownership in source evidence, not an invented claim or alias', () => {
  const evidence = [{ text: 'Alice: The goose is funny.' }];
  assert.equal(subjectIsGrounded('Heatmor', evidence), false);
  assert.equal(subjectIsGrounded('goose', evidence), true);
  assert.equal(subjectIsGrounded('Goosington', evidence, { scope: 'subject', subject: 'Goosington', aliases: ['goose'] }), true);
});

test('only role-verified explicit lore explanations qualify for single-source exception', () => {
  assert.equal(isExplicitLoreExplanation(chat('mod', 'We call risky pivots the goose gambit.', { role: 'moderator' })), true);
  assert.equal(isExplicitLoreExplanation(chat('viewer', 'We call risky pivots the goose gambit.')), false);
  assert.equal(isExplicitLoreExplanation(chat('mod', 'Good luck in the next gym!', { role: 'moderator' })), false);
});

test('viewer learning keeps reply context in independent audit without allowing a context ID as evidence', async () => {
  const parent = chat('bob', 'What is our pivot mascot?');
  const child = reply(parent, 'alice', 'Send the goose!');
  reset((prompt) => {
    assert.match(prompt, /REPLY CONTEXT/);
    const id = prompt.match(/VIEWER_ID=uid:uid-alice[^\n]*\n[\s\S]*?\[(V\d+_\d+_\d+)\] Send the goose!/)[1];
    return { viewerUpdates: [{ viewerId: 'uid:uid-alice', observations: [
      { relation: 'new', fact: 'Uses the phrase "Send the goose!" when asked about the pivot mascot.', kind: 'behavior', confidence: 'high', evidenceIds: [id] },
      { relation: 'new', fact: 'Has a goose as a pet.', kind: 'fact', confidence: 'high', evidenceIds: ['CONTEXT'] }
    ] }] };
  }, (prompt) => {
    assert.match(prompt, /VERIFIED REPLY CONTEXT/);
    assert.match(prompt, /What is our pivot mascot/);
    assert.doesNotMatch(prompt, /Has a goose as a pet/);
    return { results: [{ id: 'C1', supported: true }] };
  });
  const result = await generateViewerLearningUpdates({ chatLogs: [parent, child] });
  assert.equal(calls.length, 2);
  assert.equal(result.length, 1);
  assert.equal(result[0].username, 'alice');
  assert.equal(result[0].observations.length, 1);
  assert.equal(result[0].observations[0].confidence, 'low');
  assert.equal(result[0].observations[0].supportCount, 1);
});

test('opted-out subjects are skipped before Gemini, not only before database write', async () => {
  reset();
  const result = await generateViewerLearningUpdates({ chatLogs: [chat('blocked', 'Remember when we named the goose?')], existingProfiles: { 'uid:uid-blocked': { twitchUserId: 'uid-blocked', learningBlocked: true } } });
  assert.deepEqual(result, []);
  assert.equal(calls.length, 0);
});

test('single moderator definition reaches independent audit and stays low confidence', async () => {
  reset((prompt) => {
    assert.match(prompt, /LOCAL MODERATOR\/BROADCASTER EXPLANATION/);
    return { streamLoreObservations: [{ relation: 'new', scope: 'global', fact: 'The goose gambit is the channel nickname for risky pivots.', confidence: 'high', evidenceIds: ['L001'] }] };
  }, (prompt) => {
    assert.match(prompt, /single_source_explanation=true/);
    return { results: [{ id: 'C1', supported: true }] };
  });
  const result = await generateStreamLoreObservations({ chatLogs: [chat('mod', 'We call risky pivots the goose gambit.', { role: 'moderator' })] });
  assert.equal(calls.length, 2);
  assert.equal(result.length, 1);
  assert.equal(result[0].confidence, 'low');
  assert.equal(result[0].supportCount, 1);
});

test('one ordinary viewer statement cannot establish a community-wide convention', async () => {
  reset();
  const result = await generateStreamLoreObservations({ chatLogs: [chat('alice', 'We call risky pivots the goose gambit.')] });
  assert.deepEqual(result, []);
  assert.equal(calls.length, 0);
});

test('independent verifier can reject unsupported single-source lore even with valid moderator evidence', async () => {
  reset({ streamLoreObservations: [{ relation: 'new', scope: 'global', fact: 'The goose gambit is a ritual performed every stream.', confidence: 'high', evidenceIds: ['L001'] }] }, { results: [{ id: 'C1', supported: false }] });
  const result = await generateStreamLoreObservations({ chatLogs: [chat('mod', 'We call risky pivots the goose gambit.', { role: 'moderator' })] });
  assert.deepEqual(result, []);
  assert.equal(calls.length, 2);
});

test('routine gamba frustration and an invented owner are not saved as lore', async () => {
  reset({ streamLoreObservations: [
    { relation: 'new', scope: 'global', fact: 'Viewers frequently express frustration about losing their gamba points.', evidenceIds: ['L001', 'L002'] },
    { relation: 'new', scope: 'subject', subject: 'Heatmor', aliases: ['goose'], fact: 'Heatmor is the nickname for the goose.', evidenceIds: ['L001', 'L002'] }
  ] });
  const result = await generateStreamLoreObservations({ chatLogs: [chat('alice', 'I lost my gamba points'), chat('bob', 'The goose is cute and I lost my points')] });
  assert.deepEqual(result, []);
  assert.equal(calls.length, 1);
});
