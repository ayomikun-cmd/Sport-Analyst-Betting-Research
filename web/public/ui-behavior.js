const busyCounts = new WeakMap();

function slipSummary(slip) {
  const rows = Array.isArray(slip?.picks) ? slip.picks : Array.isArray(slip?.kept) ? slip.kept : [];
  const selections = rows
    .slice(0, 20)
    .map((row) => {
      const event = String(row.event || '').slice(0, 50);
      const market = String(row.market || 'market').slice(0, 32);
      const selection = String(row.pick || row.selection || '').slice(0, 32);
      const price = Number(row.price ?? row.odds);
      return `${event}: ${market} ${selection}${Number.isFinite(price) ? ` @${price.toFixed(2)}` : ''}`;
    })
    .filter((row) => row !== ': market ');
  if (!selections.length) return '';
  const range = slip.startDay
    ? slip.startDay === slip.endDay
      ? `for ${slip.startDay}`
      : `from ${slip.startDay} to ${slip.endDay}`
    : '';
  const target = Number(slip.target);
  return `Slip context ${range}${Number.isFinite(target) ? `, target ${target}` : ''}, ${Number(slip.combined || 0).toFixed(2)} combined odds: ${selections.join('; ')}`.slice(
    0,
    1200,
  );
}

export function askHistory(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .slice(0, -1)
    .slice(-4)
    .filter((message) => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
    .map((message) => {
      const context = slipSummary(message.build || message.trim);
      const prefix = message.content.slice(0, context ? 200 : 800);
      return {
        role: message.role,
        content: [prefix, context].filter(Boolean).join('\n').slice(0, 1400),
      };
    });
}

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
