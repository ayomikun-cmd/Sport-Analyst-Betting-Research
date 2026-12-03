const busyCounts = new WeakMap();

export function setBusy(button, busy, busyText = 'Working…') {
  if (!button) return;
  if (busy) {
    const count = busyCounts.get(button) || 0;
    if (count === 0) button.dataset.label = button.textContent;
    busyCounts.set(button, count + 1);
    button.textContent = busyText;
    button.setAttribute('aria-busy', 'true');
  } else {
    const count = Math.max(0, (busyCounts.get(button) || 0) - 1);
    if (count > 0) {
      busyCounts.set(button, count);
      return;
    }
    busyCounts.delete(button);
    button.textContent = button.dataset.label || button.textContent;
    delete button.dataset.label;
    button.removeAttribute('aria-busy');
  }
  button.disabled = busy;
}
