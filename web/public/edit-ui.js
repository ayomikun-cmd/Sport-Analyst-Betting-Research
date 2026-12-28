/* Sport Analyst — Edit my code and its scorecard (client) */

const HISTORY_KEY = 'sa.edits';
const HISTORY_LIMIT = 20;
const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
const odds = (value) =>
  Number(value).toLocaleString(
    'en',
    value >= 1000 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 },
  );
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const percent = (share) => (share === null || share === undefined ? '—' : `${Math.round(share * 100)}%`);
const when = (iso) =>
  iso
    ? new Date(iso).toLocaleString([], {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '';

let toastTimer;
function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function editIds() {
  try {
    const ids = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    return Array.isArray(ids) ? ids.filter((id) => /^[a-f0-9]{16}$/.test(id)).slice(0, HISTORY_LIMIT) : [];
  } catch {
    return [];
  }
}
function rememberEdit(id) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify([id, ...editIds()].slice(0, HISTORY_LIMIT)));
  } catch {
    /* storage off: the edit still counts on the scorecard, it is just not listed here */
  }
}

/** "about 1 in 1,300": easier to picture than 0.077%. */
function oneIn(chancePercent) {
  if (!(chancePercent > 0)) return 'too small to show';
  const n = 100 / chancePercent;
  if (n < 2) return `about ${Math.round(chancePercent)}%`;
  const step = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1);
  return `about 1 in ${(Math.round(n / step) * step).toLocaleString('en')}`;
}

function codeHtml({ code, url }) {
  return `<div class="booking-result">
    <div><span class="booking-label">New SportyBet code</span><strong class="booking-code">${escapeHtml(code)}</strong></div>
    <div class="row">
      <button class="btn btn-ghost btn-sm" type="button" data-copy-code="${escapeHtml(code)}">Copy code</button>
      <a class="btn btn-red btn-sm" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open SportyBet ↗</a>
      <a class="btn btn-ghost btn-sm" href="#live" data-live-code="${escapeHtml(code)}">Track live</a>
    </div>
  </div>`;
}

function legHtml(leg) {
  return `<li class="edit-leg${leg.from ? ' swapped' : ''}">
    <div class="edit-match"><b>${escapeHtml(leg.event)}</b><span>${escapeHtml(when(leg.kickoff))}</span></div>
    ${leg.from ? `<div class="edit-pick old"><span><span class="sr-only">Was </span>${escapeHtml(leg.from.pick)}<small>${escapeHtml(leg.from.market)}</small></span><span class="edit-price">${odds(leg.from.price)}</span></div>` : ''}
    <div class="edit-pick"><span>${escapeHtml(leg.pick)}<small>${escapeHtml(leg.market)}</small></span><span class="edit-price">${odds(leg.price)}</span></div>
    ${leg.why ? `<p class="edit-why">${escapeHtml(leg.why)}</p>` : ''}
  </li>`;
}

function resultHtml(data) {
  const headline = data.target
    ? data.reached
      ? `${plural(data.legs.length, 'match', 'matches')}, ${plural(data.swaps, 'pick')} swapped.`
      : `These matches only reach ${odds(data.combined)}, so your target of ${odds(data.target)} is out of range. Every match left is on this code.${data.likely ? ' Likely picks pay less, so untick "Likely picks only" to get closer.' : ''}`
    : `${plural(data.legs.length, 'match', 'matches')}, ${plural(data.swaps, 'pick')} swapped.`;
  const guessed = data.estimated
    ? ` ${plural(data.estimated, 'pick')} had no clear chance in the prices, so ${data.estimated === 1 ? 'it was' : 'they were'} estimated.`
    : '';
  const compare = data.swaps
    ? ` Your old picks on the same matches paid ${odds(data.sameMatches.combined)}, at ${oneIn(data.sameMatches.chance)}.`
    : ' None of your picks had a clearly better-value alternative at similar odds.';
  return `${codeHtml(data.bookingCode)}
    <div class="verdict"><b>${odds(data.combined)}</b><span>total odds · ₦100 pays ₦${Math.round(data.combined * 100).toLocaleString('en')} before any bonus or payout limit</span></div>
    <p class="edit-summary">${escapeHtml(headline)}</p>
    <p class="hint">Chance of every pick landing, going by SportyBet's own prices: ${escapeHtml(oneIn(data.chance))}.${escapeHtml(compare)}${escapeHtml(guessed)}</p>
    <ul class="edit-legs">${data.legs.map(legHtml).join('')}</ul>
    ${
      data.left.length
        ? `<details class="edit-left"><summary>${plural(data.left.length, 'match', 'matches')} left out</summary><ul>${data.left
            .map((row) => `<li><b>${escapeHtml(row.event || row.pick)}</b><span>${escapeHtml(row.reason)}</span></li>`)
            .join('')}</ul></details>`
        : ''
    }`;
}

const STATUS = { won: ['Won', 'good'], lost: ['Lost', 'warn'], open: ['Open', ''], unknown: ['No result', ''] };

function slipCell(slip) {
  const [label, tone] = STATUS[slip.status] || STATUS.unknown;
  return `<span class="tag ${tone}">${label}</span> <span class="edit-tally">${slip.won}/${slip.legs}${slip.noResult ? `, ${slip.noResult} no result` : ''}</span>`;
}

function mineHtml(rows) {
  if (!rows.length) return '';
  return `<h4>Your edits</h4>
    <div class="table-scroll"><table class="log edit-table">
      <thead><tr><th>Date</th><th>Your code</th><th>Edited code</th></tr></thead>
      <tbody>${rows
        .map(
          (row) => `<tr>
            <td>${escapeHtml(new Date(row.createdAt).toLocaleDateString([], { day: 'numeric', month: 'short' }))}</td>
            <td><b>${escapeHtml(row.code)}</b><br />${slipCell(row.original)}</td>
            <td><b>${escapeHtml(row.editedCode)}</b><br />${slipCell(row.edit)}</td>
          </tr>`,
        )
        .join('')}</tbody>
    </table></div>
    <p class="hint">The fraction is picks won out of picks on the code.</p>`;
}

function verdictText({ swaps, enoughData, needed }) {
  if (!swaps.count) return 'No swapped pick has finished yet. Results are read after full time.';
  if (!enoughData) {
    return `${plural(swaps.count, 'swap')} settled so far. Below about ${needed}, luck can explain any gap between old and new.`;
  }
  const gap = swaps.after.per100 - swaps.before.per100;
  if (Math.abs(gap) < 2) return `Over ${swaps.count} settled swaps, swapping has made almost no difference.`;
  return `Over ${swaps.count} settled swaps, the new picks returned ₦${Math.abs(gap).toFixed(0)} ${gap > 0 ? 'more' : 'less'} per ₦100 staked than the old ones.`;
}

function scoreHtml(data) {
  const { swaps, kinds } = data;
  const row = (label, count, before, after) => `<tr>
    <td>${escapeHtml(label)}</td><td class="num">${count}</td>
    <td class="num">${percent(before.hitRate)}</td><td class="num">${percent(after.hitRate)}</td>
    <td class="num">₦${before.per100.toFixed(0)}</td><td class="num">₦${after.per100.toFixed(0)}</td>
  </tr>`;
  const table = swaps.count
    ? `<div class="table-scroll"><table class="log">
        <thead><tr><th>Old pick was</th><th class="num">Swaps</th><th class="num">Old won</th><th class="num">New won</th><th class="num">Old: ₦100 back</th><th class="num">New: ₦100 back</th></tr></thead>
        <tbody>${row('All swaps', swaps.count, swaps.before, swaps.after)}${kinds.map((kind) => row(kind.label, kind.swaps, kind.before, kind.after)).join('')}</tbody>
      </table></div>
      <p class="hint">"₦100 back" is what you would have on average from staking ₦100 on each pick by itself.</p>`
    : '';
  const slips = (record) => `${record.won} of ${record.won + record.lost}`;
  const finished = data.originals.won + data.originals.lost + data.edited.won + data.edited.lost;
  return `<p class="edit-summary">${escapeHtml(verdictText(data))}</p>
    ${table}
    ${data.unscored ? `<p class="hint">${plural(data.unscored, 'more swap')} not counted, because SportyBet gives no result for the pick.</p>` : ''}
    ${finished ? `<p class="hint">Full codes that won: ${slips(data.originals)} originals, ${slips(data.edited)} edits.</p>` : ''}
    ${mineHtml(data.mine)}`;
}

async function loadScore() {
  const body = $('#edit-score-body');
  try {
    body.innerHTML = scoreHtml(await api(`/api/edit/score?ids=${editIds().join(',')}`));
  } catch (error) {
    body.innerHTML = `<p class="hint">${escapeHtml(error.message)}</p>`;
  }
}

function chosenTarget() {
  const choice = $('#edit-form').elements['edit-target'].value;
  if (choice === 'keep') return null;
  return Number(choice === 'custom' ? $('#edit-custom').value : choice);
}

async function runEdit(event) {
  event.preventDefault();
  const code = $('#edit-code').value.trim();
  if (!code) {
    $('#edit-code').focus();
    return toast('Paste a SportyBet code first');
  }
  const target = chosenTarget();
  if (target !== null && !(target >= 2)) {
    $('#edit-custom').focus();
    return toast('Type the total odds you want');
  }
  const out = $('#edit-out');
  const button = $('#edit-run');
  button.disabled = true;
  button.textContent = 'Checking every match…';
  out.hidden = false;
  out.className = 'panel';
  out.innerHTML = '<div class="skeleton" style="height:140px"></div>';
  try {
    const data = await api('/api/edit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, target, sameKind: $('#edit-same-kind').checked, likely: $('#edit-likely').checked }),
    });
    out.innerHTML = resultHtml(data);
    if (data.id) {
      rememberEdit(data.id);
      document.dispatchEvent(new CustomEvent('sa:code', { detail: { code: data.bookingCode?.code } }));
      loadScore();
    }
  } catch (error) {
    out.className = 'panel empty-state';
    out.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = 'Edit my code';
  }
}

function init() {
  const form = $('#edit-form');
  if (!form) return;
  form.addEventListener('submit', runEdit);
  form.addEventListener('change', (event) => {
    if (event.target.name !== 'edit-target') return;
    const custom = event.target.value === 'custom';
    $('#edit-custom-field').hidden = !custom;
    if (custom) $('#edit-custom').focus();
  });
  $('#edit-out').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy-code]');
    if (!button) return;
    try {
      await navigator.clipboard.writeText(button.dataset.copyCode);
      toast('Booking code copied');
    } catch {
      toast('Copy unavailable. Select the code and copy it by hand');
    }
  });
  if (!('IntersectionObserver' in window)) return loadScore();
  const observer = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    observer.disconnect();
    loadScore();
  });
  observer.observe($('#edit-score'));
}

init();
