'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createModSessionManager } = require('../middleware/modSession');
const { registerGeneralSettingsRoutes } = require('../routes/generalSettings');
const { createStreamReactionGrace, graceDelayMs } = require('../services/streamReactionGrace');
const root = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const uiSource = read('webui/sections/streamLifecycle.js');
const uiModule = import(`data:text/javascript;base64,${Buffer.from(uiSource).toString('base64')}`);

function fixture({ connected = true } = {}) {
  let value = { reconnectGraceMinutes: 8, responses: { enabled: false, success: 'Custom' } };
  const writes = [], routes = new Map();
  const service = createStreamReactionGrace({ namespace: 'test',
    readSharedSettings: async () => structuredClone(value),
    writeSharedSettings: async patch => { writes.push(patch); value = { ...value, ...patch }; },
    assertOperation: async () => {} });
  const sessions = createModSessionManager({ password: 'test' });
  let cookie = '';
  sessions.createSession({ setHeader: (_, v) => { cookie = v.split(';')[0]; } });
  registerGeneralSettingsRoutes({ post: (route, ...handlers) => routes.set(route, handlers) }, {
    requireModSession: sessions.requireSession, getDatabaseConnected: () => connected, streamReactionGrace: service });
  async function call(route, body = {}, authenticated = true) {
    const handlers = routes.get(`/general-settings/stream-lifecycle${route}`);
    assert.ok(handlers);
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    const req = { body, headers: { cookie: authenticated ? cookie : 'sqwert_mod_session=forged' } };
    await handlers[0](req, res, () => handlers[1](req, res));
    return res;
  }
  return { service, writes, call, value: () => value };
}

test('General Settings reads and writes the existing shared value, without changing VIP responses or the accepted disconnect deadline', async () => {
  const f = fixture();
  assert.deepEqual((await f.call('')).body, { success: true, streamLifecycle: { graceMinutes: 8, maxGraceMinutes: 60 } });
  const originalOffline = { type: 'stream.offline', streamReactionGraceMinutes: 8 };
  assert.deepEqual((await f.call('/save', { graceMinutes: 5, responses: { enabled: true } })).body,
    { success: true, streamLifecycle: { graceMinutes: 5, maxGraceMinutes: 60 } });
  assert.deepEqual(f.writes, [{ reconnectGraceMinutes: 5 }]);
  assert.equal((await f.service.getSettings()).graceMinutes, 5);
  assert.deepEqual(f.value().responses, { enabled: false, success: 'Custom' });
  assert.equal(graceDelayMs(originalOffline), 480000);
  for (const graceMinutes of [0, 60]) {
    assert.equal((await f.call('/save', { graceMinutes })).statusCode, 200);
    assert.equal((await f.call('')).body.streamLifecycle.graceMinutes, graceMinutes);
  }
});

test('General Settings rejects unauthorized or malformed writes, and fails closed when storage is unavailable', async () => {
  const f = fixture();
  assert.equal((await f.call('', {}, false)).statusCode, 401);
  assert.equal((await f.call('/save', { graceMinutes: 5 }, false)).statusCode, 401);
  for (const graceMinutes of [undefined, null, '', '5', true, 1.5, -1, 61, NaN, Infinity, [], {}]) {
    assert.equal((await f.call('/save', { graceMinutes })).statusCode, 400);
  }
  assert.equal(f.writes.length, 0);
  const offline = fixture({ connected: false });
  assert.equal((await offline.call('')).statusCode, 503);
  assert.equal((await offline.call('/save', { graceMinutes: 5 })).statusCode, 503);
  assert.equal(offline.writes.length, 0);
});

test('only General Settings contains an editable stream reconnect grace control, in both dashboard templates', () => {
  for (const name of ['views/admin.html', 'webui/index.html']) {
    const html = read(name);
    const general = html.slice(html.indexOf('id="generalSettingsPanel"'));
    assert.equal((html.match(/id="streamReconnectGraceMinutes"/g) || []).length, 1);
    assert.match(general, /<h3>Stream Lifecycle<\/h3>[\s\S]*?id="streamReconnectGraceMinutes"/);
    assert.doesNotMatch(html, /id="(?:streamReactionGraceMinutes|vipReconnectGraceMinutes|vipSettingsForm)"/);
    // Booster removal grace remains a separate feature-specific setting.
    assert.match(html, /id="vipBoosterRemovalGrace"/);
  }
  assert.equal(read('webui/index.html'), read('views/admin.html'));
  assert.doesNotMatch(read('webui/sections/eventSubReactions.js'), /streamReactionGrace|saveStreamReactionGraceBtn/);
  assert.doesNotMatch(read('webui/sections/vips.js'), /vipReconnectGraceMinutes|vipSettingsForm|Responses & Settings/);
  assert.match(read('webui/app.js'), /platform === 'general'[\s\S]*?streamLifecycle\.onVisibilityChange\(true\)/);
  assert.doesNotMatch(read('routes/eventSubReactions.js'), /reconnect-grace|streamReactionGrace/);
  assert.match(read('server.js'), /registerGeneralSettingsRoutes\(app, \{[\s\S]*?streamReactionGrace\s*\}\)/);
});

function element() {
  const handlers = {};
  const classes = new Set();
  return { value: '', max: '60', disabled: false, textContent: '', classes,
    classList: { toggle(name, value) { if (value) classes.add(name); else classes.delete(name); } },
    addEventListener(name, handler) { handlers[name] = handler; },
    async emit(name) { await handlers[name]?.({ preventDefault() {} }); } };
}
async function uiFixture() {
  const ids = ['streamReconnectGraceMinutes', 'saveStreamLifecycleBtn', 'refreshStreamLifecycleBtn', 'streamLifecycleForm', 'streamLifecycleMsg'];
  const elements = Object.fromEntries(ids.map(id => [id, element()]));
  const $ = id => { assert.ok(elements[id], id); return elements[id]; };
  let value = 8, fail = '', malformed = false;
  const calls = [];
  const { initStreamLifecycleSection } = await uiModule;
  const ui = initStreamLifecycleSection({ $, postJson: async (url, body) => {
    calls.push({ url, body });
    if (fail) return { success: false, error: fail };
    if (malformed) return { success: true, streamLifecycle: { graceMinutes: null, maxGraceMinutes: 60 } };
    if (url.endsWith('/save')) value = body.graceMinutes;
    return { success: true, streamLifecycle: { graceMinutes: value, maxGraceMinutes: 60 } };
  } });
  return { $, ui, calls, input: $('streamReconnectGraceMinutes'), save: $('saveStreamLifecycleBtn'), form: $('streamLifecycleForm'), msg: $('streamLifecycleMsg'),
    setFail: s => { fail = s; }, setMalformed: flag => { malformed = flag; } };
}

test('General Settings UI loads the saved value, preserves a draft, validates input, and saves only grace', async () => {
  const f = await uiFixture();
  assert.equal(f.input.disabled, true); assert.equal(f.save.disabled, true);
  assert.equal(f.calls.length, 0);
  await f.ui.onVisibilityChange(false);
  assert.equal(f.calls.length, 0);
  await f.ui.onVisibilityChange(true);
  assert.equal(f.input.value, '8'); assert.equal(f.input.disabled, false);
  for (const value of ['', ' ', '1.5', '61', '-1']) {
    f.input.value = value; await f.form.emit('submit');
    assert.equal(f.msg.classes.has('bad'), true);
  }
  assert.equal(f.calls.length, 1);
  f.input.value = '5'; await f.input.emit('input');
  await f.ui.onVisibilityChange(false); await f.ui.onVisibilityChange(true);
  assert.equal(f.input.value, '5'); assert.equal(f.msg.textContent, 'Unsaved changes.');
  await f.form.emit('submit');
  assert.deepEqual(f.calls.at(-1), { url: '/general-settings/stream-lifecycle/save', body: { graceMinutes: 5 } });
  assert.equal(f.msg.textContent, 'Saved.');
  await f.ui.onVisibilityChange(true); assert.equal(f.input.value, '5');
  f.input.value = '0'; await f.form.emit('submit');
  assert.equal(f.calls.at(-1).body.graceMinutes, 0);
});

test('General Settings UI does not overwrite settings on load failure or malformed data, and retries a failed save', async () => {
  const f = await uiFixture();
  f.setFail('Database unavailable'); await f.ui.onVisibilityChange(true);
  assert.equal(f.input.disabled, true); assert.equal(f.save.disabled, true);
  assert.equal(f.msg.textContent, 'Database unavailable');
  await f.form.emit('submit'); assert.equal(f.calls.length, 1);
  f.setFail(''); f.setMalformed(true); await f.ui.onVisibilityChange(true);
  assert.equal(f.input.disabled, true); assert.match(f.msg.textContent, /Invalid stream settings/);
  f.setMalformed(false); await f.$('refreshStreamLifecycleBtn').onclick();
  assert.equal(f.input.disabled, false); assert.equal(f.input.value, '8');
  f.input.value = '10'; await f.input.emit('input'); f.setFail('Save unavailable');
  await f.form.emit('submit'); assert.equal(f.input.value, '10'); assert.equal(f.save.disabled, false); assert.equal(f.msg.textContent, 'Save unavailable');
  f.setFail(''); await f.form.emit('submit'); assert.equal(f.msg.textContent, 'Saved.');
});
