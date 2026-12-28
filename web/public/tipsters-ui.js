/* Sport Analyst — tipster records (client) */

const KEYS_STORAGE = 'sa.tipsterKeys';
const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
const price = (value) => (Number.isFinite(Number(value)) && value ? Number(value).toFixed(2) : '—');
const when = (iso) =>
  iso ? new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
const SOURCE_LABEL = { telegram: 'Telegram', x: 'X', site: 'Posted here' };

let toastTimer;
function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 4000);
}

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const post = (path, body) =>
  api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function loadKeys() {
  try {
    return JSON.parse(localStorage.getItem(KEYS_STORAGE) || '{}') || {};
  } catch {
    return {};
  }
}
function saveKey(handle, key) {
  try {
    localStorage.setItem(KEYS_STORAGE, JSON.stringify({ ...loadKeys(), [handle]: key }));
  } catch {
    /* storage off: the key is still shown once */
  }
}

const KEY_FORMAT = 'sport-analyst-posting-key';

/** Saves the key as a small file, so a cleared browser does not lose it. */
function downloadKey(handle) {
  const key = loadKeys()[handle];
  if (!key) return;
  const url = URL.createObjectURL(
    new Blob([JSON.stringify({ format: KEY_FORMAT, handle, key }, null, 2)], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = `sport-analyst-key-${handle}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderKeys() {
  const handles = Object.keys(loadKeys());
  $('#tipster-key-list').innerHTML = handles.length
    ? `<ul>${handles.map((handle) => `<li><b>${escapeHtml(handle)}</b><button class="btn btn-ghost btn-sm" type="button" data-key-download="${escapeHtml(handle)}">Download key</button></li>`).join('')}</ul>`
    : '<p class="hint">No keys in this browser yet.</p>';
}

async function restoreKey(file) {
  if (!file) return;
  try {
    if (file.size > 10_000) throw new Error();
    const data = JSON.parse(await file.text());
    const handle = String(data.handle || '').toLowerCase();
    if (
      data.format !== KEY_FORMAT ||
      !/^[a-z0-9_.-]{2,32}$/.test(handle) ||
      typeof data.key !== 'string' ||
      !data.key
    ) {
      throw new Error();
    }
    const held = loadKeys()[handle];
    if (held && held !== data.key && !window.confirm(`Replace the key this browser holds for ${handle}?`)) return;
    saveKey(handle, data.key);
    $('#tipster-handle').value = handle;
    renderKeys();
    toast(`Key for ${handle} restored`);
  } catch {
    toast('That file is not a posting key');
  }
}

const pct = (value) => (value === null || value === undefined ? '—' : `${value > 0 ? '+' : ''}${value}%`);

function renderList(rows) {
  const out = $('#tipster-list');
  if (!rows.length) {
    out.innerHTML =
      '<p class="empty-state">No tipsters yet. Follow a Telegram channel, add an X post, or post your own slip below.</p>';
    return;
  }
  out.innerHTML = `<div class="table-scroll"><table class="log">
    <thead><tr><th>Tipster</th><th>Source</th><th class="num">This month</th><th class="num">Win rate</th><th class="num">ROI</th><th class="num">All time</th><th class="num">All-time ROI</th><th class="num">Open</th></tr></thead>
    <tbody>${rows
      .map(
        (row) => `<tr data-tipster="${escapeHtml(row.handle)}" tabindex="0">
        <td><b>${escapeHtml(row.name)}</b></td>
        <td>${escapeHtml(SOURCE_LABEL[row.source] || row.source)}</td>
        <td class="num">${row.thisMonth.won}/${row.thisMonth.settled}</td>
        <td class="num">${row.thisMonth.winRate === null ? '—' : `${row.thisMonth.winRate}%`}</td>
        <td class="num">${pct(row.thisMonth.roi)}</td>
        <td class="num">${row.allTime.won}/${row.allTime.settled}</td>
        <td class="num">${pct(row.allTime.roi)}</td>
        <td class="num">${row.allTime.open}</td>
      </tr>`,
      )
      .join('')}</tbody></table></div>
    <p class="hint" style="margin-top:8px">Won/settled at one unit a slip. Posts deleted before we read the channel cannot be counted, so a channel is read whenever its record is opened and once a day.</p>`;
}

async function loadList() {
  try {
    const data = await api('/api/tipsters');
    renderList(data.tipsters || []);
  } catch (error) {
    $('#tipster-list').innerHTML = `<p class="empty-state">${escapeHtml(error.message)}</p>`;
  }
}

function renderDetail(record) {
  const out = $('#tipster-detail');
  out.className = 'panel';
  const stats = record.allTime;
  const month = record.thisMonth;
  const picks = record.picks || [];
  out.innerHTML = `
    <div class="report-head"><span class="tag src">${escapeHtml(record.name)}</span><span class="tag">${escapeHtml(SOURCE_LABEL[record.source] || record.source)}</span>${record.url ? `<a class="tag" href="${escapeHtml(record.url)}" target="_blank" rel="noopener noreferrer">open ↗</a>` : ''}</div>
    <div class="stat-row" style="margin-top:10px">
      <div><b>${stats.won} / ${stats.settled}</b><span>won / settled</span></div>
      <div><b>${pct(stats.roi)}</b><span>ROI at level stakes · ${stats.roiSlips} slip(s) priced before kickoff</span></div>
      <div><b>${month.won} / ${month.settled}</b><span>this month · ROI ${pct(month.roi)}</span></div>
    </div>
    ${stats.late ? `<p class="hint">${stats.late} code(s) were posted after kickoff and are not counted.</p>` : ''}
    ${
      picks.length
        ? `<div class="table-scroll"><table class="log" style="margin-top:10px">
      <thead><tr><th>Code</th><th>Posted</th><th>First kickoff</th><th class="num">Legs</th><th class="num">Odds</th><th>Result</th></tr></thead>
      <tbody>${picks
        .map(
          (pick) => `<tr>
          <td>${pick.sourceUrl ? `<a href="${escapeHtml(pick.sourceUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(pick.code)}</a>` : escapeHtml(pick.code)}</td>
          <td>${escapeHtml(when(pick.postedAt))}</td>
          <td>${escapeHtml(when(pick.firstKickoff))}</td>
          <td class="num">${pick.legs ?? '—'}</td>
          <td class="num">${price(pick.status === 'won' && pick.settledOdds ? pick.settledOdds : pick.odds)}</td>
          <td>${pick.valid ? `<span class="pill ${escapeHtml(pick.status)}">${escapeHtml(pick.status === 'manual' ? 'half' : pick.status)}</span>` : '<span class="pill late" title="Posted after kickoff">late</span>'}</td>
        </tr>`,
        )
        .join('')}</tbody></table></div>`
        : '<p class="empty-state">No SportyBet codes found yet.</p>'
    }`;
}

async function openTipster(handle) {
  const out = $('#tipster-detail');
  out.className = 'panel';
  out.innerHTML = '<div class="skeleton" style="height:140px"></div>';
  try {
    renderDetail(await api(`/api/tipsters/${encodeURIComponent(handle)}`));
    loadList();
  } catch (error) {
    out.className = 'panel empty-state';
    out.textContent = error.message;
  }
}

async function submit(form, work) {
  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = true;
  try {
    await work();
  } catch (error) {
    toast(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

function init() {
  if (!$('#tipsters')) return;
  loadList();

  $('#tipster-list').addEventListener('click', (event) => {
    const row = event.target.closest('[data-tipster]');
    if (row) openTipster(row.dataset.tipster);
  });
  $('#tipster-list').addEventListener('keydown', (event) => {
    const row = event.target.closest('[data-tipster]');
    if (row && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      openTipster(row.dataset.tipster);
    }
  });

  $('#tipster-follow').addEventListener('submit', (event) => {
    event.preventDefault();
    const channel = $('#tipster-channel').value.trim();
    if (!channel) return toast('Paste a Telegram channel');
    submit(event.target, async () => {
      const record = await post('/api/tipsters/follow', { channel });
      $('#tipster-channel').value = '';
      renderDetail(record);
      loadList();
      toast(`Following ${record.name}: ${record.picks.length} SportyBet code(s) found`);
    });
  });

  $('#tipster-x').addEventListener('submit', (event) => {
    event.preventDefault();
    const url = $('#tipster-x-url').value.trim();
    if (!url) return toast('Paste an X post link');
    submit(event.target, async () => {
      const data = await post('/api/tipsters/x', { url });
      $('#tipster-x-url').value = '';
      renderDetail(data.tipster);
      loadList();
      toast(data.added.length ? `Added ${data.added.length} code(s) to ${data.tipster.name}` : 'Already on the record');
    });
  });

  renderKeys();
  $('#tipsters').addEventListener('click', (event) => {
    const button = event.target.closest('[data-key-download]');
    if (button) downloadKey(button.dataset.keyDownload);
  });
  $('#tipster-key-restore').addEventListener('click', () => $('#tipster-key-file').click());
  $('#tipster-key-file').addEventListener('change', (event) => {
    restoreKey(event.target.files[0]);
    event.target.value = '';
  });
  $('#tipster-post').addEventListener('submit', (event) => {
    event.preventDefault();
    const handle = $('#tipster-handle').value.trim().replace(/^@/, '');
    const code = $('#tipster-code').value.trim();
    if (!handle || !code) return toast('Add your handle and a SportyBet code');
    submit(event.target, async () => {
      let key = loadKeys()[handle.toLowerCase()] || null;
      let data;
      try {
        data = await post('/api/tipsters/post', { handle, code, key });
      } catch (error) {
        // Posting from another browser: ask once for the handle's key.
        if (!/taken/i.test(error.message)) throw error;
        key = window.prompt(`${handle} is taken. Paste its posting key to post as ${handle}:`) || '';
        if (!key.trim()) throw error;
        data = await post('/api/tipsters/post', { handle, code, key: key.trim() });
        saveKey(handle.toLowerCase(), key.trim());
      }
      if (data.key) saveKey(handle.toLowerCase(), data.key);
      $('#tipster-code').value = '';
      renderDetail(data.tipster);
      if (data.key) {
        $('#tipster-detail').insertAdjacentHTML(
          'afterbegin',
          `<p class="warn-line"><b>Your posting key</b><span class="tipster-key">${escapeHtml(data.key)}</span><span>Saved in this browser only. Download it now: without it, nobody can post as ${escapeHtml(handle)} again.</span><button class="btn btn-red btn-sm" type="button" data-key-download="${escapeHtml(handle.toLowerCase())}">Download key</button></p>`,
        );
      }
      renderKeys();
      loadList();
      toast(data.pick.valid ? 'Posted. It counts once it settles.' : data.pick.reason);
    });
  });
}

init();
