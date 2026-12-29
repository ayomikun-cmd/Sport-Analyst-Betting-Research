/* Sport Analyst — keep a locked copy of this phone's things, and open it on a new one (client) */

import { SAVED_KEYS, joinSaved, keysFor, lock, newCode, readCode, showCode, unlock } from './sync-code.js';

const SYNC_KEY = 'sa.sync';
const SAVE_EVERY_MS = 3 * 60_000;

const $ = (selector) => document.querySelector(selector);
const out = $('#sync-status');

const read = (key) => {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
};
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));

async function api(body) {
  const res = await fetch('/api/sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

/** Everything worth moving, as this phone has it now. */
function collect() {
  return Object.fromEntries(SAVED_KEYS.map((key) => [key, read(key)]).filter(([, value]) => value !== null));
}

/** A short mark of what was last saved, to skip saving the same thing again. */
function markOf(value) {
  let hash = 5381;
  for (const letter of JSON.stringify(value)) hash = (Math.imul(hash, 33) ^ letter.charCodeAt(0)) >>> 0;
  return hash.toString(36);
}

// Making the key takes about a second, so it is made once.
let made = null;
async function keys(code) {
  if (made?.code !== code) made = { code, ...(await keysFor(code)) };
  return made;
}

let saving = null;
async function save({ code, rev }) {
  const things = collect();
  const { id, key } = await keys(code);
  const done = await api({ action: 'save', id, rev, data: await lock(key, things) });
  write(SYNC_KEY, { code, rev: done.rev, savedAt: done.savedAt, mark: markOf(things) });
}

async function saveIfChanged() {
  const sync = read(SYNC_KEY);
  if (saving || !readCode(sync?.code) || sync.moved || markOf(collect()) === sync.mark) return;
  saving = save(sync);
  try {
    await saving;
  } catch (error) {
    // Another phone has carried on with this code; writing here would undo it.
    if (error.status === 409) write(SYNC_KEY, { ...sync, moved: true });
  } finally {
    saving = null;
    render();
  }
}

function render() {
  const sync = read(SYNC_KEY);
  const on = Boolean(readCode(sync?.code));
  $('#sync-off').hidden = on;
  $('#sync-on').hidden = !on;
  if (!on) return;
  $('#sync-code').textContent = showCode(sync.code);
  $('#sync-here').hidden = !sync.moved;
  $('#sync-when').textContent = sync.moved
    ? 'Another phone is using this code now, so this one has stopped saving.'
    : `Saved ${new Date(sync.savedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}. It saves again by itself when something changes.`;
}

/** Brings the saved copy here, joined with what this phone already has. */
async function restore(code) {
  const { id, key } = await keys(code);
  const saved = await api({ action: 'load', id });
  const things = await unlock(key, saved.data);
  for (const name of SAVED_KEYS) {
    const joined = joinSaved(things[name], read(name));
    if (joined !== null && joined !== undefined) write(name, joined);
  }
  await save({ code, rev: saved.rev });
}

async function run(button, busy, work) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busy;
  out.textContent = '';
  try {
    await saving?.catch(() => null);
    await work();
  } catch (error) {
    out.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = label;
    render();
  }
}

$('#sync-start').addEventListener('click', (event) =>
  run(event.currentTarget, 'Saving…', async () => {
    await save({ code: newCode(), rev: 0 });
    out.textContent =
      'Saved. Keep the code somewhere safe: without it nobody, including this site, can open your copy.';
  }),
);

$('#sync-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const code = readCode($('#sync-input').value);
  if (!code) {
    out.textContent = 'That is not a full code. It has 16 letters and numbers.';
    return;
  }
  run(event.submitter || event.target.querySelector('button'), 'Restoring…', async () => {
    await restore(code);
    // Every part of the page reads what it needs when it opens.
    location.reload();
  });
});

$('#sync-here').addEventListener('click', (event) =>
  run(event.currentTarget, 'Restoring…', async () => {
    await restore(read(SYNC_KEY).code);
    location.reload();
  }),
);

$('#sync-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(showCode(read(SYNC_KEY).code));
    out.textContent = 'Code copied.';
  } catch {
    out.textContent = 'Copying is blocked here. Write the code down instead.';
  }
});

$('#sync-stop').addEventListener('click', (event) => {
  if (!window.confirm('Delete the saved copy? What is on this phone stays, but the code will stop working.')) return;
  run(event.currentTarget, 'Deleting…', async () => {
    const { id } = await keys(read(SYNC_KEY).code);
    await api({ action: 'remove', id });
    localStorage.removeItem(SYNC_KEY);
    out.textContent = 'The saved copy is deleted. Everything on this phone is still here.';
  });
});

render();
setInterval(saveIfChanged, SAVE_EVERY_MS);
setTimeout(saveIfChanged, 20_000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) saveIfChanged();
});
