'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../webui/titleHelp.js'), 'utf8');
const modulePromise = import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

class Events {
  constructor() { this.handlers = new Map(); }
  addEventListener(name, fn) { const group = this.handlers.get(name) || new Set(); group.add(fn); this.handlers.set(name, group); }
  removeEventListener(name, fn) { this.handlers.get(name)?.delete(fn); }
  emit(name, fields = {}) {
    const event = { target: this, relatedTarget: null, pointerType: 'mouse',
      prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...fields };
    for (const fn of this.handlers.get(name) || []) fn(event);
    return event;
  }
}
class Element extends Events {
  constructor(tag = 'span') {
    super(); this.tagName = tag.toUpperCase(); this.attrs = new Map(); this.style = {}; this.hidden = false;
    this.children = []; this.parentElement = null; this.textContent = ''; this.className = ''; this.id = ''; this.open = false;
    this.rect = { left: 50, top: 100, width: 100, height: 20, right: 150, bottom: 120 };
  }
  set innerHTML(_) { throw new Error('Tooltip content must use textContent'); }
  get isConnected() { return this.root === true || Boolean(this.parentElement?.isConnected); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  hasAttribute(name) { return this.attrs.has(name); }
  removeAttribute(name) { this.attrs.delete(name); }
  appendChild(node) { node.remove(); node.parentElement = this; this.children.push(node); return node; }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((node) => node !== this); this.parentElement = null; }
  contains(other) { for (let node = other; node; node = node.parentElement) if (node === this) return true; return false; }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) {
      if (selector === 'dialog[open]' && node.tagName === 'DIALOG' && node.open) return node;
      if (selector.includes('.help-title') && node.className.split(/\s+/).includes('help-title') &&
        (node.hasAttribute('data-help') || node.hasAttribute('data-help-target'))) return node;
    }
    return null;
  }
  getBoundingClientRect() { return this.rect; }
  getClientRects() { return this.hidden || !this.isConnected ? [] : [this.rect]; }
}
async function fixture(t, { popover = true } = {}) {
  const doc = new Events(); doc.body = new Element('body'); doc.body.root = true; doc.hidden = false;
  doc.documentElement = { clientWidth: 360, clientHeight: 400 };
  const all = [];
  doc.createElement = (tag) => {
    const node = new Element(tag); all.push(node);
    if (popover) {
      node.showPopover = () => { node.popoverOpen = true; };
      node.hidePopover = () => { node.popoverOpen = false; };
    }
    return node;
  };
  doc.getElementById = (id) => all.find((node) => node.id === id && node.isConnected) || null;
  const win = new Events(); win.innerWidth = 360; win.innerHeight = 400;
  win.getComputedStyle = () => ({ visibility: 'visible' });
  const timers = new Map(); let timerId = 0; let observer;
  win.setTimeout = (fn) => { timers.set(++timerId, fn); return timerId; };
  win.clearTimeout = (id) => timers.delete(id);
  win.MutationObserver = class {
    constructor(fn) { this.fn = fn; observer = this; }
    observe() {} disconnect() { this.disconnected = true; }
  };
  const { initTitleHelp } = await modulePromise;
  const ui = initTitleHelp({ document: doc, window: win });
  t.after(() => ui.destroy());
  const tip = all[0]; tip.rect = { left: 0, top: 0, width: 280, height: 90, right: 280, bottom: 90 };
  const trigger = (text = 'Help text', parent = doc.body) => {
    const node = doc.createElement('span'); node.className = 'help-title'; node.setAttribute('data-help', text); parent.appendChild(node); return node;
  };
  return { doc, win, ui, tip, trigger, observer: () => observer,
    flush() { const pending = [...timers.values()]; timers.clear(); pending.forEach((fn) => fn()); } };
}

test('title help opens on hover and keyboard focus without changing form controls', async (t) => {
  const f = await fixture(t); const title = f.trigger(); title.setAttribute('aria-describedby', 'existing-description');
  f.doc.emit('pointerover', { target: title });
  assert.equal(f.tip.hidden, false); assert.equal(f.tip.textContent, 'Help text'); assert.equal(f.tip.popoverOpen, true);
  assert.equal(title.getAttribute('aria-describedby'), 'existing-description title-help-tooltip');
  f.doc.emit('pointerout', { target: title, relatedTarget: f.tip });
  f.doc.emit('pointerover', { target: f.tip, relatedTarget: title }); f.flush();
  assert.equal(f.tip.hidden, false, 'the tooltip remains readable when the pointer moves into it');
  f.doc.emit('pointerout', { target: f.tip }); f.flush();
  assert.equal(f.tip.hidden, true); assert.equal(title.getAttribute('aria-describedby'), 'existing-description');
  f.doc.emit('focusin', { target: title }); assert.equal(f.tip.hidden, false);
  const input = new Element('input'); f.doc.body.appendChild(input);
  const click = f.doc.emit('click', { target: input }); assert.equal(click.prevented, false); assert.equal(f.tip.hidden, true);
});

test('Escape dismisses help until the title is entered again; Enter and Space toggle it', async (t) => {
  const f = await fixture(t); const title = f.trigger(); const child = new Element('strong'); title.appendChild(child);
  f.doc.emit('pointerover', { target: title }); f.doc.emit('focusin', { target: title });
  const escape = f.doc.emit('keydown', { target: title, key: 'Escape' });
  assert(escape.prevented); assert(escape.stopped); assert(f.tip.hidden);
  f.doc.emit('pointerover', { target: child, relatedTarget: title }); f.flush();
  assert(f.tip.hidden, 'moving inside the same title must not reopen an Escape-dismissed tooltip');
  const enter = f.doc.emit('keydown', { target: title, key: 'Enter' }); assert(enter.prevented); assert(!f.tip.hidden);
  f.doc.emit('keydown', { target: title, key: ' ' }); assert(f.tip.hidden);
  f.doc.emit('pointerout', { target: title }); f.doc.emit('pointerover', { target: title }); assert(!f.tip.hidden);
});

test('touch taps open and close help despite the focus generated by tapping a label', async (t) => {
  const f = await fixture(t); const title = f.trigger();
  f.doc.emit('pointerover', { target: title, pointerType: 'touch' }); assert(f.tip.hidden);
  f.doc.emit('pointerdown', { target: title, pointerType: 'touch' });
  f.doc.emit('focusin', { target: title }); assert(f.tip.hidden);
  const click = f.doc.emit('click', { target: title }); assert(click.prevented); assert(!f.tip.hidden);
  f.doc.emit('pointerdown', { target: title, pointerType: 'touch' }); f.doc.emit('click', { target: title }); assert(f.tip.hidden);
});

test('help reads updated hidden source text and treats markup as literal text', async (t) => {
  const f = await fixture(t); const title = f.trigger(); title.removeAttribute('data-help'); title.setAttribute('data-help-target', 'duration-help');
  const source = f.doc.createElement('p'); source.id = 'duration-help'; source.hidden = true; source.textContent = '<img src=x onerror=bad> Seven days.'; f.doc.body.appendChild(source);
  f.doc.emit('focusin', { target: title }); assert.equal(f.tip.textContent, source.textContent);
  f.ui.hide(); source.textContent = 'Until this stream ends.';
  f.doc.emit('click', { target: title }); assert.equal(f.tip.textContent, 'Until this stream ends.');
  f.ui.hide(); source.textContent = ''; f.doc.emit('click', { target: title }); assert(f.tip.hidden);
});

test('floating help stays inside the viewport and works without the Popover API inside a dialog', async (t) => {
  const f = await fixture(t, { popover: false }); const dialog = f.doc.createElement('dialog'); dialog.open = true; f.doc.body.appendChild(dialog);
  const title = f.trigger('Dialog help', dialog); title.rect = { left: 320, top: 360, width: 30, height: 20, right: 350, bottom: 380 };
  f.doc.emit('focusin', { target: title }); assert.equal(f.tip.parentElement, dialog); assert.equal(f.tip.hidden, false);
  assert.equal(f.tip.style.left, '68px'); assert.equal(f.tip.style.top, '262px'); assert.equal(f.tip.style.maxWidth, '336px');
  f.doc.emit('scroll', { target: f.tip }); assert(!f.tip.hidden, 'scrolling long help must not dismiss it');
  f.doc.emit('scroll', { target: dialog }); assert(f.tip.hidden);
  f.doc.emit('click', { target: title }); f.win.emit('resize'); assert(f.tip.hidden);
  f.doc.emit('click', { target: title }); dialog.open = false; f.observer().fn(); assert(f.tip.hidden);
});

test('view changes and teardown dismiss help and preserve unrelated descriptions', async (t) => {
  const f = await fixture(t); const panel = f.doc.createElement('section'); f.doc.body.appendChild(panel); const title = f.trigger('Panel help', panel);
  f.doc.emit('focusin', { target: title }); title.setAttribute('aria-describedby', `${title.getAttribute('aria-describedby')} added-later`);
  panel.hidden = true; f.observer().fn(); assert(f.tip.hidden); assert.equal(title.getAttribute('aria-describedby'), 'added-later');
  panel.hidden = false; f.doc.emit('click', { target: title }); f.ui.destroy();
  assert.equal(f.tip.isConnected, false); assert.equal(f.observer().disconnected, true); assert.equal(title.getAttribute('aria-describedby'), 'added-later');
  f.doc.emit('pointerover', { target: title }); assert.equal(f.tip.hidden, true);
});
