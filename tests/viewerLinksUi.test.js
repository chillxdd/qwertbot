'use strict';
// Exercise the real public-page handlers with an injected DOM and fetch. This
// verifies review/CSRF/control behavior without real OAuth or browser traffic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '../views/link-accounts.html'), 'utf8');
const source = fs.readFileSync(path.join(__dirname, '../webui/viewer-links.js'), 'utf8');
const modulePromise = import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

async function fixture(t, supplied = {}, search = '') {
  const elements = {};
  for (const match of html.matchAll(/<\w+\b([^>]*)>/g)) {
    const attrs = Object.fromEntries([...match[1].matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((item) => [item[1], item[2] ?? '']));
    if (!attrs.id) continue;
    const classes = new Set((attrs.class || '').split(/\s+/));
    elements[attrs.id] = { hidden: 'hidden' in attrs, disabled: 'disabled' in attrs, checked: false, textContent: '', innerHTML: '',
      classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); }, contains(name) { return classes.has(name); } },
      async emit(type) { if (this[`on${type}`]) return this[`on${type}`]({ target: this, preventDefault() {} }); }
    };
  }
  const $ = (id) => { assert(elements[id], `Expected public element ${id}`); return elements[id]; };
  const state = { success: true, csrfToken: 'csrf-current', reviewToken: null, configuration: { ready: true, twitchReady: true, discordReady: true }, twitch: null, discord: null, link: null, ...supplied };
  const calls = [], navigations = [], replacements = [];
  let response = { success: true, message: 'Action completed.' }, responseStatus = 200, allowConfirmation = true;
  const fetcher = async (url, options) => {
    if (options.method === 'POST') {
      calls.push({ url, body: JSON.parse(options.body), headers: options.headers, credentials: options.credentials });
      return new Response(JSON.stringify(response), { status: responseStatus });
    }
    return new Response(JSON.stringify(structuredClone(state)));
  };
  const handlers = {};
  const doc = { getElementById: $, hidden: false, addEventListener: (name, handler) => { handlers[name] = handler; }, removeEventListener: (name) => { delete handlers[name]; } };
  const { initViewerLinksPage } = await modulePromise;
  const ui = initViewerLinksPage({ document: doc, fetch: fetcher,
    location: { pathname: '/link-accounts', search, assign: (url) => navigations.push(url) },
    history: { replaceState: (...args) => replacements.push(args) }, confirm: () => allowConfirmation });
  t.after(() => ui.dispose());
  await ui.ready;
  return { $, ui, state, calls, navigations, replacements,
    setResponse(value, status = 200) { response = value; responseStatus = status; },
    setConfirmation(value) { allowConfirmation = value; }
  };
}
const twitch = { id: '11', login: 'viewer', displayName: 'Viewer' };
const discord = { id: '22', username: 'viewer.discord', displayName: 'Viewer Discord' };
const link = { id: 'link-current', status: 'active', source: 'oauth', twitch, discord, revision: 1 };

test('public account linking UI', async (t) => {
  await t.test('incomplete setup disables unavailable providers and ignores arbitrary callback error text', async (t) => {
    const f = await fixture(t, { configuration: { ready: false, twitchReady: false, discordReady: false } }, '?link_error=%3Cscript%3Ebad%3C%2Fscript%3E');
    assert.equal(f.$('linkSetupNotice').hidden, false); assert.match(f.$('linkSetupNotice').textContent, /currently unavailable/);
    assert(f.$('linkTwitchConnect').disabled); assert(f.$('linkDiscordConnect').disabled); assert(f.$('linkConfirmBtn').disabled);
    assert.equal(f.$('linkPageMessage').textContent, 'The connection could not be completed. Please try connecting again.');
    assert.equal(f.replacements[0][2], '/link-accounts'); assert.equal(f.calls.length, 0);
  });

  await t.test('provider start uses CSRF and only navigates to the expected HTTPS provider', async (t) => {
    const f = await fixture(t);
    f.setResponse({ success: true, authorizationUrl: 'https://id.twitch.tv/oauth2/authorize?state=opaque' });
    await f.$('linkTwitchConnect').emit('click');
    assert.deepEqual(f.calls[0].body, {}); assert.equal(f.calls[0].url, '/account-link/start/twitch');
    assert.equal(f.calls[0].headers['X-CSRF-Token'], 'csrf-current'); assert.equal(f.calls[0].credentials, 'same-origin');
    assert.deepEqual(f.navigations, ['https://id.twitch.tv/oauth2/authorize?state=opaque']);
    assert(f.$('linkTwitchConnect').disabled);
  });

  await t.test('an unexpected authorization URL is not opened', async (t) => {
    const f = await fixture(t);
    f.setResponse({ success: true, authorizationUrl: 'https://other.example/steal' });
    await f.$('linkDiscordConnect').emit('click');
    assert.equal(f.navigations.length, 0); assert.match(f.$('linkPageMessage').textContent, /URL could not be verified/);
    assert.equal(f.$('linkDiscordConnect').disabled, false);
  });

  await t.test('confirmation requires explicit review and a stale pair refreshes without carrying over consent', async (t) => {
    const f = await fixture(t, { twitch, discord, reviewToken: 'old-review' });
    assert(f.$('linkConfirmBtn').disabled); await f.$('linkConfirmBtn').emit('click'); assert.equal(f.calls.length, 0);
    f.$('linkConfirmCheck').checked = true; await f.$('linkConfirmCheck').emit('change'); assert(!f.$('linkConfirmBtn').disabled);
    f.state.discord = { id: '33', username: 'other.discord', displayName: '<img src=x>' }; f.state.reviewToken = 'new-review';
    f.setResponse({ success: false, error: 'The accounts changed. Review them again.' }, 409);
    await f.$('linkConfirmBtn').emit('click');
    assert.deepEqual(f.calls[0].body, { confirmed: true, reviewToken: 'old-review' });
    assert.equal(f.calls[0].headers['X-CSRF-Token'], 'csrf-current');
    assert.equal(f.$('linkConfirmCheck').checked, false); assert(f.$('linkConfirmBtn').disabled);
    assert.match(f.$('linkReviewAccounts').textContent, /other.discord/); assert.equal(f.$('linkReviewAccounts').innerHTML, '');
    assert.equal(f.$('linkPageMessage').textContent, 'The accounts changed. Review them again.');
    f.$('linkConfirmCheck').checked = true; await f.$('linkConfirmCheck').emit('change');
    f.state.link = { ...link, discord: f.state.discord }; f.setResponse({ success: true, link: f.state.link, message: 'Your accounts are linked.' });
    await f.$('linkConfirmBtn').emit('click');
    assert.deepEqual(f.calls[1].body, { confirmed: true, reviewToken: 'new-review' });
    assert.equal(f.$('linkSavedSection').hidden, false); assert.equal(f.$('linkConfirmBtn').textContent, 'Accounts linked');
  });

  await t.test('one verified linked identity can unlink only the exact displayed mapping after confirmation', async (t) => {
    const f = await fixture(t, { twitch, discord: null, link });
    assert.equal(f.$('linkSavedSection').hidden, false); assert.equal(f.$('linkUnlinkBtn').disabled, false); assert(f.$('linkConfirmBtn').disabled);
    f.setConfirmation(false); await f.$('linkUnlinkBtn').emit('click'); assert.equal(f.calls.length, 0);
    f.setConfirmation(true); f.state.twitch = null; f.state.link = null;
    f.setResponse({ success: true, link: { ...link, status: 'retired' }, message: 'Your accounts are unlinked.' });
    await f.$('linkUnlinkBtn').emit('click');
    assert.equal(f.calls[0].url, '/account-link/unlink'); assert.deepEqual(f.calls[0].body, { confirmed: true, linkId: 'link-current' });
    assert.equal(f.calls[0].headers['X-CSRF-Token'], 'csrf-current'); assert.equal(f.$('linkSavedSection').hidden, true);
    assert.equal(f.$('linkConfirmCheck').checked, false); assert.equal(f.$('linkPageMessage').textContent, 'Your accounts are unlinked.');
  });

  await t.test('conflicts never confirm automatically and signing out uses only the session endpoint', async (t) => {
    const f = await fixture(t, { twitch, discord, link: null, conflict: true, message: 'These accounts have different saved links.', reviewToken: null });
    assert(f.$('linkConfirmBtn').disabled); assert(f.$('linkConfirmCheckField').hidden);
    assert.match(f.$('linkReviewHint').textContent, /reconnect one account first/);
    await f.$('linkConfirmBtn').emit('click'); assert.equal(f.calls.length, 0);
    f.state.twitch = null; f.state.discord = null; f.state.conflict = false;
    f.setResponse({ success: true, message: 'Signed out. Your saved account link is unchanged.' });
    await f.$('linkLogoutBtn').emit('click');
    assert.equal(f.calls[0].url, '/account-link/logout'); assert.deepEqual(f.calls[0].body, {});
    assert.match(f.$('linkPageMessage').textContent, /saved account link is unchanged/);
  });
});
