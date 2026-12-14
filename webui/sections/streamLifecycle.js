export function initStreamLifecycleSection({ $, postJson }) {
  const input = $('streamReconnectGraceMinutes');
  const save = $('saveStreamLifecycleBtn');
  const refresh = $('refreshStreamLifecycleBtn');
  const form = $('streamLifecycleForm');
  const message = $('streamLifecycleMsg');
  let ready = false;
  let busy = false;
  let dirty = false;

  function setMessage(text = '', bad = false) {
    message.textContent = text;
    message.classList.toggle('bad', bad);
  }

  function updateControls() {
    input.disabled = busy || !ready;
    save.disabled = busy || !ready;
    refresh.disabled = busy;
  }

  function acceptSettings(data, preserveDraft = false) {
    if (!data.success) throw new Error(data.error || 'Could not load stream settings.');
    const { graceMinutes, maxGraceMinutes } = data.streamLifecycle || {};
    if (!Number.isInteger(maxGraceMinutes) || maxGraceMinutes < 0 ||
        !Number.isInteger(graceMinutes) || graceMinutes < 0 || graceMinutes > maxGraceMinutes) {
      throw new Error('Invalid stream settings response.');
    }
    input.max = String(maxGraceMinutes);
    if (!preserveDraft) {
      input.value = String(graceMinutes);
      dirty = false;
    }
    ready = true;
  }

  async function load({ preserveDraft = true } = {}) {
    if (busy) return;
    busy = true;
    updateControls();
    setMessage('');
    try {
      acceptSettings(await postJson('/general-settings/stream-lifecycle', {}), preserveDraft && dirty);
      if (dirty) setMessage('Unsaved changes.');
    } catch (err) {
      ready = false;
      setMessage(err.message || 'Could not load stream settings.', true);
    } finally {
      busy = false;
      updateControls();
    }
  }

  async function saveSettings(event) {
    event.preventDefault();
    if (busy || !ready) return;
    const minutes = Number(input.value);
    if (!input.value.trim() || !Number.isInteger(minutes) || minutes < 0 || minutes > Number(input.max)) {
      setMessage(`Enter a whole number from 0 to ${input.max}.`, true);
      return;
    }
    busy = true;
    updateControls();
    setMessage('');
    try {
      acceptSettings(await postJson('/general-settings/stream-lifecycle/save', { graceMinutes: minutes }));
      setMessage('Saved.');
    } catch (err) {
      setMessage(err.message || 'Could not save stream settings.', true);
    } finally {
      busy = false;
      updateControls();
    }
  }

  input.addEventListener('input', () => { dirty = true; setMessage('Unsaved changes.'); });
  form.addEventListener('submit', saveSettings);
  refresh.onclick = () => load();
  updateControls();
  return { onVisibilityChange(visible) { if (visible) return load(); } };
}
