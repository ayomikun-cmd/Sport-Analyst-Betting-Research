/* Sport Analyst — track record page (client).
 * Reads GET /api/ledger and shows the settled record: slip win rate and ROI,
 * what was learned from lost picks, leg Brier score, calibration, streak slips, rule checks, stuck streak legs,
 * closing prices and recent settled legs. No numbers are made up here. */

const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
const pct = (value, places = 1) =>
  value === null || value === undefined || !Number.isFinite(Number(value))
    ? '—'
    : `${(Number(value) * 100).toFixed(places)}%`;
const num = (value, places = 2) =>
  value === null || value === undefined || !Number.isFinite(Number(value)) ? '—' : Number(value).toFixed(places);
const signed = (value) => (value === null || value === undefined ? '—' : `${value > 0 ? '+' : ''}${num(value)}`);
const when = (iso) => {
  if (!iso) return '—';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '—';
  return new Date(at).toLocaleString('en-NG', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Lagos',
  });
};

const table = (head, rows) =>
  `<div style="overflow-x:auto"><table class="log"><thead><tr>${head.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;

const cell = (value) => `<td>${escapeHtml(value)}</td>`;

function summaryHtml(report) {
  const slips = report.slips || {};
  const legs = report.legs || {};
  const picked = report.picked || {};
  const winRate = slips.settled ? slips.won / slips.settled : null;
  const card = (label, value, note = '') =>
    `<div class="panel"><span class="hint">${escapeHtml(label)}</span><br><strong>${escapeHtml(value)}</strong>${note ? `<br><span class="hint">${escapeHtml(note)}</span>` : ''}</div>`;
  return `<div class="stat-row" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px">
    ${card('Slip win rate', pct(winRate), `${slips.won || 0} won of ${slips.settled || 0} settled`)}
    ${card('Slip ROI', signed(slips.roi), `${slips.logged || 0} slips logged`)}
    ${card('Leg hit rate', pct(legs.hitRate), `${legs.won || 0} of ${legs.legs || 0} settled`)}
    ${card('Leg Brier', num(legs.brier, 4), `Implied price ${num(legs.brierImplied, 4)}`)}
    ${card('Picked Brier', num(picked.brier, 4), `${picked.legs || 0} picked settled`)}
    ${card('Leg ROI', signed(legs.roiPerLeg), `${legs.logged || 0} options logged`)}
  </div>
  <p class="hint">${escapeHtml(report.note || '')}</p>`;
}

const STATES = {
  learned: ['Learned', 'good'],
  watching: ['Watching', 'warn'],
  cleared: ['Not a problem', ''],
};

function signHtml(sign) {
  const [label, tone] = STATES[sign.state] || STATES.watching;
  const points = (gap) =>
    `${Math.abs(gap * 100).toFixed(1)} points ${gap < 0 ? 'less' : 'more'} often than the odds said`;
  const research = sign.research
    ? `In ${sign.research.matches.toLocaleString('en')} bets over five seasons, picks like this landed ${points(sign.research.gap)}.`
    : 'Old results cannot test this one, so it depends on our own picks.';
  const own = sign.picks
    ? `Ours: ${sign.won} of ${sign.picks} won, ${pct(sign.expected, 0)} expected.`
    : 'None of our settled picks had it yet.';
  const next =
    sign.state === 'learned'
      ? sign.action
      : sign.state === 'cleared'
        ? 'Nothing changes because of it.'
        : `Nothing changes yet: ${Math.min(sign.matches, sign.needed)} of ${sign.needed} matches needed to be sure.`;
  return `<li class="lesson"><strong>${escapeHtml(sign.label)}</strong> <span class="tag ${tone}">${label}</span>
    <p class="hint">${escapeHtml(`${research} ${own} ${next}`)}</p></li>`;
}

const VERDICTS = {
  avoidable: ['We could have known', 'bad'],
  watching: ['Maybe', 'warn'],
  luck: ['Bad luck', ''],
  unknown: ['Cannot say', ''],
};

function lostHtml(row) {
  const [label, tone] = VERDICTS[row.verdict] || VERDICTS.unknown;
  const pick = [row.market, row.pick].filter(Boolean).join(': ');
  const score = row.score ? ` · ended ${row.score.home}–${row.score.away}` : '';
  return `<li class="lesson"><strong>${escapeHtml(row.event || 'Game')}</strong> <span class="tag ${tone}">${label}</span>
    <p class="hint">${escapeHtml(`${when(row.kickoff)} · ${pick} @ ${num(row.price)}${score}`)}<br />${escapeHtml(row.why)}</p></li>`;
}

function lessonsHtml(report) {
  const lessons = report.lessons;
  if (!lessons) return '<p class="hint">Nothing to learn from yet.</p>';
  const { lost } = lessons;
  const summary = lost.total
    ? `Of ${lost.total} lost picks: ${lost.avoidable} we could have known, ${lost.luck} were bad luck, ${lost.watching} had a sign we are still watching, and ${lost.unknown} cannot be judged because their late odds were not saved.`
    : 'No lost picks yet.';
  const shared = (lessons.shared || []).slice(0, 5);
  return `<p>${summary}</p>
    <p class="hint">A likely pick still loses sometimes, so a loss alone teaches nothing. A warning sign only counts once picks with it land clearly less often than their odds said.</p>
    <ul class="lessons">${lessons.signs.map(signHtml).join('')}</ul>
    ${
      shared.length
        ? `<h4>Games that broke more than one slip</h4><ul class="lessons">${shared
            .map(
              (game) =>
                `<li class="lesson"><strong>${escapeHtml(game.event || 'Game')}</strong><p class="hint">${escapeHtml(`${when(game.kickoff)} · ${game.codes.length} slips: ${game.codes.join(', ')}`)}</p></li>`,
            )
            .join('')}</ul>`
        : ''
    }
    ${lessons.recent?.length ? `<details><summary>Lost picks, one by one</summary><ul class="lessons">${lessons.recent.map(lostHtml).join('')}</ul></details>` : ''}`;
}

function calibrationHtml(report) {
  const rows = (report.legs?.calibration || []).map(
    (row) =>
      `<tr>${cell(row.range)}${cell(row.legs)}${cell(pct(row.expected))}${cell(pct(row.actual))}${cell(
        row.actual - row.expected > 0
          ? `+${Math.round((row.actual - row.expected) * 100)} pts`
          : `${Math.round((row.actual - row.expected) * 100)} pts`,
      )}</tr>`,
  );
  if (!rows.length) return '<p class="hint">No settled legs yet, so there is no calibration table.</p>';
  return table(['Expected range', 'Legs', 'Expected rate', 'Actual rate', 'Gap'], rows);
}

function streakSlipsHtml(report) {
  const s = report.streakSlips || {};
  if (!s.logged) return '<p class="hint">No streak slips in the record yet.</p>';
  return `<div class="stat-row" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px">
    <div class="panel"><span class="hint">Streak slips</span><br><strong>${s.logged}</strong></div>
    <div class="panel"><span class="hint">Won / lost</span><br><strong>${s.won || 0} / ${s.lost || 0}</strong></div>
    <div class="panel"><span class="hint">ROI</span><br><strong>${signed(s.roi)}</strong></div>
    <div class="panel"><span class="hint">Odds range</span><br><strong>${num(s.minOdds)} – ${num(s.maxOdds)}</strong></div>
    <div class="panel"><span class="hint">Average legs</span><br><strong>${num(s.averageLegs)}</strong></div>
  </div>`;
}

function rulesHtml(report) {
  const row = (r) =>
    `<tr>${cell(r.rule)}${cell(r.with?.legs ?? 0)}${cell(pct(r.with?.hitRate))}${cell(signed(r.with?.roiPerLeg))}${cell(num(r.with?.brier, 4))}${cell(
      r.without?.legs ?? 0,
    )}${cell(pct(r.without?.hitRate))}${cell(signed(r.without?.roiPerLeg))}${cell(num(r.without?.brier, 4))}${cell(
      r.helps === null ? 'Not enough rows' : r.helps ? 'Helps' : 'Does not help',
    )}</tr>`;
  const rows = (report.streakRules || []).map(row);
  return rows.length
    ? table(['Rule', 'With · legs', 'Hit', 'ROI', 'Brier', 'Without · legs', 'Hit', 'ROI', 'Brier', 'Verdict'], rows) +
        '<p class="hint">A rule with at least 30 settled rows on each side that does worse on hit rate, ROI and Brier is switched off in the builder.</p>'
    : '<p class="hint">No streak rules in the record yet.</p>';
}

function modelHtml(report) {
  const m = report.streakModel || {};
  if (!m.fitted) return `<p class="hint">${escapeHtml(m.note || 'The streak model is not fitted yet.')}</p>`;
  const rows = (m.value || []).map(
    (row) =>
      `<tr>${cell(row.event || `${row.home || ''} v ${row.away || ''}`)}${cell(when(row.kickoff))}${cell(pct(row.book))}${cell(pct(row.model))}${cell(
        `${row.edge > 0 ? '+' : ''}${Math.round(row.edge * 100)} pts`,
      )}${cell(row.result || 'pending')}</tr>`,
  );
  return `<p class="hint">${escapeHtml(m.note || '')} Model Brier ${num(m.brierModel, 4)} · book Brier ${num(m.brierBook, 4)} · ${m.samples} settled legs.</p>${
    rows.length
      ? table(['Game', 'Kickoff', 'Book No', 'Model No', 'Edge', 'Result'], rows)
      : '<p class="hint">The model does not flag any settled leg as value (model chance at least 5 points above the book).</p>'
  }`;
}

function closingHtml(report) {
  const c = report.closing || {};
  if (!c.legs) return '<p class="hint">No closing prices saved yet. They are read shortly before kickoff.</p>';
  return `<div class="stat-row" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px">
    <div class="panel"><span class="hint">Legs priced twice</span><br><strong>${c.legs}</strong></div>
    <div class="panel"><span class="hint">Beat closing price</span><br><strong>${pct(c.betterShare)}</strong></div>
    <div class="panel"><span class="hint">Average edge</span><br><strong>${signed(c.averageEdge)}</strong></div>
    <div class="panel"><span class="hint">Build / closing</span><br><strong>${num(c.averageBuild)} / ${num(c.averageClosing)}</strong></div>
  </div>`;
}

function stuckHtml(report) {
  const stuck = report.stuck || { count: 0, legs: [] };
  if (!stuck.count)
    return '<p class="hint">No stuck streak legs. Every settled match with a streak pick has a result.</p>';
  const rows = stuck.legs.map((row) => {
    const score = row.score ? `${row.score.home}-${row.score.away}` : '—';
    return `<tr>${cell(row.event || row.eventId)}${cell(row.pick || row.market || '')}${cell(score)}${cell(row.reason || '')}<td>
      <input class="input" data-stuck-input="${escapeHtml(row.eventId)}" placeholder="HHAH" maxlength="40" aria-label="Goal order for ${escapeHtml(row.event || row.eventId)}" style="width:90px" />
      <button class="btn btn-ghost btn-sm" type="button" data-stuck-save="${escapeHtml(row.eventId)}">Save order</button>
      <span class="hint" data-stuck-note="${escapeHtml(row.eventId)}"></span></td></tr>`;
  });
  return `<p class="hint">${stuck.count} streak leg(s) stuck. Enter the goal order as H (home) and A (away) in the order the goals went in.</p>${table(
    ['Game', 'Pick', 'Score', 'Why', 'Goal order'],
    rows,
  )}`;
}

function recentHtml(report) {
  const rows = (report.recentLegs || []).map(
    (row) =>
      `<tr>${cell(when(row.kickoff))}${cell(row.event || '')}${cell([row.market, row.pick].filter(Boolean).join(': '))}${cell(num(row.price))}${cell(
        pct(row.fair),
      )}${cell(row.picked ? 'Picked' : 'Option')}${cell(row.result)}${cell(row.score ? `${row.score.home}-${row.score.away}` : '')}</tr>`,
  );
  if (!rows.length) return '<p class="hint">No settled legs yet.</p>';
  return table(['Kickoff', 'Game', 'Pick', 'Price', 'Fair', 'Role', 'Result', 'Score'], rows);
}

function render(report) {
  const out = $('#track-record-out');
  if (!out) return;
  out.className = '';
  out.innerHTML = `
    <section class="panel" style="margin-bottom:12px"><h3>What it learned from lost picks</h3>${lessonsHtml(report)}</section>
    <section class="panel" style="margin-bottom:12px"><h3>Slips and legs</h3>${summaryHtml(report)}</section>
    <section class="panel" style="margin-bottom:12px"><h3>Calibration</h3>${calibrationHtml(report)}</section>
    <section class="panel" style="margin-bottom:12px"><h3>Streak slips</h3>${streakSlipsHtml(report)}</section>
    <section class="panel" style="margin-bottom:12px"><h3>Streak rules</h3>${rulesHtml(report)}</section>
    <section class="panel" style="margin-bottom:12px"><h3>Streak chance model</h3>${modelHtml(report)}</section>
    <section class="panel" style="margin-bottom:12px"><h3>Closing prices</h3>${closingHtml(report)}</section>
    <section class="panel" style="margin-bottom:12px"><h3>Stuck streak settlements</h3>${stuckHtml(report)}</section>
    <section class="panel"><h3>Recent settled legs</h3>${recentHtml(report)}</section>`;
}

let loaded = false;

async function load() {
  const out = $('#track-record-out');
  if (!out || out.dataset.loading === '1') return;
  out.dataset.loading = '1';
  if (!loaded) out.innerHTML = '<p class="hint">Loading the record…</p>';
  try {
    const res = await fetch('/api/ledger');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    loaded = true;
    render(data);
  } catch (error) {
    out.className = 'panel empty-state';
    out.textContent = error.message || 'The record could not be loaded.';
  } finally {
    delete out.dataset.loading;
  }
}

document.addEventListener('sa:view', (event) => {
  if (event.detail?.id === 'track-record') load();
});

document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-stuck-save]');
  if (!button) return;
  const eventId = button.dataset.stuckSave;
  const input = document.querySelector(`[data-stuck-input="${CSS.escape(eventId)}"]`);
  const note = document.querySelector(`[data-stuck-note="${CSS.escape(eventId)}"]`);
  const goals = String(input?.value || '')
    .toUpperCase()
    .replace(/[^HA]/g, '');
  if (!goals) {
    if (note) note.textContent = 'Type the order first, like HHAH.';
    return;
  }
  button.disabled = true;
  try {
    const res = await fetch('/api/ledger/stuck', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ eventId, goals }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    loaded = false;
    await load();
  } catch (error) {
    if (note) note.textContent = error.message || 'That order was not saved.';
    button.disabled = false;
  }
});

if (location.hash === '#track-record') load();
