'use strict';
// A small DOM fixture checks real form/event behavior without adding a browser
// dependency. These checks do not exercise CSS or claim visual rendering.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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
    rewards: [], vips: [], redemptions: [], errors: [], updatedAt: new Date().toISOString(), ...supplied
  };
  const calls = [];
  let response = { success: true, grant: { message: 'VIP action remains pending. Check the result.' } };
  let responseStatus = 200;
  const previous = { document: global.document, window: global.window, fetch: global.fetch };
  global.document = { hidden: false, querySelectorAll: (selector) => selector === '#vipPanel [data-vip-write]' ? generatedButtons : [] };
  global.window = { confirm: () => true, dispatchEvent() {} };
  global.fetch = async (url, options = {}) => {
    if (options.method && options.method !== 'GET') {
      calls.push({ url, method: options.method, body: JSON.parse(options.body) });
      return new Response(JSON.stringify(response), { status: responseStatus });
    }
    return new Response(JSON.stringify({ success: true, state: structuredClone(state) }));
  };
  const { initVipsSection } = await uiModule;
  const ui = initVipsSection({ $, esc: escapeHtml, onOpenConnections() {} });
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
  return { $, ui, state, calls, action, clickAction, setResponse: (value, status = 200) => { response = value; responseStatus = status; } };
}

test('VIP UI permanent rewards and recovery controls', async (t) => {
  await t.test('Permanent VIP creation hides duration and sends no expiry fields, preserving custom copy', async (t) => {
    const f = await fixture(t);
    await f.$('vipCreateRewardBtn').emit('click');
    f.$('vipRewardType').value = 'permanent'; await f.$('vipRewardType').emit('change');
    assert.equal(f.$('vipRewardTitle').value, 'Permanent VIP');
    assert.match(f.$('vipRewardPrompt').value, /no automatic expiry/);
    assert.equal(f.$('vipRewardDurationFields').hidden, true);
    assert.equal(f.$('vipRewardDurationAmount').disabled, true);
    f.$('vipRewardTitle').value = 'Golden VIP'; f.$('vipRewardPrompt').value = 'Our custom reward copy.';
    f.$('vipRewardType').value = 'temporary'; await f.$('vipRewardType').emit('change');
    f.$('vipRewardType').value = 'permanent'; await f.$('vipRewardType').emit('change');
    assert.equal(f.$('vipRewardTitle').value, 'Golden VIP'); assert.equal(f.$('vipRewardPrompt').value, 'Our custom reward copy.');
    f.$('vipRewardCost').value = '12345'; f.$('vipRewardDurationAmount').value = '999999';
    await f.$('vipRewardForm').emit('submit'); await until(() => f.calls.length === 1 && !f.$('vipSaveRewardBtn').disabled);
    assert.equal(f.calls[0].url, '/vips/rewards'); assert.equal(f.calls[0].body.vipType, 'permanent');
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
});
