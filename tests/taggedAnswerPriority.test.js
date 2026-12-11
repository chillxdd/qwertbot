'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDialogueResult, runSemanticDialogue, dialogueProtocol } = require('../features/taggedQuestions/semanticDialogue');
const { taggedAuditFailureMessage, TAGGED_ANSWER_PRIORITY_RULES } = require('../features/taggedQuestions/answerPolicy');
const { auditGeneratedAttribution, buildAuditPrompt } = require('../services/attributionAudit');

const question = 'when is the maid outfit stream?';
const evasive = 'Qwert in a maid outfit is the cursed punishment timeline we all deserve for letting another run die.';
const unknown = "I don't know when that's happening.";
const reply = (text, options = {}) => ({ action: 'reply', text, basis: 'conversation', resolution: 'answered', aside: '', ...options });
const parse = (text, options) => parseDialogueResult(JSON.stringify(reply(text, options)));
const rows = (...results) => JSON.stringify({ results: results.map((r, i) => ({ id: `S${i+1}`, supported: r === true, reason: r === true ? '' : 'not grounded or nonresponsive', replacement: typeof r === 'string' ? r : '', evidenceIds: [] })) });
const verify = (draft, requestText, options = {}) => auditGeneratedAttribution({
  text: draft.text, taggedGrounding: draft, taggedQuestion: question, channelName: 'generalqwert', mode: 'tagged',
  requestText, deadlineAt: Date.now() + 10000, ...options
});

test('the generation policy distinguishes knowing a recurring joke from knowing its date, and puts the answer ahead of personality', () => {
  assert.match(TAGGED_ANSWER_PRIORITY_RULES, /ANSWER FIRST, PERSONALITY SECOND/);
  assert.match(TAGGED_ANSWER_PRIORITY_RULES, /A playful tone or an inside joke does not turn a genuine question/);
  assert.match(TAGGED_ANSWER_PRIORITY_RULES, /Missing retained evidence is not proof/);
  assert.match(TAGGED_ANSWER_PRIORITY_RULES, /unrelated lost run/);
  const protocol = dialogueProtocol({ lookupAllowed: true });
  assert.match(protocol, /resolution.*answered/);
  assert.match(protocol, /Never put the actual answer in aside/);
  assert.match(protocol, /do not use this for a real information request/i);
});

test('the primary answer always precedes the optional joke', () => {
  const draft = parse('Next Friday at 7 PM', { basis: 'channel_context', aside: 'Fashion week, apparently.' });
  assert.equal(draft.coreText, 'Next Friday at 7 PM.');
  assert.equal(draft.text, 'Next Friday at 7 PM. Fashion week, apparently.');
  assert.equal(draft.asideText, 'Fashion week, apparently.');
});

test('an uncertain reply cannot append a detached joke or unsupported punishment', () => {
  const draft = parse("I haven't seen a confirmed date for that.", { resolution: 'uncertain', aside: evasive });
  assert.equal(draft.asideText, '');
  assert.equal(draft.text, "I haven't seen a confirmed date for that.");
});

test('clarifications, refusals and ordinary conversation remain natural single replies', () => {
  for (const resolution of ['clarify', 'conversation', 'declined']) {
    const draft = parse('Which one did you mean?', { resolution, aside: evasive });
    assert.equal(draft.text, 'Which one did you mean?');
  }
});

test('optional banter cannot displace the answer to fit the chat limit', () => {
  const core = 'a'.repeat(475);
  const draft = parse(core, { aside: 'Unnecessary joke.' });
  assert.equal(draft.text, core);
  assert.equal(draft.asideText, '');
});

test('a reply needs a valid resolution and a nonempty primary answer', () => {
  assert.throws(() => parseDialogueResult(JSON.stringify({ action: 'reply', text: 'Something.', basis: 'conversation' })), /Invalid reply fields/);
  assert.throws(() => parse('', { aside: 'Joke only.' }), /Invalid reply fields/);
  assert.throws(() => parse('Yes.', { resolution: 'unknown-mode' }), /Invalid reply fields/);
  assert.throws(() => parse('Yes.', { aside: { text: 'Joke' } }), /Invalid reply fields/);
});

test('normal uncertain generation uses one existing Gemini stage, not a separate intent request', async () => {
  let calls = 0;
  const result = await runSemanticDialogue({ prompt: TAGGED_ANSWER_PRIORITY_RULES, question, searchAvailable: false, deadlineAt: Date.now()+10000,
    requestText: async (prompt) => {
      calls++;
      assert.match(prompt, /ANSWER FIRST/);
      assert.match(prompt, /uncertain: text directly identifies/);
      return JSON.stringify(reply(unknown, { resolution: 'uncertain' }));
    },
    searchPublic: async () => { throw new Error('unexpected web lookup'); }
  });
  assert.equal(result.text, unknown);
  assert.equal(result.resolution, 'uncertain');
  assert.equal(result.requests, 1);
  assert.equal(calls, 1);
});

test('public lookup still uses the existing bounded two-stage flow', async () => {
  let calls = 0, searches = 0;
  const q = 'What is the latest Pokemon game?';
  const result = await runSemanticDialogue({ prompt: TAGGED_ANSWER_PRIORITY_RULES, question: q, deadlineAt: Date.now()+30000,
    requestText: async () => ++calls === 1
      ? JSON.stringify({ action: 'lookup', query: 'latest Pokemon game', reason: 'freshness' })
      : JSON.stringify(reply('The game is Example Version.', { basis: 'public_knowledge' })),
    searchPublic: async (query) => { searches++; assert.equal(query, 'latest Pokemon game'); return { evidence: 'Example Version is the latest game.' }; }
  });
  assert.equal(result.text, 'The game is Example Version.');
  assert.equal(result.requests, 2);
  assert.equal(result.searches, 1);
  assert.equal(searches, 1);
});

test('the existing audit receives the actual question and can repair the screenshot reply, even if labeled conversation', async () => {
  let calls = 0;
  const draft = parse(evasive, { resolution: 'conversation' });
  const result = await verify(draft, async (prompt) => {
    calls++;
    assert.ok(prompt.includes(`Question: ${question}`));
    assert.match(prompt, /clearly informational question, even about a running joke/);
    assert.match(prompt, /evasive joke with no requested information/);
    if (calls === 1) {
      assert.ok(prompt.includes(`Primary answer: ${evasive}`));
      return rows(unknown);
    }
    assert.ok(prompt.includes(`Primary answer: ${unknown}`));
    return rows(true);
  });
  assert.equal(result.text, unknown);
  assert.equal(result.requests, 2);
  assert.equal(result.answerMissing, false);
  assert.equal(calls, 2);
});

test('rejecting unsupported primary answer cannot leave only a safe punchline', async () => {
  const draft = parse('Qwert promised Friday.', { basis: 'conversation', aside: 'Fashion week, apparently.' });
  const result = await verify(draft, async () => rows(false));
  assert.equal(result.text, '');
  assert.equal(result.answerMissing, true);
  assert.equal(result.fallbackCategory, 'answer-not-grounded');
  assert.equal(taggedAuditFailureMessage({ rejected: true, answerMissing: result.answerMissing }), "I don't have enough reliable context to answer that.");
});

test('a safe sentence embedded after a rejected primary answer cannot escape as an orphaned joke', async () => {
  const draft = parse('Qwert promised Friday. Fashion week, apparently.', { basis: 'conversation' });
  const result = await verify(draft, async () => rows(false));
  assert.equal(result.text, '');
  assert.equal(result.answerMissing, true);
});

test('a supported answer survives rejection of an unsupported causal aside', async () => {
  const draft = parse('Qwert said Friday.', { basis: 'channel_context', aside: 'Qwert has to do it for letting another run die.' });
  const result = await verify(draft, async (prompt) => {
    assert.match(prompt, /Primary answer: Qwert said Friday\./);
    assert.match(prompt, /Optional aside: Qwert has to do it/);
    return rows(true, false);
  }, { trustedFacts: 'Approved manual lore: Qwert announced the costume stream for Friday.' });
  assert.equal(result.text, 'Qwert said Friday.');
  assert.equal(result.requests, 1);
});

test('a verified direct yes/no answer survives loss of its unrelated optional aside', async () => {
  const draft = parse('Yes.', { basis: 'channel_context', aside: 'Qwert promised a whole week.' });
  const result = await verify(draft, async () => rows(true, false), { taggedQuestion: 'Did Qwert announce a date?' });
  assert.equal(result.text, 'Yes.');
});

test('a rewritten primary answer drops any stale joke, even if that joke was individually safe', async () => {
  const draft = parse('Qwert promised Friday.', { basis: 'channel_context', aside: 'Fashion week, apparently.' });
  let calls = 0;
  const result = await verify(draft, async () => ++calls === 1 ? rows(unknown, true) : rows(true));
  assert.equal(result.text, unknown);
  assert.equal(result.requests, 2);
});

test('a verifier outage never leaves optional banter in place of an unverified core', async () => {
  const draft = parse('Qwert promised Friday.', { basis: 'conversation', aside: 'Fashion week, apparently.' });
  const result = await verify(draft, async () => { throw new Error('offline'); });
  assert.equal(result.text, '');
  assert.equal(result.auditFailed, true);
  assert.equal(taggedAuditFailureMessage({ timeout: false, rejected: false, answerMissing: result.answerMissing }), "My answer check is temporarily unavailable. Try me again in a moment.");
});

test('plain uncertainty, harmless banter and stable public answers still skip unnecessary audit calls', async () => {
  const cases = [parse(unknown, { resolution: 'uncertain' }), parse('Fashion week, apparently.', { resolution: 'conversation' }), parse('Pikachu is an Electric-type Pokemon.', { basis: 'public_knowledge' })];
  for (const draft of cases) {
    const result = await verify(draft, async () => assert.fail('unexpected audit call'));
    assert.equal(result.text, draft.text);
    assert.equal(result.requests, 0);
  }
});

test('the answer-priority audit policy stays isolated from recap and memory modes', () => {
  for (const mode of ['recap','memory']) {
    const prompt = buildAuditPrompt({ text: 'A recap sentence.', mode, taggedAnswerContext: question });
    assert.doesNotMatch(prompt, /ANSWER FIRST, PERSONALITY SECOND/);
    assert.doesNotMatch(prompt, /ORIGINAL QUESTION AND ANSWER PARTS/);
  }
});
