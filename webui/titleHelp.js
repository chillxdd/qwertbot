const TRIGGER = '.help-title[data-help], .help-title[data-help-target]';

// One floating tooltip keeps help readable inside scrolling editors and dialogs.
export function initTitleHelp({ document: doc = globalThis.document, window: win = globalThis.window } = {}) {
  if (!doc?.body || !win) return { hide() {}, destroy() {} };
  const tip = doc.createElement('div');
  let serial = 1;
  let tipId = 'title-help-tooltip';
  while (doc.getElementById(tipId)) tipId = `title-help-tooltip-${++serial}`;
  tip.id = tipId;
  tip.className = 'title-help-tooltip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  let active = null;
  let hovered = null;
  let focused = null;
  let pressed = null;
  let pinned = false;
  let tipHovered = false;
  let closeTimer = null;
  const listeners = [];

  const triggerFor = (node) => node?.closest?.(TRIGGER) || null;
  const contentFor = (trigger) => {
    const sourceId = trigger?.getAttribute('data-help-target');
    return String(sourceId ? doc.getElementById(sourceId)?.textContent || '' : trigger?.getAttribute('data-help') || '').trim();
  };
  const cancelClose = () => {
    if (closeTimer !== null) win.clearTimeout(closeTimer);
    closeTimer = null;
  };
  function visible(trigger) {
    if (!trigger || trigger.isConnected === false || doc.hidden) return false;
    for (let node = trigger; node; node = node.parentElement) {
      if (node.hidden || node.hasAttribute?.('inert') || node.getAttribute?.('aria-hidden') === 'true' ||
        (node.tagName === 'DIALOG' && !node.open)) return false;
    }
    if (trigger.getClientRects && !trigger.getClientRects().length) return false;
    return !['hidden', 'collapse'].includes(win.getComputedStyle?.(trigger)?.visibility);
  }
  function hide() {
    cancelClose();
    if (active) {
      const describedBy = (active.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== tipId);
      if (describedBy.length) active.setAttribute('aria-describedby', describedBy.join(' '));
      else active.removeAttribute('aria-describedby');
      active.setAttribute('aria-expanded', 'false');
    }
    try { tip.hidePopover?.(); } catch (_) { /* The tooltip may already be closed. */ }
    tip.hidden = true;
    active = null;
    pinned = false;
    tipHovered = false;
  }
  function position(trigger) {
    const margin = 12;
    const viewportWidth = Number(win.innerWidth) || doc.documentElement.clientWidth;
    const viewportHeight = Number(win.innerHeight) || doc.documentElement.clientHeight;
    tip.style.maxWidth = `${Math.max(0, Math.min(340, viewportWidth - margin * 2))}px`;
    const anchor = trigger.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    const left = Math.max(margin, Math.min(anchor.left + anchor.width / 2 - box.width / 2, viewportWidth - box.width - margin));
    const below = anchor.bottom + 8;
    const top = below + box.height <= viewportHeight - margin ? below : Math.max(margin, anchor.top - box.height - 8);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }
  function show(trigger) {
    const text = contentFor(trigger);
    if (!text || !visible(trigger)) { hide(); return; }
    cancelClose();
    if (active && active !== trigger) hide();
    active = trigger;
    tip.textContent = text;
    const host = trigger.closest('dialog[open]') || doc.body;
    if (tip.parentElement !== host) host.appendChild(tip);
    tip.hidden = false;
    if (typeof tip.showPopover === 'function') {
      tip.setAttribute('popover', 'manual');
      try { tip.showPopover(); }
      catch (_) { tip.removeAttribute('popover'); }
    }
    const describedBy = new Set((trigger.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
    describedBy.add(tipId);
    trigger.setAttribute('aria-describedby', [...describedBy].join(' '));
    trigger.setAttribute('aria-expanded', 'true');
    position(trigger);
  }
  function closeWhenUnused() {
    cancelClose();
    closeTimer = win.setTimeout(() => {
      closeTimer = null;
      if (active && !pinned && hovered !== active && focused !== active && !tipHovered) hide();
    }, 140);
  }
  function toggle(trigger) {
    if (active === trigger) hide();
    else { show(trigger); pinned = active === trigger; }
  }
  function listen(target, name, callback, capture = false) {
    target.addEventListener(name, callback, capture);
    listeners.push(() => target.removeEventListener(name, callback, capture));
  }

  listen(doc, 'pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    if (tip.contains(event.target)) { tipHovered = true; cancelClose(); return; }
    const trigger = triggerFor(event.target);
    if (!trigger || trigger.contains(event.relatedTarget)) return;
    hovered = trigger;
    show(trigger);
  });
  listen(doc, 'pointerout', (event) => {
    if (event.pointerType === 'touch') return;
    if (tip.contains(event.target) && !tip.contains(event.relatedTarget)) tipHovered = false;
    const trigger = triggerFor(event.target);
    if (trigger && !trigger.contains(event.relatedTarget)) {
      if (hovered === trigger) hovered = null;
    }
    closeWhenUnused();
  });
  listen(doc, 'pointerdown', (event) => {
    pressed = triggerFor(event.target);
    if (!pressed && !tip.contains(event.target)) hide();
  });
  listen(doc, 'pointercancel', () => { pressed = null; });
  listen(doc, 'focusin', (event) => {
    const trigger = triggerFor(event.target);
    if (!trigger || trigger.contains(event.relatedTarget)) return;
    focused = trigger;
    if (pressed !== trigger) show(trigger);
  });
  listen(doc, 'focusout', (event) => {
    const trigger = triggerFor(event.target);
    if (trigger && !trigger.contains(event.relatedTarget)) {
      if (focused === trigger) focused = null;
      pinned = false;
      closeWhenUnused();
    }
  });
  listen(doc, 'click', (event) => {
    const trigger = triggerFor(event.target);
    pressed = null;
    if (trigger) { event.preventDefault(); toggle(trigger); }
    else if (!tip.contains(event.target)) hide();
  });
  listen(doc, 'keydown', (event) => {
    pressed = null;
    if (event.key === 'Escape' && active) {
      hide();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const trigger = triggerFor(event.target);
    if (trigger && !event.repeat && ['Enter', ' '].includes(event.key)) {
      event.preventDefault();
      toggle(trigger);
    }
  }, true);
  listen(doc, 'scroll', (event) => { if (!tip.contains(event.target)) hide(); }, true);
  listen(doc, 'close', () => hide(), true);
  listen(doc, 'visibilitychange', () => { if (doc.hidden) hide(); });
  listen(win, 'resize', hide);
  listen(win, 'blur', hide);
  const observer = typeof win.MutationObserver === 'function' ? new win.MutationObserver(() => {
    if (active && !visible(active)) hide();
  }) : null;
  observer?.observe(doc.body, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['hidden', 'inert', 'aria-hidden', 'class', 'style', 'open'] });

  return {
    hide,
    destroy() {
      hide();
      listeners.forEach((remove) => remove());
      observer?.disconnect();
      tip.remove();
    }
  };
}
