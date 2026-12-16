'use strict';
// A small DOM fixture checks real form/event behavior without adding a browser
// dependency. These checks do not exercise CSS or claim visual rendering.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_VIP_RESPONSES, renderVipResponse, validateVipResponsePatch } = require('../services/vipResponses');
const html = fs.readFileSync(path.join(__dirname, '../views/admin.html'), 'utf8');
const uiSource = fs.readFileSync(path.join(__dirname, '../webui/sections/vips.js'), 'utf8');
const uiModule = import(`data:text/javascript;base64,${Buffer.from(uiSource).toString('base64')}`);

function attributes(source) {
  return Object.fromEntries([...source.matchAll(/([A-Za-z][A-Za-z0-9_-]*)(?:="([^"]*)")?/g)].map((match) => [match[1], match[2] ?? '']));
}
const escapeHtml = (value) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
async function until(predicate) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('The expected UI result did not settle.');
}

async function fixture(t, supplied = {}) {
  const { boosters: suppliedBoosters, ...suppliedVips } = supplied;
  const generatedButtons = [];
  class Element {
    constructor(id, attrs = {}) {
      this.id = id; this.attributes = attrs; this.handlers = {};
      this.value = attrs.value ?? ''; this.hidden = 'hidden' in attrs;
      this.disabled = 'disabled' in attrs; this.required = 'required' in attrs;
      this.checked = 'checked' in attrs; this.open = false; this.textContent = ''; this.html = '';
      this.classes = new Set((attrs.class || '').split(/\s+/));
      this.classList = {
        add: (...names) => names.forEach((name) => this.classes.add(name)),
        remove: (...names) => names.forEach((name) => this.classes.delete(name)),
        contains: (name) => this.classes.has(name),
        toggle: (name, force) => { const add = force === undefined ? !this.classes.has(name) : force; if (add) this.classes.add(name); else this.classes.delete(name); return add; }
      };
      this.dataset = Object.fromEntries(Object.entries(attrs).filter(([key]) => key.startsWith('data-')).map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase()), value]));
    }
    get className() { return [...this.classes].join(' '); }
    set className(value) { this.classes = new Set(String(value).split(/\s+/)); }
    get innerHTML() { return this.html; }
    set innerHTML(value) {
      this.html = String(value);
      for (let i = generatedButtons.length - 1; i >= 0; i -= 1) if (generatedButtons[i].owner === this.id) generatedButtons.splice(i, 1);
      for (const match of this.html.matchAll(/<button\b([^>]*)>/g)) {
        const element = new Element('', attributes(match[1])); element.owner = this.id; generatedButtons.push(element);
      }
    }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    removeAttribute(key) { delete this.attributes[key]; }
    addEventListener(type, callback) { (this.handlers[type] ||= []).push(callback); }
    async emit(type, properties = {}) {
      const event = { preventDefault() {}, target: this, ...properties };
      if (this[`on${type}`]) await this[`on${type}`](event);
      for (const callback of this.handlers[type] || []) await callback(event);
    }
    focus() {}
    reportValidity() { return true; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    closest(selector) { return selector === '[data-vip-action]' && this.dataset.vipAction ? this : null; }
  }
  const elements = {};
  for (const match of html.matchAll(/<([A-Za-z][A-Za-z0-9]*)\b([^>]*)>/g)) {
    const attrs = attributes(match[2]);
    if (attrs.id) elements[attrs.id] = new Element(attrs.id, attrs);
  }
  for (const match of html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
    const id = attributes(match[1]).id;
    if (!id) continue;
    const options = [...match[2].matchAll(/<option\b([^>]*)>/g)].map((option) => attributes(option[1]));
    elements[id].value = (options.find((option) => 'selected' in option) || options[0] || {}).value || '';
  }
  const $ = (id) => { assert(elements[id], `Expected HTML element ${id}`); return elements[id]; };
  const state = {
    authorization: { ready: true, authorized: true, stored: true, username: 'generalqwert', canManageRewards: true, canManageVips: true },
    rewards: [], vips: [], redemptions: [], errors: [], updatedAt: new Date().toISOString(), ...suppliedVips
  };
  const boosters = { success: true,
    settings: { enabled: false, guildId: '', removalGraceMinutes: 5, syncIntervalMinutes: 10, responses: { enabled: false, granted: '{user} now has VIP while boosting the Discord server. Thank you for the support!', removed: "{user}'s Booster VIP has ended." } },
    connection: { ready: false, botConnected: false, guildFound: false, memberIntent: 'unknown', guildName: '', error: '' },
    linking: { ready: false, twitchReady: false, discordReady: false, publicUrl: '/link-accounts' },
    members: [], unlinkedBoosters: [], lastSyncAt: null, lastError: '', ...(suppliedBoosters || {})
  };
  const calls = [];
  let response = { success: true, grant: { message: 'VIP action remains pending. Check the result.' } };
  let responseStatus = 200;
  let diagnosticsOpens = 0;
  const previous = { document: global.document, window: global.window, fetch: global.fetch };
  global.document = { hidden: false, querySelectorAll: (selector) => selector === '#vipPanel [data-vip-write]' ? generatedButtons : [] };
  global.window = { confirm: () => true, dispatchEvent() {} };
  global.fetch = async (url, options = {}) => {
    if (options.method && options.method !== 'GET') {
      calls.push({ url, method: options.method, body: JSON.parse(options.body) });
      return new Response(JSON.stringify(response), { status: responseStatus });
    }
    return new Response(JSON.stringify(url === '/vips/boosters' ? structuredClone(boosters) : { success: true, state: structuredClone(state) }));
  };
  const { initVipsSection } = await uiModule;
  const ui = initVipsSection({ $, esc: escapeHtml, onOpenDiagnostics() { diagnosticsOpens += 1; } });
  t.after(() => {
    ui.onVisibilityChange(false);
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete global[key]; else global[key] = value; }
  });
  await ui.refresh();
  const action = (name, id) => generatedButtons.find((button) => button.dataset.vipAction === name && button.dataset.vipId === id);
  const clickAction = async (name, id) => {
    const button = action(name, id); assert(button, `Expected ${name} action for ${id}`);
    await $('vipPanel').emit('click', { target: button });
  };
  const openBoosters = async () => { await $('vipBoostersTab').emit('click'); await until(() => !$('vipBoosterSaveSettingsBtn').disabled && !$('vipBoosterSyncBtn').disabled); };
  return { $, ui, state, boosters, calls, action, clickAction, openBoosters, diagnosticsOpens: () => diagnosticsOpens, setResponse: (value, status = 200) => { response = value; responseStatus = status; } };
}

test('VIP UI permanent rewards and recovery controls', async (t) => {
  await t.test('authorization help appears only when needed and opens Diagnostics without changing VIPs', async (t) => {
    const f = await fixture(t);
    assert.equal(f.$('vipAuthorizationNotice').hidden, true);
    assert.equal(f.$('vipAuthorizationMessage').textContent, '');
    assert.equal(html.includes('id="vipConnectionStatus"'), false);
    assert.equal(html.includes('id="vipConnectionsBtn"'), false);
    f.state.authorization = { ready: false, authorized: false, stored: true, canManageVips: false, canManageRewards: false,
      error: 'Reconnect the broadcaster in Diagnostics.' };
    f.state.errors = [{ message: 'Stream verification is unavailable.' }];
    await f.ui.refresh();
    assert.equal(f.$('vipAuthorizationNotice').hidden, false);
    assert.equal(f.$('vipAuthorizationMessage').textContent, f.state.authorization.error);
    assert.equal(f.$('vipGrantBtn').disabled, true);
    assert.equal(f.$('vipCreateRewardBtn').disabled, true);
    assert.equal(f.$('vipStateErrors').hidden, false);
    await f.$('vipDiagnosticsBtn').emit('click');
    assert.equal(f.diagnosticsOpens(), 1);
    assert.deepEqual(f.calls, []);
    f.state.authorization = { ready: true, authorized: true, canManageVips: true, canManageRewards: true };
    f.state.errors = [];
    await f.ui.refresh();
    assert.equal(f.$('vipAuthorizationNotice').hidden, true);
    assert.equal(f.$('vipAuthorizationMessage').textContent, '');
    assert.equal(f.$('vipStateErrors').hidden, true);
    assert.equal(f.$('vipGrantBtn').disabled, false);
  });

  await t.test('Permanent VIP creation hides duration and sends no expiry fields, preserving custom copy', async (t) => {
    const f = await fixture(t);
    await f.$('vipCreateRewardBtn').emit('click');
    f.$('vipRewardType').value = 'permanent'; await f.$('vipRewardType').emit('change');
    assert.equal(f.$('vipRewardTitle').value, 'Permanent VIP');
    assert.match(f.$('vipRewardPrompt').value, /no automatic expiry/);
    assert.equal(f.$('vipRewardDurationFields').hidden, true);
    assert.equal(f.$('vipRewardDurationAmount').disabled, true);
    assert.equal(f.$('vipLifetimeEnabled').checked, false);
    assert.equal(f.$('vipLifetimeMax').disabled, true);
    f.$('vipLifetimeEnabled').checked = true;
    await f.$('vipLifetimeEnabled').emit('change');
    assert.equal(f.$('vipLifetimeFields').hidden, false);
    assert.equal(f.$('vipLifetimeMax').disabled, false);
    f.$('vipLifetimeMax').value = '12';
    f.$('vipRewardTitle').value = 'Golden VIP'; f.$('vipRewardPrompt').value = 'Our custom reward copy.';
    f.$('vipRewardType').value = 'temporary'; await f.$('vipRewardType').emit('change');
    f.$('vipRewardType').value = 'permanent'; await f.$('vipRewardType').emit('change');
    assert.equal(f.$('vipRewardTitle').value, 'Golden VIP'); assert.equal(f.$('vipRewardPrompt').value, 'Our custom reward copy.');
    f.$('vipRewardCost').value = '12345'; f.$('vipRewardDurationAmount').value = '999999';
    await f.$('vipRewardForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveRewardBtn').disabled);
    assert.equal(f.calls[0].url, '/vips/rewards'); assert.equal(f.calls[0].body.vipType, 'permanent');
    assert.equal(f.calls[0].body.maxRedemptionsEnabled, true);
    assert.equal(f.calls[0].body.maxRedemptions, 12);
    assert.equal(Object.hasOwn(f.calls[0].body, 'durationAmount'), false);
    assert.equal(Object.hasOwn(f.calls[0].body, 'durationUnit'), false);
    assert.equal(f.$('vipMessage').textContent, 'VIP action remains pending. Check the result.');
  });

  await t.test('manual Permanent VIP sends its type and can be removed manually', async (t) => {
    const f = await fixture(t, { vips: [{ userId: '42', username: 'vipviewer', displayName: '<img src=x onerror=oops>', vipType: 'permanent', permanent: true, managed: false, origin: 'external', canRevoke: true, canExtend: false, canMakePermanent: false }] });
    assert.match(f.$('vipMembersBody').innerHTML, /Permanent VIP/); assert.match(f.$('vipMembersBody').innerHTML, /No expiry/);
    assert.match(f.$('vipMembersBody').innerHTML, /No QwertBot grant record/);
    assert(!f.$('vipMembersBody').innerHTML.includes('Granted outside QwertBot'));
    assert(!f.$('vipMembersBody').innerHTML.includes('<img')); assert(f.action('revoke', '42'));
    assert(!f.action('extend', '42')); assert.equal(f.$('vipPermanentCount').textContent, 1);
    await f.$('vipGrantBtn').emit('click'); f.$('vipGrantUsername').value = '@Viewer';
    f.$('vipGrantType').value = 'permanent'; await f.$('vipGrantType').emit('change');
    assert(f.$('vipGrantDurationFields').hidden);
    await f.$('vipDurationForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveDurationBtn').disabled);
    assert.deepEqual(f.calls[0], { url: '/vips/grants', method: 'POST', body: { username: 'viewer', vipType: 'permanent' } });
  });

  await t.test('legacy Temporary VIP keeps duration validation and explicit temporary payload', async (t) => {
    const f = await fixture(t, { rewards: [{ rewardId: 'reward1', title: 'Old reward', cost: 5000, configured: true, durationAmount: 7, durationUnit: 'days' }] });
    await f.clickAction('edit-reward', 'reward1'); assert.equal(f.$('vipRewardType').value, 'temporary');
    assert.equal(f.$('vipRewardDurationFields').hidden, false);
    f.$('vipRewardDurationAmount').value = '53'; f.$('vipRewardDurationUnit').value = 'weeks';
    await f.$('vipRewardForm').emit('submit'); assert.equal(f.calls.length, 0); assert.match(f.$('vipRewardDialogMessage').textContent, /365 days/);
    f.$('vipRewardDurationAmount').value = '365'; f.$('vipRewardDurationUnit').value = 'days';
    await f.$('vipRewardForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveRewardBtn').disabled);
    assert.equal(f.calls[0].method, 'PATCH'); assert.equal(f.calls[0].body.vipType, 'temporary'); assert.equal(f.calls[0].body.durationAmount, 365);
  });

  await t.test('Verify Status sends only inspection endpoint and displays unknown evidence distinctly', async (t) => {
    const f = await fixture(t, { redemptions: [{ redemptionId: 'r1', source: 'redemption', username: 'viewer', rewardTitle: '7 Day VIP', vipType: 'temporary', durationAmount: 7, durationUnit: 'days', status: 'review', canVerify: true, canRetry: false, canConfirm: false, canReject: true, recovery: { vipStatus: 'unknown', redemptionStatus: 'UNKNOWN', checkedAt: null, vipError: '<script>bad</script>' }, recoveryReason: 'Verify again before resolving this request.' }] });
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Unknown/); assert.match(f.$('vipRedemptionsBody').innerHTML, /Not verified yet/);
    assert(!f.$('vipRedemptionsBody').innerHTML.includes('<script>'));
    assert(!f.action('confirm-redemption', 'r1')); assert(!f.action('retry-redemption', 'r1'));
    await f.clickAction('verify-redemption', 'r1'); await until(() => f.calls.length === 1 && !f.$('vipRefreshBtn').disabled);
    assert.deepEqual(f.calls, [{ url: '/vips/redemptions/r1/verify', method: 'POST', body: {} }]);
  });

  await t.test('Confirm & Fulfill requires ownership checkbox and the exact verified receipt token', async (t) => {
    const checkedAt = new Date().toISOString();
    const f = await fixture(t, { redemptions: [{ redemptionId: 'r2', source: 'redemption', username: 'viewer', rewardTitle: '7 Day VIP', vipType: 'temporary', durationAmount: 7, durationUnit: 'days', status: 'review', canVerify: true, canConfirm: true, canRetry: false, canReject: true, recovery: { verificationId: 'abcdefghijklmnop1234', checkedAt, vipStatus: 'present', redemptionStatus: 'UNFULFILLED' } }] });
    await f.clickAction('confirm-redemption', 'r2'); assert(f.$('vipConfirmDialog').open);
    assert.match(f.$('vipConfirmEffect').textContent, /7 days expiry will start when you confirm/);
    assert.match(f.$('vipConfirmPointEffect').textContent, /points will stay spent/);
    assert(f.$('vipConfirmBtn').disabled); await f.$('vipConfirmForm').emit('submit'); assert.equal(f.calls.length, 0);
    f.$('vipConfirmOwnership').checked = true; await f.$('vipConfirmOwnership').emit('change'); assert(!f.$('vipConfirmBtn').disabled);
    await f.$('vipConfirmForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipConfirmDialog').open);
    assert.deepEqual(f.calls[0], { url: '/vips/redemptions/r2/confirm', method: 'POST', body: { confirmed: true, verificationId: 'abcdefghijklmnop1234' } });
  });

  await t.test('stale or replaced verification cannot be confirmed; manual Permanent VIP copy does not imply refunds', async (t) => {
    const f = await fixture(t, { redemptions: [{ redemptionId: 'manual-r3', source: 'manual', username: 'viewer', rewardTitle: 'Manual VIP', vipType: 'permanent', status: 'review', canVerify: true, canConfirm: true, canRetry: false, canReject: true, recovery: { verificationId: 'abcdefghijklmnop5678', checkedAt: new Date().toISOString(), vipStatus: 'present', redemptionStatus: 'NOT_APPLICABLE' } }] });
    assert(f.action('close-manual', 'manual-r3')); assert(!f.action('reject-redemption', 'manual-r3'));
    await f.clickAction('confirm-manual', 'manual-r3'); assert.equal(f.$('vipConfirmDialogTitle').textContent, 'Confirm VIP');
    assert.match(f.$('vipConfirmEffect').textContent, /Permanent VIP/); assert.match(f.$('vipConfirmEffect').textContent, /no automatic expiry/);
    assert.match(f.$('vipConfirmPointEffect').textContent, /No channel points/);
    f.$('vipConfirmOwnership').checked = true; await f.$('vipConfirmOwnership').emit('change');
    f.state.redemptions[0].recovery.verificationId = 'replacementtoken12345'; await f.ui.refresh();
    assert(f.$('vipConfirmBtn').disabled); await f.$('vipConfirmForm').emit('submit'); assert.equal(f.calls.length, 0);
    assert.match(f.$('vipConfirmDialogMessage').textContent, /expired or changed/);
    f.state.redemptions[0].recovery.stale = true; await f.ui.refresh();
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Last verified VIP status/);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Verification expired/);
  });

  await t.test('refused confirmation refreshes reconciled evidence and action flags without closing the dialog or losing its error', async (t) => {
    const f = await fixture(t, { redemptions: [{ redemptionId: 'r-conflict', source: 'redemption', username: 'viewer', rewardTitle: 'VIP', vipType: 'temporary', durationAmount: 7, durationUnit: 'days', status: 'review', canVerify: true, canConfirm: true, canRetry: false, canReject: true, recovery: { verificationId: 'abcdefghijklmnop9012', checkedAt: new Date().toISOString(), vipStatus: 'present', redemptionStatus: 'UNFULFILLED' } }] });
    await f.clickAction('confirm-redemption', 'r-conflict');
    f.$('vipConfirmOwnership').checked = true; await f.$('vipConfirmOwnership').emit('change');
    // The server sees a cancellation during its locked recheck and saves that
    // evidence before returning a conflict instead of adopting the badge.
    Object.assign(f.state.redemptions[0], { status: 'canceled', canVerify: false, canConfirm: false, canRetry: false, canReject: false });
    f.state.redemptions[0].recovery.redemptionStatus = 'CANCELED';
    f.state.redemptions[0].recovery.verificationId = 'replacementreceipt12';
    const refusal = 'Twitch has canceled this request. Its VIP badge was not adopted.';
    f.setResponse({ success: false, error: refusal }, 409);
    await f.$('vipConfirmForm').emit('submit');
    await until(() => f.calls.length === 1 && !f.$('vipCloseConfirmBtn').disabled);
    assert.equal(f.$('vipConfirmDialog').open, true);
    assert.equal(f.$('vipConfirmBtn').disabled, true);
    assert.equal(f.$('vipConfirmDialogMessage').textContent, refusal);
    assert.equal(f.$('vipMessage').textContent, refusal);
    assert.match(f.$('vipConfirmEvidence').innerHTML, /Canceled \/ Refunded/);
    assert(!f.action('confirm-redemption', 'r-conflict')); assert(!f.action('reject-redemption', 'r-conflict'));
    assert.equal(f.calls.length, 1);
  });

  await t.test('confirmation audit uses shared WebUI identity and refunds remain available with reward scope alone', async (t) => {
    const f = await fixture(t, { authorization: { ready: false, authorized: true, stored: true, canManageVips: false, canManageRewards: true }, redemptions: [
      { redemptionId: 'refund1', source: 'redemption', username: 'viewer', vipType: 'permanent', status: 'refund_pending', canVerify: true, canRetry: true, canReject: true },
      { redemptionId: 'complete1', source: 'redemption', username: 'done', vipType: 'permanent', status: 'fulfilled', canVerify: false, canConfirm: false, canRetry: false, canReject: false, confirmation: { actor: 'authenticated_webui', confirmedAt: '2026-12-09T10:00:00Z' } }
    ] });
    assert.equal(f.action('reject-redemption', 'refund1').disabled, false);
    assert.equal(f.action('retry-redemption', 'refund1').disabled, true);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Shared moderator session/);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /individual moderator identity is not recorded/);
    assert(!f.action('confirm-redemption', 'complete1'));
  });

  await t.test('new rewards inherit shared defaults, custom preview makes no request, and blank outcomes stay silent', async (t) => {
    const f = await fixture(t);
    await f.$('vipCreateRewardBtn').emit('click');
    assert.equal(f.$('vipResponsesEnabled').checked, true);
    assert.equal(f.$('vipRewardResponseMode').value, 'inherit');
    assert.equal(f.$('vipRewardCustomResponses').hidden, true);
    f.$('vipRewardResponseMode').value = 'override'; await f.$('vipRewardResponseMode').emit('change');
    assert.equal(f.$('vipRewardCustomResponses').hidden, false);
    assert.match(f.$('vipRewardPrompt').value, /wait.*expire/i);
    assert.equal(f.$('vipResponseAlreadyTemporary').value, DEFAULT_VIP_RESPONSES.alreadyTemporary);
    assert.equal(f.$('vipResponseAlreadySession').value, DEFAULT_VIP_RESPONSES.alreadySession);
    assert.equal(f.$('vipResponseAlreadyPermanent').value, DEFAULT_VIP_RESPONSES.alreadyPermanent);
    assert.match(f.$('vipResponsePreview').textContent, /@exampleviewer/);
    f.$('vipRewardCost').value = '25000';
    f.$('vipResponseSuccess').value = ''; await f.$('vipResponseSuccess').emit('input');
    assert.match(f.$('vipResponsePreview').textContent, /silent.*blank/);
    assert.equal(f.calls.length, 0);
    f.$('vipResponseReview').value = 'Review for @{user}: {reward}';
    await f.$('vipRewardForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveRewardBtn').disabled);
    assert.equal(f.calls[0].body.responses.enabled, true);
    assert.equal(f.calls[0].body.responses.success, '');
    assert.equal(f.calls[0].body.responses.review, 'Review for @{user}: {reward}');
    assert.equal(f.calls[0].url, '/vips/rewards');
  });

  await t.test('legacy rewards remain silent until enabled and retain saved descriptions with a stale-default hint', async (t) => {
    const legacyPrompt = 'Temporary VIP access. Repeat redemptions extend your remaining VIP time.';
    const f = await fixture(t, { rewards: [{ rewardId: 'legacy', title: 'Legacy VIP', prompt: legacyPrompt, cost: 5000, configured: true, durationAmount: 7, durationUnit: 'days' }] });
    await f.clickAction('edit-reward', 'legacy');
    assert.equal(f.$('vipResponsesEnabled').checked, false);
    assert.match(f.$('vipResponsePreview').textContent, /responses are off/);
    assert.equal(f.$('vipRewardPrompt').value, legacyPrompt);
    assert.equal(f.$('vipRewardDescriptionNotice').hidden, false);
    assert.match(f.$('vipRewardDescriptionNotice').textContent, /now require no active VIP/);
    await f.$('vipRewardForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveRewardBtn').disabled);
    assert.equal(f.calls[0].body.responses.enabled, false);
    assert.equal(f.calls[0].body.prompt, legacyPrompt);
    assert.equal(f.calls[0].method, 'PATCH');
  });

  await t.test('editing an existing reward preserves enabled state, custom response text, and intentionally blank fields', async (t) => {
    const responses = { ...DEFAULT_VIP_RESPONSES, enabled: false, success: '', alreadyTemporary: 'Wait {remaining}; refund confirmed.', alreadyPermanent: '', failed: 'Refunded @{user}.', review: 'Please review {reward}.', refundPending: 'Awaiting refund for {display_name}.' };
    const f = await fixture(t, { rewards: [{ rewardId: 'configured', title: 'Custom VIP', prompt: 'My custom description.', cost: 123, configured: true, vipType: 'permanent', responses }] });
    await f.clickAction('edit-reward', 'configured');
    assert.equal(f.$('vipResponseSuccess').value, ''); assert.equal(f.$('vipResponseAlreadyTemporary').value, responses.alreadyTemporary);
    f.$('vipRewardCost').value = '456';
    await f.$('vipRewardForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveRewardBtn').disabled);
    assert.deepEqual(f.calls[0].body.responses, responses);
    assert.equal(f.calls[0].body.prompt, 'My custom description.');
  });

  await t.test('response preview handles Unicode, clips token expansion safely, and rejects malformed templates and commands', async (t) => {
    const f = await fixture(t);
    await f.$('vipCreateRewardBtn').emit('click'); f.$('vipRewardCost').value = '1000';
    f.$('vipRewardResponseMode').value = 'override'; await f.$('vipRewardResponseMode').emit('change');
    f.$('vipRewardTitle').value = 'A deliberately long reward title';
    f.$('vipResponseSuccess').value = `${'🙂'.repeat(492)}{reward}`; await f.$('vipResponseSuccess').emit('input');
    assert.equal(Array.from(f.$('vipResponseSuccess').value).length, 500);
    assert.equal(Array.from(f.$('vipResponsePreview').textContent).length, 500);
    assert.equal(f.$('vipResponsePreview').textContent, renderVipResponse({ ...DEFAULT_VIP_RESPONSES, success: f.$('vipResponseSuccess').value }, 'success', { reward: f.$('vipRewardTitle').value }));
    assert.match(f.$('vipResponsePreviewDetail').textContent, /Shortened/);
    assert.equal(f.calls.length, 0);
    f.$('vipResponseSuccess').value = '🙂'.repeat(501);
    await f.$('vipRewardForm').emit('submit'); assert.equal(f.calls.length, 0); assert.match(f.$('vipRewardDialogMessage').textContent, /at most 500/);
    f.$('vipResponseSuccess').value = 'Hello {unknown}';
    await f.$('vipRewardForm').emit('submit'); assert.equal(f.calls.length, 0); assert.match(f.$('vipRewardDialogMessage').textContent, /unsupported token/);
    f.$('vipResponseSuccess').value = '/ban viewer';
    await f.$('vipRewardForm').emit('submit'); assert.equal(f.calls.length, 0); assert.match(f.$('vipRewardDialogMessage').textContent, /slash or dot command/);
    f.$('vipResponseSuccess').value = '🙂'.repeat(500);
    await f.$('vipRewardForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveRewardBtn').disabled);
    assert.equal(Array.from(f.calls[0].body.responses.success).length, 500);
  });

  await t.test('response preview and submitted text match server normalization, variables, and command safeguards', async (t) => {
    const f = await fixture(t);
    await f.$('vipCreateRewardBtn').emit('click'); f.$('vipRewardCost').value = '25000';
    f.$('vipRewardResponseMode').value = 'override'; await f.$('vipRewardResponseMode').emit('change');
    f.$('vipRewardDurationAmount').value = '2'; f.$('vipRewardDurationUnit').value = 'weeks';
    const template = '  ... @{user}\n{display_name}: {reward} | {vip_type} {duration} | {remaining} {expires_at} | {points} | {reason}\u200b  ';
    f.$('vipResponseSuccess').value = template; await f.$('vipResponseSuccess').emit('input');
    const expected = renderVipResponse({ ...DEFAULT_VIP_RESPONSES, success: template }, 'success', {
      user: 'exampleviewer', display_name: 'ExampleViewer', reward: '7 Day VIP', vip_type: 'temporary',
      duration: 2 * 7 * 86400, remaining: 2 * 86400 + 3 * 3600, expires_at: '2030-01-08T20:00:00Z', points: 25000
    });
    assert.equal(f.$('vipResponsePreview').textContent, expected);
    assert.equal(f.$('vipResponseSuccessCount').textContent, `${Array.from(validateVipResponsePatch({ success: template }).success).length}/500`);
    f.$('vipRewardType').value = 'permanent'; await f.$('vipRewardType').emit('change');
    f.$('vipResponseAlreadyTemporary').value = '{vip_type} / {duration} / {remaining} / {expires_at}';
    f.$('vipResponsePreviewType').value = 'alreadyTemporary'; await f.$('vipResponsePreviewType').emit('change');
    assert.equal(f.$('vipResponsePreview').textContent, renderVipResponse({ ...DEFAULT_VIP_RESPONSES, alreadyTemporary: f.$('vipResponseAlreadyTemporary').value }, 'alreadyTemporary', {
      vip_type: 'permanent', remaining: 2 * 86400 + 3 * 3600, expires_at: '2030-01-08T20:00:00Z'
    }));
    assert.match(f.$('vipResponsePreview').textContent, /Permanent VIP \/ no automatic expiry \/ 2 days 3 hours/);
    f.$('vipRewardType').value = 'temporary'; await f.$('vipRewardType').emit('change');
    f.$('vipResponsePreviewType').value = 'success'; await f.$('vipResponsePreviewType').emit('change');
    f.$('vipResponseSuccess').value = '\u200b /123';
    await f.$('vipRewardForm').emit('submit'); assert.equal(f.calls.length, 0); assert.match(f.$('vipRewardDialogMessage').textContent, /slash or dot command/);
    f.$('vipResponseSuccess').value = '{reward}'; f.$('vipRewardTitle').value = '.ban viewer'; await f.$('vipResponseSuccess').emit('input');
    assert.match(f.$('vipResponsePreview').textContent, /would be silent/); assert.equal(f.calls.length, 0);
    f.$('vipResponseSuccess').value = template; f.$('vipRewardTitle').value = '7 Day VIP'; await f.$('vipResponseSuccess').emit('input');
    await f.$('vipRewardForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveRewardBtn').disabled);
    assert.equal(f.calls[0].body.responses.success, validateVipResponsePatch({ success: template }).success);
  });

  await t.test('chat delivery failures stay separate from a fulfilled VIP result', async (t) => {
    const f = await fixture(t, { redemptions: [{ redemptionId: 'delivered-vip', username: 'viewer', rewardTitle: 'VIP', vipType: 'permanent', status: 'fulfilled', canRetry: false, canReject: false, canConfirm: false, responseNotices: [
      { outcome: 'success', status: 'unknown', lastError: '<script>Network result unconfirmed</script>' },
      { outcome: 'review', status: 'unknown_expired', lastError: 'Delivery could not be confirmed. Its delivery window ended; no automatic resend.' },
      { outcome: 'refundPending', status: 'expired' }
    ] }] });
    assert.match(f.$('vipRedemptionsBody').innerHTML, />Fulfilled</);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Chat response delivery/);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Delivery unconfirmed/);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Unconfirmed · delivery window closed/);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /no automatic resend/);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Expired without sending/);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Chat delivery is separate from the VIP and refund result/);
    assert(!f.$('vipRedemptionsBody').innerHTML.includes('<script>'));
    assert(!f.action('retry-redemption', 'delivered-vip'));
    assert.equal(f.$('vipAttentionCount').textContent, 0);
  });

  await t.test('a full lifetime reward shows its count and editing it keeps manual pause off', async (t) => {
    const f = await fixture(t, { rewards: [{ rewardId: 'sale', configured: true, title: 'Permanent VIP',
      vipType: 'permanent', cost: 50000, enabled: true, paused: true, autoPausedReason: 'lifetime_limit',
      maxRedemptionsEnabled: true, maxRedemptions: 10, lifetimeSuccessful: 10 }] });
    assert.match(f.$('vipRewardList').innerHTML, /10\/10 redeemed/);
    assert.match(f.$('vipRewardList').innerHTML, /Automatically paused/);
    await f.clickAction('edit-reward', 'sale');
    assert.equal(f.$('vipRewardPaused').checked, false);
    assert.equal(f.$('vipLifetimeEnabled').checked, true);
    assert.equal(f.$('vipLifetimeMax').value, 10);
  });

  await t.test('First! preset is an unsaved Stream Session reward with a successful-grant quota and inherited responses', async (t) => {
    const f = await fixture(t, { settings: { reconnectGraceMinutes: 5, responses: { ...DEFAULT_VIP_RESPONSES } }, session: { status: 'offline' } });
    await f.$('vipFirstPresetBtn').emit('click');
    assert.equal(f.calls.length, 0); assert.equal(f.$('vipRewardDialog').open, true);
    assert.equal(f.$('vipRewardTitle').value, 'First!'); assert.equal(f.$('vipRewardCost').value, 1);
    assert.equal(f.$('vipRewardType').value, 'stream_session'); assert.equal(f.$('vipRewardMaxPerStream').value, 1);
    assert.equal(f.$('vipRewardDurationFields').hidden, true); assert.equal(f.$('vipRewardDurationAmount').disabled, true);
    assert.equal(f.$('vipRewardResponseMode').value, 'inherit'); assert.equal(f.$('vipRewardCustomResponses').hidden, true);
    assert.match(f.$('vipRewardMaxPerStreamLabel').textContent, /Successful VIPs per session/);
    assert.match(f.$('vipRewardLimitsHelp').textContent, /Refunded attempts that never granted VIP do not use a place/);
    assert.match(f.$('vipRewardLimitsHelp').textContent, /granted VIP still counts if removed later/);
    assert.match(f.$('vipRewardDialogMessage').textContent, /No reward has been created/);
    await f.$('vipRewardForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveRewardBtn').disabled);
    const body = f.calls[0].body;
    assert.equal(f.calls[0].url, '/vips/rewards'); assert.equal(body.vipType, 'stream_session'); assert.equal(body.maxPerStream, 1);
    assert.equal(body.maxRedemptionsEnabled, false);
    assert.equal(body.responseMode, 'inherit'); assert(!Object.hasOwn(body, 'responses'));
    assert(!Object.hasOwn(body, 'durationAmount')); assert(!Object.hasOwn(body, 'durationUnit'));
  });

  await t.test('session status, grace expiry, and automatic reward pauses stay distinct from manual pause controls', async (t) => {
    const f = await fixture(t, {
      settings: { reconnectGraceMinutes: 5, responses: { ...DEFAULT_VIP_RESPONSES } },
      session: { sessionId: 'session1', status: 'grace', startedAt: '2026-12-10T10:00:00Z', offlineAt: '2026-12-10T12:00:00Z', graceEndsAt: '2026-12-10T12:05:00Z' },
      vips: [{ userId: 'session-viewer', username: 'firstviewer', vipType: 'stream_session', status: 'active', managed: true, sessionStatus: 'grace', sessionGraceEndsAt: '2026-12-10T12:05:00Z', canExtend: false, canMakePermanent: true, canRevoke: true }],
      rewards: [{ rewardId: 'first', title: 'First!', cost: 1, configured: true, vipType: 'stream_session', enabled: true, paused: true, manualPaused: true, autoPausedReason: 'offline', sessionSuccessful: 1, sessionReserved: 0, maxPerStream: 1, responseMode: 'inherit' }],
      redemptions: [{ redemptionId: 'old-session-request', source: 'redemption', username: 'oldviewer', rewardTitle: 'First!', vipType: 'stream_session', status: 'review', canVerify: true, canConfirm: false, canRetry: false, canReject: true, recovery: { vipStatus: 'present', redemptionStatus: 'UNFULFILLED', sessionStatus: 'live', sessionEligible: false, sessionError: 'The original stream session is not active. <unsafe>' } }]
    });
    assert.equal(f.$('vipSessionStatus').textContent, 'RECONNECT GRACE');
    assert.match(f.$('vipSessionDetail').textContent, /keeps the same session and VIP quota/);
    assert.equal(f.$('vipSessionCount').textContent, 1); assert.equal(f.$('vipManagedCount').textContent, 0);
    assert.match(f.$('vipMembersBody').innerHTML, /Stream Session VIP/); assert.match(f.$('vipMembersBody').innerHTML, /Reconnect grace ends/);
    assert(!f.action('extend', 'session-viewer')); assert(f.action('permanent', 'session-viewer'));
    assert.match(f.$('vipRewardList').innerHTML, /1 of 1 redeemed/);
    assert.match(f.$('vipRewardList').innerHTML, /Automatically paused while the stream is offline/);
    assert.match(f.$('vipRewardList').innerHTML, /manual pause is also active/);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Stream session eligibility/);
    assert.match(f.$('vipRedemptionsBody').innerHTML, /Not confirmed for this request/);
    assert(!f.$('vipRedemptionsBody').innerHTML.includes('<unsafe>')); assert(!f.action('confirm-redemption', 'old-session-request'));
    f.state.rewards[0].manualPaused = false;
    f.setResponse({ success: true, reward: { message: 'Manual pause removed. Automatic pause remains.' } });
    await f.clickAction('pause-reward', 'first'); await until(() => f.calls.length === 1 && !f.$('vipRefreshBtn').disabled);
    assert.deepEqual(f.calls[0], { url: '/vips/rewards/first', method: 'PATCH', body: { paused: false } });
    assert.match(f.$('vipRewardList').innerHTML, /Automatically paused/);
    assert(!f.$('vipRewardList').innerHTML.includes('manual pause is also active'));
  });

  await t.test('manual Stream Session VIP checks Twitch on submit despite unknown or offline cached status', async (t) => {
    const f = await fixture(t, { session: { status: 'unknown' } });
    await f.$('vipGrantBtn').emit('click'); f.$('vipGrantUsername').value = 'viewer';
    f.$('vipGrantType').value = 'stream_session'; await f.$('vipGrantType').emit('change');
    assert(f.$('vipGrantDurationFields').hidden); assert.equal(f.$('vipSaveDurationBtn').disabled, false);
    assert.equal(f.$('vipSaveDurationBtn').textContent, 'Check stream & grant VIP');
    assert.match(f.$('vipGrantDurationHelp').textContent, /check Twitch before granting/);
    const refusal = 'Twitch reports the channel is offline. Stream Session VIP was not granted.';
    f.state.session.status = 'offline'; f.setResponse({ success: false, error: refusal }, 409);
    await f.$('vipDurationForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveDurationBtn').disabled);
    assert.deepEqual(f.calls[0], { url: '/vips/grants', method: 'POST', body: { username: 'viewer', vipType: 'stream_session' } });
    assert.equal(f.$('vipDurationDialog').open, true); assert.equal(f.$('vipDurationDialogMessage').textContent, refusal);
    assert.equal(f.$('vipMessage').textContent, refusal); assert.equal(f.$('vipSessionStatus').textContent, 'OFFLINE');
    // Cached offline status must not prevent a fresh, authoritative check on
    // another submission, including the first grant of a later stream.
    await f.$('vipDurationForm').emit('submit'); await until(() => f.calls.length === 2 && !f.$('vipSaveDurationBtn').disabled);
    assert.deepEqual(f.calls[1], f.calls[0]);
    assert.equal(f.$('vipDurationDialog').open, true); assert.equal(f.$('vipDurationDialogMessage').textContent, refusal);
    assert.equal(f.$('vipSaveDurationBtn').textContent, 'Check stream & grant VIP');
  });

  await t.test('Responses saves shared messages independently while polling preserves the draft', async (t) => {
    const f = await fixture(t, { settings: { reconnectGraceMinutes: 5, responses: { ...DEFAULT_VIP_RESPONSES } } });
    await f.$('vipSettingsTab').emit('click');
    assert.equal(f.$('vipSettingsView').hidden, false); assert.equal(f.$('vipMembersView').hidden, true);
    assert.equal(f.$('vipRewardDialog').open, false);
    assert.equal(html.includes('id="vipReconnectGraceMinutes"'), false);
    assert.equal(html.includes('id="vipSettingsForm"'), false);
    f.$('vipSharedResponseSuccess').value = 'Shared hello @{user}!'; await f.$('vipSharedResponseSuccess').emit('input');
    f.state.settings.reconnectGraceMinutes = 9;
    await f.ui.refresh();
    assert.equal(f.$('vipSharedResponseSuccess').value, 'Shared hello @{user}!'); assert.match(f.$('vipResponsesUnsaved').textContent, /Unsaved/);
    f.state.settings.responses.success = 'Shared hello @{user}!';
    f.setResponse({ success: true, settings: f.state.settings });
    await f.$('vipResponseSettingsForm').emit('submit');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, '/vips/settings'); assert.deepEqual(Object.keys(f.calls[0].body), ['responses']);
    assert.equal(f.calls[0].body.responses.success, 'Shared hello @{user}!'); assert.equal(f.calls[0].body.responses.alreadySession, DEFAULT_VIP_RESPONSES.alreadySession);
    assert.equal(f.$('vipResponsesUnsaved').textContent, ''); assert.equal(f.$('vipRewardDialog').open, false);
  });

  await t.test('existing reward responses can be edited from settings and custom text survives inheritance switches', async (t) => {
    const responses = { ...DEFAULT_VIP_RESPONSES, enabled: false, success: '', review: 'Custom review @{user}.' };
    const f = await fixture(t, { authorization: { ready: false, canManageRewards: false, canManageVips: false }, settings: { reconnectGraceMinutes: 5, responses: { ...DEFAULT_VIP_RESPONSES } }, rewards: [{ rewardId: 'custom', title: 'Custom VIP', cost: 123, configured: true, vipType: 'permanent', responses }] });
    await f.$('vipSettingsTab').emit('click'); f.$('vipResponseTarget').value = 'custom'; await f.$('vipResponseTarget').emit('change');
    assert.equal(f.$('vipSharedResponseMode').value, 'override'); assert.equal(f.$('vipSharedResponseSuccess').value, '');
    assert.equal(f.$('vipSaveResponsesBtn').disabled, false);
    assert.equal(f.$('vipSharedResponsesEnabled').checked, false);
    f.$('vipSharedResponseMode').value = 'inherit'; await f.$('vipSharedResponseMode').emit('change');
    assert.equal(f.$('vipSharedResponseSuccess').disabled, true); assert.equal(f.$('vipSharedResponseSuccess').value, DEFAULT_VIP_RESPONSES.success);
    f.$('vipSharedResponseMode').value = 'override'; await f.$('vipSharedResponseMode').emit('change');
    assert.equal(f.$('vipSharedResponseSuccess').disabled, false); assert.equal(f.$('vipSharedResponseSuccess').value, '');
    assert.equal(f.$('vipSharedResponseReview').value, responses.review);
    f.$('vipSharedResponseReview').value = 'Updated review @{user}.'; await f.$('vipSharedResponseReview').emit('input');
    f.state.rewards[0].responses.review = 'Updated review @{user}.';
    f.setResponse({ success: true, reward: { message: 'Responses saved.' } });
    await f.$('vipResponseSettingsForm').emit('submit');
    assert.equal(f.calls[0].url, '/vips/rewards/custom'); assert.deepEqual(Object.keys(f.calls[0].body), ['responseMode', 'responses']);
    assert.equal(f.calls[0].body.responseMode, 'override'); assert.equal(f.calls[0].body.responses.success, '');
    assert.equal(f.calls[0].body.responses.enabled, false); assert.equal(f.$('vipRewardDialog').open, false);
    f.$('vipSharedResponseMode').value = 'inherit'; await f.$('vipSharedResponseMode').emit('change');
    f.state.rewards[0].responseMode = 'inherit';
    await f.$('vipResponseSettingsForm').emit('submit');
    assert.deepEqual(f.calls[1].body, { responseMode: 'inherit' });
    f.$('vipSharedResponseMode').value = 'override'; await f.$('vipSharedResponseMode').emit('change');
    assert.equal(f.$('vipSharedResponseReview').value, 'Updated review @{user}.'); assert.equal(f.$('vipSharedResponseSuccess').value, '');
  });

  await t.test('shared master mute silences override previews and session samples match server wording', async (t) => {
    const responses = { ...DEFAULT_VIP_RESPONSES, success: '{vip_type}: {duration}; {remaining}; {expires_at}' };
    const f = await fixture(t, { settings: { reconnectGraceMinutes: 5, responses: { ...responses, enabled: false } }, rewards: [{ rewardId: 'session-reward', title: 'First!', cost: 1, configured: true, vipType: 'stream_session', responseMode: 'override', responses }] });
    f.$('vipResponseTarget').value = 'session-reward'; await f.$('vipResponseTarget').emit('change');
    assert.equal(f.$('vipSharedResponsesEnabled').checked, true); assert.equal(f.$('vipResponseMasterNotice').hidden, false);
    assert.match(f.$('vipSharedResponsePreview').textContent, /All VIP redemption responses are turned off/);
    assert.match(f.$('vipRewardList').innerHTML, /Custom · Off/);
    f.$('vipResponseTarget').value = 'shared'; await f.$('vipResponseTarget').emit('change');
    assert.equal(f.$('vipSharedResponsesEnabledLabel').textContent, 'Enable VIP redemption responses');
    f.$('vipSharedResponsesEnabled').checked = true; await f.$('vipSharedResponsesEnabled').emit('change');
    f.$('vipSharedResponseVipType').value = 'stream_session'; await f.$('vipSharedResponseVipType').emit('change');
    assert.equal(f.$('vipSharedResponsePreview').textContent, renderVipResponse(responses, 'success', { vip_type: 'stream_session' }));
    f.$('vipSharedResponseAlreadySession').value = '{vip_type}: {duration}; {remaining}; {expires_at}';
    f.$('vipSharedResponseVipType').value = 'permanent'; f.$('vipSharedResponsePreviewType').value = 'alreadySession'; await f.$('vipSharedResponsePreviewType').emit('change');
    assert.equal(f.$('vipSharedResponsePreview').textContent, renderVipResponse({ ...responses, alreadySession: '{vip_type}: {duration}; {remaining}; {expires_at}' }, 'alreadySession', { vip_type: 'permanent' }));
    assert.equal(f.calls.length, 0);
  });

  await t.test('a refunded ambiguous assignment with a held session place remains in recovery until verified', async (t) => {
    const reason = 'Points were refunded, but VIP assignment is unconfirmed. This session place stays reserved until Twitch confirms the badge is absent.';
    const f = await fixture(t, { redemptions: [
      { redemptionId: 'held-refund', source: 'redemption', username: 'heldviewer', rewardTitle: 'First!', vipType: 'stream_session', status: 'refunded', twitchStatus: 'CANCELED', sessionQuotaHeld: true, recoveryReason: reason, canVerify: true, canConfirm: false, canRetry: false, canReject: false },
      { redemptionId: 'ordinary-refund', source: 'redemption', username: 'finishedviewer', rewardTitle: 'VIP', vipType: 'temporary', status: 'refunded', twitchStatus: 'CANCELED', sessionQuotaHeld: false, canVerify: false, canConfirm: false, canRetry: false, canReject: false }
    ] });
    assert.equal(f.$('vipAttentionCount').textContent, 1);
    f.$('vipRedemptionFilter').value = 'attention'; await f.$('vipRedemptionFilter').emit('change');
    const table = f.$('vipRedemptionsBody').innerHTML;
    assert.match(table, /heldviewer/); assert(!table.includes('finishedviewer'));
    assert.match(table, /vip-badge-warn">Refunded/); assert.match(table, /Session quota held/);
    assert(table.includes(reason)); assert.match(table, /Not verified yet/);
    assert(f.action('verify-redemption', 'held-refund')); assert(!f.action('reject-redemption', 'held-refund'));
    assert(!f.action('confirm-redemption', 'held-refund')); assert(!f.action('retry-redemption', 'held-refund'));
  });

  await t.test('Booster settings preserve drafts and blanks, validate tokens and intervals, and obey the shared preview mute', async (t) => {
    const f = await fixture(t, { settings: { reconnectGraceMinutes: 5, responses: { ...DEFAULT_VIP_RESPONSES, enabled: false } } });
    await f.openBoosters(); assert.equal(f.$('vipBoostersView').hidden, false);
    assert.equal(f.$('vipBoosterResponsesEnabled').checked, false); assert.match(f.$('vipBoosterResponsePreview').textContent, /shared VIP response master/);
    f.$('vipBoosterGuildId').value = '123456789012345678'; await f.$('vipBoosterGuildId').emit('input');
    f.$('vipBoosterEnabled').checked = true; await f.$('vipBoosterEnabled').emit('change');
    f.$('vipBoosterResponsesEnabled').checked = true; await f.$('vipBoosterResponsesEnabled').emit('change');
    f.$('vipBoosterResponseGranted').value = '@{user} boosts {server} as {discord_user}.'; await f.$('vipBoosterResponseGranted').emit('input');
    f.$('vipBoosterResponseRemoved').value = ''; await f.$('vipBoosterResponseRemoved').emit('input');
    await f.ui.refresh();
    assert.equal(f.$('vipBoosterGuildId').value, '123456789012345678'); assert.equal(f.$('vipBoosterResponseRemoved').value, '');
    assert.equal(f.$('vipBoosterMasterNotice').hidden, false); assert.equal(f.calls.length, 0);
    f.$('vipBoosterGuildId').value = '123'; await f.$('vipBoosterSettingsForm').emit('submit');
    assert.equal(f.calls.length, 0); assert.match(f.$('vipBoosterSettingsMessage').textContent, /16 to 22 digits/);
    f.$('vipBoosterGuildId').value = '123456789012345678';
    f.$('vipBoosterSyncInterval').value = '61'; await f.$('vipBoosterSettingsForm').emit('submit');
    assert.equal(f.calls.length, 0); assert.match(f.$('vipBoosterSettingsMessage').textContent, /1 to 60/);
    f.$('vipBoosterSyncInterval').value = '10'; f.$('vipBoosterResponseGranted').value = '{reward}';
    await f.$('vipBoosterSettingsForm').emit('submit'); assert.equal(f.calls.length, 0); assert.match(f.$('vipBoosterSettingsMessage').textContent, /unsupported token/);
    f.$('vipBoosterResponseGranted').value = '@{user} boosts {server} as {discord_user}.';
    f.setResponse({ success: true, message: 'Booster settings saved.' });
    await f.$('vipBoosterSettingsForm').emit('submit');
    assert.deepEqual(f.calls[0], { url: '/vips/boosters/settings', method: 'PATCH', body: { enabled: true, guildId: '123456789012345678', removalGraceMinutes: 5, syncIntervalMinutes: 10, responses: { enabled: true, granted: '@{user} boosts {server} as {discord_user}.', removed: '' } } });
  });

  await t.test('Booster member status is escaped and manual linking requires verified ownership before its exact request', async (t) => {
    const f = await fixture(t, { boosters: {
      settings: { enabled: true, guildId: '123456789012345678', removalGraceMinutes: 5, syncIntervalMinutes: 10, responses: { enabled: false } },
      connection: { ready: true, botConnected: true, guildFound: true, memberIntent: 'requested', guildName: 'Qwert Server', error: '' },
      linking: { ready: true, twitchReady: true, discordReady: true },
      members: [
        { linkId: 'link1', discordUserId: '223456789012345678', discordUsername: '<script>discord</script>', twitchUserId: '42', twitchUsername: 'viewer', linked: true, boosting: null, vipStatus: 'waiting_slot', manualPaused: false, sourceLabels: ['Permanent VIP'], error: '<img src=x> Slot status uncertain' },
        { linkId: 'link2', discordUserId: '423456789012345678', discordUsername: 'other.member', twitchUserId: '43', twitchUsername: 'otherviewer', linked: true, boosting: null, vipStatus: 'disabled', linkSource: 'manual', sourceLabels: ['Temporary VIP'] }
      ],
      unlinkedBoosters: [{ discordUserId: '323456789012345678', discordUsername: 'new.booster', boosting: true }]
    } });
    await f.openBoosters();
    const rows = f.$('vipBoosterMembersBody').innerHTML;
    assert.match(rows, /Waiting for a VIP slot/); assert.match(rows, /Unknown/); assert.match(rows, /Permanent VIP/);
    assert.match(rows, /Synchronization off/); assert.match(rows, /Moderator-verified link/);
    assert.match(f.$('vipBoosterUpdatedAt').textContent, /^Last sync:/);
    assert(!rows.includes('<script>')); assert(!rows.includes('<img'));
    await f.clickAction('booster-prefill', '323456789012345678');
    assert.equal(f.$('vipBoosterManualDiscordId').value, '323456789012345678'); assert.equal(f.calls.length, 0);
    f.$('vipBoosterManualTwitchUsername').value = '@NewViewer';
    await f.$('vipBoosterManualLinkForm').emit('submit'); assert.equal(f.calls.length, 0);
    f.$('vipBoosterManualVerified').checked = true; await f.$('vipBoosterManualVerified').emit('change');
    f.$('vipBoosterManualDiscordId').value = '12345678901234567890123'; await f.$('vipBoosterManualLinkForm').emit('submit');
    assert.equal(f.calls.length, 0); assert.match(f.$('vipBoosterManualLinkMessage').textContent, /16 to 22 digits/);
    f.$('vipBoosterManualDiscordId').value = '323456789012345678';
    f.setResponse({ success: true, message: 'Moderator-verified link saved.' });
    await f.$('vipBoosterManualLinkForm').emit('submit');
    assert.deepEqual(f.calls[0], { url: '/vips/boosters/links', method: 'POST', body: { discordUserId: '323456789012345678', twitchUsername: 'newviewer' } });
    assert.equal(f.$('vipBoosterManualVerified').checked, false);
    await f.clickAction('booster-verify', 'link1'); await until(() => f.calls.length === 2 && !f.$('vipBoosterSyncBtn').disabled);
    assert.deepEqual(f.calls[1], { url: '/vips/boosters/links/link1/verify', method: 'POST', body: {} });
    await f.clickAction('booster-pause', '42'); await until(() => f.calls.length === 3 && !f.$('vipBoosterSyncBtn').disabled);
    assert.deepEqual(f.calls[2], { url: '/vips/boosters/users/42', method: 'PATCH', body: { paused: true } });
    await f.clickAction('booster-unlink', 'link1'); await until(() => f.calls.length === 4 && !f.$('vipBoosterSyncBtn').disabled);
    assert.deepEqual(f.calls[3], { url: '/vips/boosters/links/link1', method: 'DELETE', body: {} });
  });

  await t.test('mixed VIP benefits show Booster access without changing expiry semantics and Booster recovery uses no points', async (t) => {
    const f = await fixture(t, { authorization: { ready: false, authorized: true, canManageVips: true, canManageRewards: false },
      vips: [
        { userId: '41', username: 'mixedviewer', vipType: 'temporary', status: 'active', expiresAt: '2026-12-20T12:00:00Z', canExtend: true, canMakePermanent: true, canRevoke: true, activeSources: [{ type: 'temporary', label: 'Temporary VIP' }, { type: 'booster', label: 'Discord Booster' }] },
        { userId: '42', username: 'boosterviewer', vipType: 'booster', status: 'active', canExtend: false, canMakePermanent: true, canRevoke: true, activeSources: [{ type: 'booster', label: 'Discord Booster' }] }
      ],
      redemptions: [{ redemptionId: 'booster-review', source: 'booster', username: 'boosterviewer', vipType: 'booster', status: 'review', canVerify: true, canConfirm: true, canRetry: false, canReject: true, recovery: { verificationId: 'boosterverification1234', checkedAt: new Date().toISOString(), vipStatus: 'present', redemptionStatus: 'NOT_APPLICABLE' } }]
    });
    assert.equal(f.$('vipBoosterCount').textContent, 2); assert.equal(f.$('vipManagedCount').textContent, 1);
    assert.match(f.$('vipMembersBody').innerHTML, /Other active VIP access can keep this badge/);
    assert.match(f.$('vipMembersBody').innerHTML, /While eligible Discord boosting continues/);
    assert(!f.action('extend', '42')); assert(f.action('permanent', '42'));
    f.$('vipMemberFilter').value = 'booster'; await f.$('vipMemberFilter').emit('change');
    assert.match(f.$('vipMembersBody').innerHTML, /mixedviewer/); assert.match(f.$('vipMembersBody').innerHTML, /boosterviewer/);
    assert(f.action('close-manual', 'booster-review')); assert(!f.action('reject-redemption', 'booster-review'));
    await f.clickAction('confirm-manual', 'booster-review');
    assert.equal(f.$('vipConfirmDialogTitle').textContent, 'Confirm VIP');
    assert.match(f.$('vipConfirmEffect').textContent, /Booster VIP/);
    assert.match(f.$('vipConfirmPointEffect').textContent, /No channel points/);
    f.$('vipConfirmOwnership').checked = true; await f.$('vipConfirmOwnership').emit('change'); assert.equal(f.$('vipConfirmBtn').disabled, false);
    await f.$('vipConfirmForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipConfirmDialog').open);
    assert.deepEqual(f.calls[0].body, { confirmed: true, verificationId: 'boosterverification1234' });
  });
});
