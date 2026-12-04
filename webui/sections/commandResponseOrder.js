export function responseOrderMarkup() {
  return `<div class="command-response-order" hidden>
    <span class="command-response-drag" draggable="true" title="Drag to reorder" aria-hidden="true">&#8942;&#8942;</span>
    <strong class="command-response-number"></strong>
    <div class="command-response-move"><button type="button" class="secondary command-response-up" aria-label="Move response up">&uarr;</button><button type="button" class="secondary command-response-down" aria-label="Move response down">&darr;</button></div>
  </div>`;
}

export function updateResponseOrder(container, enabled) {
  if (!container) return;
  const rows = [...container.querySelectorAll('.custom-response-row')];
  rows.forEach((row, index) => {
    const bar = row.querySelector('.command-response-order');
    if (!bar) return;
    bar.hidden = !enabled;
    bar.querySelector('.command-response-number').textContent = `Response ${index + 1}`;
    bar.querySelector('.command-response-up').disabled = index === 0;
    bar.querySelector('.command-response-down').disabled = index === rows.length - 1;
  });
}

export function bindResponseOrder(row, onChange) {
  const bar = row.querySelector('.command-response-order');
  if (!bar) return;
  const handle = bar.querySelector('.command-response-drag');
  bar.querySelector('.command-response-up').onclick = () => {
    if (row.previousElementSibling) row.parentElement.insertBefore(row, row.previousElementSibling);
    onChange();
  };
  bar.querySelector('.command-response-down').onclick = () => {
    if (row.nextElementSibling) row.parentElement.insertBefore(row.nextElementSibling, row);
    onChange();
  };
  handle.addEventListener('dragstart', (event) => {
    if (bar.hidden) { event.preventDefault(); return; }
    row.classList.add('command-response-dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', 'command-response');
  });
  handle.addEventListener('dragend', () => {
    row.classList.remove('command-response-dragging');
    row.parentElement?.querySelectorAll('.command-response-drop-target').forEach((item) => item.classList.remove('command-response-drop-target'));
  });
  row.addEventListener('dragover', (event) => {
    const source = row.parentElement?.querySelector('.command-response-dragging');
    if (!source || source === row || bar.hidden) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    row.classList.add('command-response-drop-target');
  });
  row.addEventListener('dragleave', (event) => {
    if (!row.contains(event.relatedTarget)) row.classList.remove('command-response-drop-target');
  });
  row.addEventListener('drop', (event) => {
    const source = row.parentElement?.querySelector('.command-response-dragging');
    if (!source || source === row || bar.hidden) return;
    event.preventDefault();
    const rect = row.getBoundingClientRect();
    row.parentElement.insertBefore(source, event.clientY > rect.top + rect.height / 2 ? row.nextElementSibling : row);
    row.classList.remove('command-response-drop-target');
    source.classList.remove('command-response-dragging');
    onChange();
  });
}
