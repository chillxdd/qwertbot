'use strict';
// Exercise the real native command editor with a small DOM fixture. This checks
// form behavior and markup contracts, not visual rendering or live Twitch APIs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const html = read('views/admin.html');
const app = read('webui/app.js');
const variants = ['none', 'temporary', 'stream_session', 'permanent', 'booster', 'unavailable'];
const clone = (value) => JSON.parse(JSON.stringify(value));
const escapeHtml = (value) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
const decodeHtml = (value) => String(value ?? '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#039;', "'").replaceAll('&amp;', '&');
const attributes = (source) => Object.fromEntries([...source.matchAll(/([A-Za-z][A-Za-z0-9_-]*)(?:="([^"]*)")?/g)].map((match) => [match[1], decodeHtml(match[2] ?? '')]));

function fixture(overrides = {}) {
  class Element {
    constructor(attrs = {}, content = '') {
      this.attributes = attrs;
      this.id = attrs.id || '';
      this.type = attrs.type || '';
      this.value = decodeHtml(content || attrs.value || '');
      this.textContent = '';
      this.hidden = 'hidden' in attrs;
      this.open = false;
      this.children = [];
      this.handlers = {};
      this.dataset = Object.fromEntries(Object.entries(attrs).filter(([name]) => name.startsWith('data-')).map(([name, value]) => [name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]));
    }
    set innerHTML(value) {
      this.markup = String(value);
      this.children = [
        ...[...this.markup.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/g)].map((match) => new Element(attributes(match[1]), match[2])),
        ...[...this.markup.matchAll(/<(?:input|button)\b([^>]*)>/g)].map((match) => new Element(attributes(match[1])))
      ];
    }
    get innerHTML() { return this.markup || ''; }
    querySelectorAll(selector) {
      const name = selector.match(/^\[([^\]]+)\]$/)?.[1];
      assert(name, `Unsupported fixture selector: ${selector}`);
      return this.children.filter((child) => Object.prototype.hasOwnProperty.call(child.attributes, name));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    addEventListener(type, handler) { this.handlers[type] = handler; }
    setAttribute(name, value) { this.attributes[name] = String(value); if (name === 'open') this.open = true; }
    removeAttribute(name) { delete this.attributes[name]; if (name === 'open') this.open = false; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    closest(selector) { return selector === '[data-native-command]' ? this.card : null; }
    async click() { assert.equal(typeof this.onclick, 'function'); await this.onclick({ target: this }); }
  }
  const elements = Object.fromEntries([...html.matchAll(/<[A-Za-z][A-Za-z0-9]*\b([^>]*)>/g)].map((match) => attributes(match[1])).filter((attrs) => attrs.id).map((attrs) => [attrs.id, new Element(attrs)]));
  const buttons = {};
  for (const part of html.split('<div class="native-command-card"').slice(1)) {
    const command = part.match(/data-native-command="([^"]+)"/)?.[1];
    const buttonAttrs = part.match(/<button\b([^>]*native-response-edit-btn[^>]*)>/)?.[1];
    if (!command || !buttonAttrs) continue;
    const button = new Element(attributes(buttonAttrs));
    button.card = { dataset: { nativeCommand: command } };
    buttons[command] = button;
  }
  const defaults = Object.fromEntries(variants.map((variant) => [variant, `Default ${variant}: $(user) $(detail)`]));
  const state = {
    success: true,
    responses: { vipinfo: { ...defaults }, commands: { response: 'Directory stays here' }, cliplast: { success: '', fail: 'Clip failed' } },
    defaults: { vipinfo: { ...defaults }, commands: { response: 'Default directory' } },
    clipSettings: { clip: { defaultDuration: 45 }, cliplast: { defaultDuration: 35, allowedUsernames: ['trusted_one'] } },
    maxLength: 450,
    lastClip: { url: 'https://clips.twitch.tv/Example', source: 'cliplast' },
    clipCooldowns: { cliplastSeconds: 60 },
    ...clone(overrides)
  };
  const calls = [];
  let saveResult = null;
  const $ = (id) => { assert(elements[id], `Expected real HTML element ${id}`); return elements[id]; };
  const postJson = async (url, body) => {
    calls.push({ url, body: clone(body) });
    if (url === '/native-commands/responses/get') return clone(state);
    if (url === '/native-commands/responses/save') {
      if (saveResult) return clone(saveResult);
      state.responses = clone(body.responses);
      state.clipSettings = clone(body.clipSettings);
      return { success: true, responses: clone(state.responses), clipSettings: clone(state.clipSettings) };
    }
    assert.fail(`Unexpected API call: ${url}`);
  };
  const editorStart = app.indexOf('const NATIVE_RESPONSE_FIELDS =');
  const editorEnd = app.indexOf('const USER_LEVEL_LABELS =', editorStart);
  const bindingsStart = app.indexOf("document.querySelectorAll('.native-response-edit-btn')");
  const bindingsEnd = app.indexOf('\nselectCommandsView(', bindingsStart);
  assert(editorStart >= 0 && editorEnd > editorStart && bindingsStart >= 0 && bindingsEnd > bindingsStart);
  vm.runInNewContext(`${app.slice(editorStart, editorEnd)}\n${app.slice(bindingsStart, bindingsEnd)}`, {
    $, esc: escapeHtml, postJson,
    document: { querySelectorAll: (selector) => { assert.equal(selector, '.native-response-edit-btn'); return Object.values(buttons); } }
  });
  const fields = () => Object.fromEntries($('nativeResponseFields').querySelectorAll('[data-native-response-key]').map((field) => [field.dataset.nativeResponseKey, field]));
  return { $, state, calls, buttons, fields, setSaveResult: (value) => { saveResult = value; } };
}

test('VIP info native editor opens from its real card with six labelled response fields', async () => {
  const f = fixture();
  await f.buttons.vipinfo.click();
  assert.equal(f.$('nativeResponseDialog').open, true);
  assert.equal(f.$('nativeResponseDialogTitle').textContent, '!vipinfo Responses');
  assert.deepEqual(Object.keys(f.fields()), variants);
  for (const [variant, field] of Object.entries(f.fields())) {
    assert.equal(field.value, f.state.responses.vipinfo[variant]);
    assert.equal(field.attributes.maxlength, '450');
    assert(f.$('nativeResponseFields').innerHTML.includes(`for="${field.id}"`));
    assert(f.$('nativeResponseFields').innerHTML.includes(`id="${field.attributes['aria-describedby']}"`));
  }
  assert.equal(f.$('nativeResponseVariableHelp').hidden, true);
  const content = f.$('nativeResponseFields').innerHTML;
  assert.match(content, /5 seconds globally/);
  assert.match(content, /moderators, and command aliases/);
  assert.match(content, /silently skipped/);
  assert.match(content, /cooldown is fixed/);
  assert.match(content, /invoking viewer’s own VIP/);
  assert.match(content, /overlap/);
  assert.match(content, /UTC/);
  for (const token of ['user', 'vip_type', 'remaining', 'expires_at', 'benefits', 'status', 'detail']) assert(content.includes(`$(${token})`));
  assert.equal(f.$('nativeResponseFields').querySelectorAll('[data-native-setting-key]').length, 0);
});

test('VIP info save preserves blank replies, Unicode, other command responses, and clip settings', async () => {
  const f = fixture();
  const otherResponses = clone(f.state.responses);
  const clipSettings = clone(f.state.clipSettings);
  await f.buttons.vipinfo.click();
  f.fields().none.value = '   ';
  f.fields().temporary.value = '  @$(user) — あと $(remaining) 💜 $(detail)  ';
  f.fields().booster.value = '<Booster> & $(user) 💜';
  await f.$('saveNativeResponseBtn').click();
  assert.equal(f.$('nativeResponseMsg').textContent, 'Saved.');
  assert.equal(f.state.responses.vipinfo.none, '');
  assert.equal(f.state.responses.vipinfo.temporary, '@$(user) — あと $(remaining) 💜 $(detail)');
  assert.equal(f.fields().none.value, '');
  assert.equal(f.fields().booster.value, '<Booster> & $(user) 💜');
  assert.match(f.$('nativeResponseFields').innerHTML, /&lt;Booster&gt; &amp;/);
  assert.deepEqual(f.state.responses.commands, otherResponses.commands);
  assert.deepEqual(f.state.responses.cliplast, otherResponses.cliplast);
  assert.deepEqual(f.state.clipSettings, clipSettings);
  assert.equal(f.calls.filter((call) => call.url.endsWith('/save')).length, 1);
});

test('VIP info reset loads server defaults only for that command and requires Save', async () => {
  const f = fixture();
  f.state.responses.vipinfo.permanent = 'Custom permanent response';
  const before = clone(f.state);
  await f.buttons.vipinfo.click();
  f.fields().temporary.value = 'Unsaved edit';
  await f.$('resetNativeResponseBtn').click();
  assert.equal(f.fields().permanent.value, f.state.defaults.vipinfo.permanent);
  assert.equal(f.fields().temporary.value, f.state.defaults.vipinfo.temporary);
  assert.equal(f.$('nativeResponseMsg').textContent, 'Defaults loaded. Save to apply them.');
  assert.equal(f.calls.filter((call) => call.url.endsWith('/save')).length, 0);
  assert.deepEqual(f.state, before);
  await f.$('saveNativeResponseBtn').click();
  assert.deepEqual(f.state.responses.vipinfo, f.state.defaults.vipinfo);
  assert.deepEqual(f.state.responses.commands, before.responses.commands);
  assert.deepEqual(f.state.clipSettings, before.clipSettings);
});

test('VIP info rejected save displays the server error and keeps the edited response', async () => {
  const f = fixture();
  await f.buttons.vipinfo.click();
  f.fields().temporary.value = 'Hi $(unknown_token)';
  f.setSaveResult({ success: false, error: 'Unsupported VIP info variable: unknown_token.' });
  await f.$('saveNativeResponseBtn').click();
  assert.equal(f.$('nativeResponseMsg').textContent, 'Unsupported VIP info variable: unknown_token.');
  assert.equal(f.fields().temporary.value, 'Hi $(unknown_token)');
  assert.equal(f.$('nativeResponseDialog').open, true);
});

test('VIP info edits survive reopen after saving; unsaved changes can be closed', async () => {
  const f = fixture();
  await f.buttons.vipinfo.click();
  f.fields().stream_session.value = '@$(user), enjoy this stream! $(detail)';
  await f.$('saveNativeResponseBtn').click();
  f.fields().stream_session.value = 'Unsaved replacement';
  await f.$('closeNativeResponseDialogBtn').click();
  assert.equal(f.$('nativeResponseDialog').open, false);
  await f.buttons.vipinfo.click();
  assert.equal(f.fields().stream_session.value, '@$(user), enjoy this stream! $(detail)');
});

test('switching from VIP info back to existing native settings restores their helpers and fields', async () => {
  const f = fixture();
  await f.buttons.vipinfo.click();
  await f.$('closeNativeResponseDialogBtn').click();
  await f.buttons.cliplast.click();
  assert.equal(f.$('nativeResponseVariableHelp').hidden, false);
  assert.equal(f.$('nativeResponseDialogTitle').textContent, '!cliplast Settings & Responses');
  const settings = Object.fromEntries(f.$('nativeResponseFields').querySelectorAll('[data-native-setting-key]').map((field) => [field.dataset.nativeSettingKey, field.value]));
  assert.deepEqual(settings, { defaultDuration: '35', allowedUsernames: 'trusted_one' });
  assert.match(f.$('nativeResponseFields').innerHTML, /Current Stored !last/);
  assert.match(f.$('nativeResponseFields').innerHTML, /https:\/\/clips\.twitch\.tv\/Example/);
  assert.match(f.$('nativeResponseFields').innerHTML, /60s cooldown and busy lock/);
  assert.doesNotMatch(f.$('nativeResponseFields').innerHTML, /5 seconds globally/);
});

test('admin mirrors have unique IDs, all literal app controls exist, and VIP info is available to everyone', () => {
  assert.equal(read('webui/index.html'), html);
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const match of app.matchAll(/\$\('([^']+)'\)/g)) assert(ids.includes(match[1]), `Missing app control: ${match[1]}`);
  assert.equal((html.match(/data-native-command="vipinfo"/g) || []).length, 1);
  assert.match(html, /data-native-command="vipinfo" data-user-level="everyone"/);
  assert.match(html, /aria-label="Configure !vipinfo responses"/);
});

test('public Twitch command data documents VIP info and YouTube does not register it', () => {
  const source = read('webui/commands.js');
  const start = source.indexOf('const nativeCommands =');
  const end = source.indexOf('const USER_LEVEL_LABELS', start);
  const context = {};
  vm.runInNewContext(`${source.slice(start, end)}\nglobalThis.list = nativeCommands;`, context);
  const vipinfo = context.list.find((command) => command.name === '!vipinfo');
  assert(vipinfo);
  assert.equal(vipinfo.userLevel, 'everyone');
  assert.match(vipinfo.description, /your own VIP/);
  assert.match(vipinfo.description, /5-second global cooldown/);
  assert.match(vipinfo.description, /Temporary VIP/);
  assert.match(vipinfo.description, /Stream Session VIP/);
  assert.match(vipinfo.description, /Permanent VIP/);
  assert.match(vipinfo.description, /Booster VIP/);
  assert.doesNotMatch(read('webui/youtube-commands.js'), /!vipinfo/);
  assert.doesNotMatch(read('views/youtube-commands.html'), /!vipinfo/);
});
