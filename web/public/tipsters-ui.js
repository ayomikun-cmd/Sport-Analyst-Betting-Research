/* Sport Analyst — Discover: punters, their records and who is followed (client) */

import { avatar, followButton, followersText, follows, getPunters, punterByHandle, punterById } from './punters.js';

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

// Fewer settled slips than this say more about luck than about the punter.
const ENOUGH = 5;
let records = [];
let sort = 'winRate';

/** Everyone with a record or a place in the feed, as one list. */
function everyone() {
  const rows = records.map((row) => ({ ...row, stats: row.allTime, punter: punterByHandle(row.handle) }));
  const listed = new Set(rows.map((row) => row.handle));
  for (const punter of getPunters()) {
    if (!listed.has(punter.handle)) {
      rows.push({ handle: punter.handle, name: punter.name, source: 'telegram', stats: punter.stats, punter });
    }
  }
  return rows;
}

const settledOf = (row) => row.stats?.settled || 0;

function sorted(rows) {
  const value = {
    winRate: (row) => row.stats?.winRate ?? -1,
    roi: (row) => row.stats?.roi ?? -1000,
    followers: (row) => row.punter?.followers || 0,
  }[sort];
  return rows.sort((a, b) => {
    // A record of one lucky slip does not lead the table.
    const enough = sort === 'followers' ? 0 : (settledOf(b) >= ENOUGH) - (settledOf(a) >= ENOUGH);
    return enough || value(b) - value(a) || settledOf(b) - settledOf(a);
  });
}

function punterRow(row, place) {
  const about = [
    followersText(row.punter?.followers) || SOURCE_LABEL[row.source] || '',
    settledOf(row) ? `${row.stats.won} of ${settledOf(row)} won` : 'no results yet',
    row.stats?.roi === null || row.stats?.roi === undefined ? '' : `returns ${pct(row.stats.roi)}`,
  ].filter(Boolean);
  const enough = settledOf(row) >= ENOUGH;
  return `<li class="punter">
    ${place ? `<span class="place">${enough || sort === 'followers' ? place : '–'}</span>` : ''}
    <button class="punter-open" type="button" data-tipster="${escapeHtml(row.handle)}">${avatar(row.name)}<span><b>${escapeHtml(row.name)}</b><small>${escapeHtml(about.join(' · '))}</small></span></button>
    ${enough ? `<span class="punter-rate"><b>${row.stats.winRate ?? 0}%</b><small>won</small></span>` : ''}
    ${row.punter ? followButton(row.punter.id) : '<span class="tag">Record only</span>'}
  </li>`;
}

function renderList() {
  const rows = sorted(everyone());
  $('#tipster-list').innerHTML = rows.length
    ? `<ol class="punters">${rows.map((row, index) => punterRow(row, index + 1)).join('')}</ol>
      <p class="hint">Places and win rates need ${ENOUGH} settled slips. A slip counts only if it was posted before its first game, and only SportyBet codes can be checked. "Returns" is profit from the same stake on every slip.</p>`
    : '<p class="empty-state">No punters yet.</p>';
  renderFollowing();
}

function renderFollowing() {
  const rows = follows()
    .map(punterById)
    .filter(Boolean)
    .map((punter) => everyone().find((row) => row.handle === punter.handle));
  $('#following-list').innerHTML = rows.length
    ? `<ul class="punters">${rows.map((row) => punterRow(row)).join('')}</ul>`
    : '<p class="empty-state">You do not follow anyone yet. Find punters in <a href="#tipsters">Discover</a>.</p>';
}

const share = (rate) => (rate === null || rate === undefined ? '—' : `${Math.round(rate * 100)}%`);
const back = (per100) => (per100 === null || per100 === undefined ? '—' : `₦${Math.round(per100)}`);
// Below this many picks the two sides can swap places by luck alone.
const ENOUGH_PICKS = 200;

/** Every pick punters posted against every pick on our edits of them. */
function renderScore({ picks }) {
  const out = $('#picks-score');
  const rows = [
    ['Their picks', picks?.before],
    ['Our edits', picks?.after],
    ['Games we left out', picks?.cut],
  ].filter(([, row]) => row && row.won + row.lost);
  out.hidden = !(picks?.before.won + picks?.before.lost > 0 && picks?.after.won + picks?.after.lost > 0);
  if (out.hidden) return;
  const count = Math.min(...[picks.before, picks.after].map((row) => row.won + row.lost));
  const gap = picks.after.per100 - picks.before.per100;
  const verdict =
    count < ENOUGH_PICKS
      ? `Too early to say who is better: ${count} picks settled on the smaller side, and it takes about ${ENOUGH_PICKS} before luck stops deciding it.`
      : Math.abs(gap) < 2
        ? 'So far our edits and the slips they came from do about equally well.'
        : `So far ${gap > 0 ? 'our edits give back more' : 'the original slips give back more'}: ₦${Math.abs(gap).toFixed(0)} on every ₦100.`;
  out.innerHTML = `<h3>Our edits against the original slips</h3>
    <p class="edit-summary">${escapeHtml(verdict)}</p>
    <div class="table-scroll"><table class="log">
      <thead><tr><th></th><th class="num">Picks</th><th class="num">Won</th><th class="num">Expected</th><th class="num">₦100 back</th></tr></thead>
      <tbody>${rows
        .map(
          ([label, row]) =>
            `<tr><td>${escapeHtml(label)}</td><td class="num">${row.won + row.lost}</td><td class="num">${share(row.hitRate)}</td><td class="num">${share(row.expectedRate)}</td><td class="num">${back(row.per100)}</td></tr>`,
        )
        .join('')}</tbody></table></div>
    <p class="hint">Whole slips win too rarely to compare, so this counts pick by pick, each pick once. "Expected" is how many should win going by SportyBet's prices. "₦100 back" is what ₦100 on every pick by itself returned.</p>`;
}

/** Which kinds of bet lose the most money across all punters. */
function renderKinds({ kinds = [], finished = 0, lostByOne = 0 }) {
  const out = $('#bet-kinds');
  out.hidden = !kinds.length;
  if (out.hidden) return;
  out.innerHTML = `<h3>Which bets lose the slips</h3>
    ${finished ? `<p class="edit-summary">${lostByOne} of ${finished} finished slips lost by a single game.</p>` : ''}
    ${kinds.some((row) => row.enough) ? '' : '<p class="hint">Early numbers: no kind of bet has enough picks yet to trust the order.</p>'}
    <div class="table-scroll"><table class="log">
      <thead><tr><th>Kind of bet</th><th class="num">Picks</th><th class="num">Won</th><th class="num">₦100 back</th></tr></thead>
      <tbody>${kinds
        .map(
          (row) =>
            `<tr><td>${escapeHtml(row.label)}</td><td class="num">${row.picks}</td><td class="num">${Math.round(row.hitRate)}%</td><td class="num">${back(row.per100)}</td></tr>`,
        )
        .join('')}</tbody></table></div>
    <p class="hint">Every pick the punters posted, counted once. Once a kind has 300 priced picks, our edits lean a little away from the ones that give back the least.</p>`;
}

async function loadList() {
  try {
    const found = await api('/api/tipsters');
    records = found.tipsters || [];
    renderKinds(found);
    renderList();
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
    if (location.hash !== '#tipsters') location.hash = 'tipsters';
    out.scrollIntoView({ behavior: 'smooth', block: 'center' });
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
  api('/api/edit/score')
    .then(renderScore)
    .catch(() => null);

  for (const list of ['#tipster-list', '#following-list']) {
    $(list).addEventListener('click', (event) => {
      const row = event.target.closest('[data-tipster]');
      if (row) openTipster(row.dataset.tipster);
    });
  }
  $('#tipster-sort').addEventListener('change', (event) => {
    sort = event.target.value;
    renderList();
  });
  document.addEventListener('sa:punters', renderList);
  document.addEventListener('sa:follows', renderList);

  $('#tipster-follow').addEventListener('submit', (event) => {
    event.preventDefault();
    const channel = $('#tipster-channel').value.trim();
    if (!channel) return toast('Paste a Telegram channel');
    submit(event.target, async () => {
      const record = await post('/api/tipsters/follow', { channel });
      $('#tipster-channel').value = '';
      renderDetail(record);
      loadList();
      toast(`${record.name} is on the record: ${record.picks.length} SportyBet code(s) found`);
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
