/* Sport Analyst — client */

import {
  exportRecordPayload,
  mergeRecords,
  normalizeRecords,
  parseRecordExport,
  recordMetrics,
} from './record-store.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  sport: 'all',
  league: 'all',
  day: null,
  football: [],
  other: [],
  events: [],
  updated: null,
  askEvent: null,
  askMessages: [],
  combinePreviewCodes: null,
};

const FAV_KEY = 'sport-analyst.favourites.v1';

function loadFavourites() {
  try {
    const rows = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function toggleFavourite(key) {
  const rows = loadFavourites();
  const next = rows.includes(key) ? rows.filter((row) => row !== key) : [...rows, key];
  localStorage.setItem(FAV_KEY, JSON.stringify(next));
  renderChips();
}

function dateKey(date) {
  const value = date || new Date();
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
}

function eventDay(event) {
  const at = new Date(event.start);
  return Number.isNaN(at.getTime()) ? null : dateKey(at);
}

const RECORD_KEY = 'sport-analyst.record.v1';
let recordLoadIssue = '';
let recordIssueNotified = false;
const STOP = new Set(['to', 'win', 'wins', 'the', 'fc', 'vs', 'v', 'at', 'and', 'or', 'over', 'under', 'match', 'bet', 'both', 'teams', 'score', 'goals', 'draw', 'home', 'away']);

/* ------------------------------------------------------------- formatting */

const money = (n) => `₦${Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`;
const pct = (n) => `${(Number(n) * 100).toFixed(1)}%`;
const price = (n) => (Number.isFinite(Number(n)) ? Number(n).toFixed(2) : '—');
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function initials(name) {
  const words = String(name || '').replace(/[^A-Za-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 3).toUpperCase();
  return words.slice(0, 3).map((w) => w[0]).join('').toUpperCase();
}

function kickoff(iso) {
  if (!iso) return 'TBD';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'TBD';
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === now.toDateString()) return `Today ${time}`;
  const tomorrow = new Date(now.getTime() + 86400000);
  if (date.toDateString() === tomorrow.toDateString()) return `Tmrw ${time}`;
  return `${date.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
}

function isSoon(iso) {
  if (!iso) return false;
  const diff = new Date(iso).getTime() - Date.now();
  return diff > 0 && diff < 3 * 3600 * 1000;
}

function tokens(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOP.has(t));
}

let toastTimer;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.detail || `HTTP ${res.status}`);
  return data;
}

const busyCounts = new WeakMap();
function setBusy(button, busy, busyText = 'Working…') {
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

function setActiveNav(hash) {
  for (const link of [...$$('#nav a'), ...$$('#mobile-nav a')]) {
    const active = link.getAttribute('href') === hash;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}

/* ----------------------------------------------------------------- boot */

async function boot() {
  try {
    const health = await api('/api/health');
    state.football = health.football || [];
    state.other = health.other || [];
    setStatus('live', health.ai ? `AI · ${health.model}` : 'AI off');
    renderChips();
  } catch {
    setStatus('down', 'offline');
  }
  loadFeed(state.sport);
  renderRecord();
  bind();
  loadAskThread();
  observeReveals();
}

function setStatus(kind, text) {
  const el = $('#status');
  if (!el) return;
  el.className = `status ${kind}`;
  $('#status-text').textContent = text;
}

function renderChips() {
  const favourites = loadFavourites();
  // Hide a league chip until the feed has a priced fixture for it, so choosing
  // it can never land on an empty board.
  const active = state.events && state.events.length
    ? new Set(state.events.map((event) => event.league))
    : null;
  const leagues = [...state.football]
    .filter((league) => !active || active.has(league.key) || state.league === league.key)
    .sort((a, b) => {
    const favA = favourites.includes(a.key) ? 1 : 0;
    const favB = favourites.includes(b.key) ? 1 : 0;
    return favB - favA;
  });
  const all = `<button class="chip${state.league === 'all' ? ' active' : ''}" data-league="all">All leagues</button>`;
  const chips = leagues.map((league) => {
    const starred = favourites.includes(league.key);
    return `<span class="chip-wrap"><button class="chip${state.league === league.key ? ' active' : ''}${starred ? ' star' : ''}" data-league="${league.key}">${escapeHtml(league.label)}</button><button class="chip-star${starred ? ' on' : ''}" data-fav="${league.key}" aria-label="Favourite ${escapeHtml(league.label)}">★</button></span>`;
  });
  $('#league-chips').innerHTML = [all, ...chips].join('');
}

/* -------------------------------------------------------- scroll effects */

let revealObserver = null;
function observeReveals() {
  const targets = $$('.reveal, [data-reveal]').filter((el) => !el.dataset.revealObserved);
  if (!('IntersectionObserver' in window)) {
    targets.forEach((el) => {
      el.dataset.revealObserved = 'true';
      el.classList.add('in');
    });
    return;
  }
  if (!revealObserver) revealObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('in');
      revealObserver.unobserve(entry.target);
    }
  }, { rootMargin: '0px 0px -10% 0px', threshold: 0.06 });
  targets.forEach((el) => {
    el.dataset.revealObserved = 'true';
    revealObserver.observe(el);
  });
}

function trackProgress() {
  const bar = $('#progress');
  if (!bar) return;
  const doc = document.documentElement;
  const max = doc.scrollHeight - window.innerHeight;
  bar.style.width = `${max > 0 ? (window.scrollY / max) * 100 : 0}%`;
}

/** Keep the header and page progress in sync with scrolling. */
function trackScroll() {
  const y = window.scrollY || 0;
  document.body.classList.toggle('scrolled', y > 14);
  trackProgress();
}

/* ----------------------------------------------------------------- feed */

async function loadFeed(sport) {
  state.sport = sport;
  const board = $('#board');
  board.innerHTML = '<div class="skeleton" style="height:200px"></div><div class="skeleton" style="height:200px"></div>';
  $('#feed-meta').textContent = 'loading fixtures…';

  try {
    const data = await api(`/api/odds?sport=${encodeURIComponent(sport)}&limit=24`);
    state.events = data.events || [];
    state.updated = data.updated;
    renderFeed();
  } catch (error) {
    $('#feed-meta').textContent = 'feed unavailable';
    board.innerHTML = `<div class="panel empty-state">Could not load prices: ${escapeHtml(error.message)}</div>`;
  }
}

function renderFeed() {
  const wanted = state.day || dateKey(new Date());
  const favourites = loadFavourites();
  let list = (state.events || []).filter((event) => eventDay(event) === wanted);
  if (state.league !== 'all') list = list.filter((event) => event.league === state.league);
  list.sort((a, b) => {
    const favA = favourites.includes(a.league) ? 1 : 0;
    const favB = favourites.includes(b.league) ? 1 : 0;
    return favB - favA || new Date(a.start || 0) - new Date(b.start || 0);
  });

  $('#build-out').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy-code]');
    if (!button) return;
    try {
      await navigator.clipboard.writeText(button.dataset.copyCode);
      toast('Booking code copied');
    } catch {
      toast('Copy unavailable — select the code and copy it manually');
    }
  });

  const label = wanted === dateKey(new Date())
    ? 'today'
    : wanted === dateKey(new Date(Date.now() + 86400000))
      ? 'tomorrow'
      : wanted;
  const leagueLabel = state.league === 'all' ? 'all leagues' : labelFor(state.league);
  $('#feed-meta').textContent = `${list.length} fixtures · ${label} · ${leagueLabel}${state.updated ? ` · updated ${new Date(state.updated).toLocaleTimeString()}` : ''}`;
  $('#board').innerHTML = list.length
    ? list.map(fixtureCard).join('')
    : '<div class="panel empty-state">No fixtures on this day for this filter. Pick another day or All leagues.</div>';
  observeReveals();
  renderChips();
}

function labelFor(key) {
  const found = [...state.football, ...state.other].find((l) => l.key === key);
  return found ? found.label : key;
}

function fixtureCard(event, index) {
  const market = event.market;
  const sides = event.hasDraw ? ['home', 'draw', 'away'] : ['home', 'away'];
  const single = !event.books || event.books.length <= 1;

  const odds = sides.map((side) => {
    const team = side === 'home' ? event.home.name : side === 'away' ? event.away.name : 'Draw';
    const pick = market ? market.best[side] : null;
    if (!pick) {
      return `<div class="odd missing"><span class="odd-label">${side === 'draw' ? 'X' : side === 'home' ? '1' : '2'}</span><span class="odd-price">—</span><span class="odd-fair">no price</span></div>`;
    }
    const fair = market.consensus[side];
    const highlight = !single && pick.price === Math.max(...sides.map((s) => market.best[s]?.price || 0));
    return `<button class="odd${highlight ? ' best' : ''}" data-add="1" data-team="${escapeHtml(team)}" data-side="${side}" data-price="${pick.price}">
      <span class="odd-label">${side === 'home' ? '1' : side === 'draw' ? 'X' : '2'}</span>
      <span class="odd-price">${price(pick.price)}</span>
      <span class="odd-fair">${pct(fair)}</span>
    </button>`;
  }).join('');

  return `<article class="fx" data-reveal style="--i:${index}">
    <div class="fx-top">
      <span class="fx-league">${escapeHtml(event.leagueLabel)}</span>
      ${event.live ? '<span class="tag warn">live</span>' : ''}
      <span class="fx-time${isSoon(event.start) ? ' soon' : ''}">${escapeHtml(kickoff(event.start))}</span>
    </div>
    <div class="fx-teams">${teamRow(event.home)}${teamRow(event.away)}</div>
    <div class="odds" style="grid-template-columns:repeat(${sides.length},1fr)">${odds}</div>
    <div class="fx-foot">
      <span class="tag src">${event.source === 'sportybet' ? 'SportyBet' : event.source === 'oddsapi' ? 'OddsAPI' : 'ESPN'}</span>
      <span class="tag${single ? ' warn' : ' good'}">${single ? 'single book · no line-shop' : `${event.books.length} books`}</span>
      <button class="btn btn-sm fx-research" data-research="${escapeHtml(event.id)}">Research →</button>
    </div>
  </article>`;
}

function teamRow(team) {
  const badge = team.logo
    ? `<img src="${escapeHtml(team.logo)}" alt="" loading="lazy" />`
    : `<span class="team-badge">${escapeHtml(initials(team.name))}</span>`;
  return `<div class="team">${badge}<span class="team-name">${escapeHtml(team.name)}</span></div>`;
}

/* ------------------------------------------------------------- research */

let latestResearchRequest = 0;
async function analyse(body) {
  const requestId = ++latestResearchRequest;
  const report = $('#report');
  const submit = $('#research-form button[type="submit"]');
  setBusy(submit, true, 'Researching…');
  report.className = 'panel';
  report.innerHTML = '<div class="skeleton" style="height:240px"></div>';
  report.scrollIntoView({ behavior: 'smooth', block: 'start' });
  try {
    const data = await api('/api/research', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (requestId !== latestResearchRequest) return;
    if (data.event) {
      state.askEvent = { id: data.event.id, name: data.event.name };
      renderReport(data);
    } else {
      renderCandidates(data);
    }
  } catch (error) {
    if (requestId === latestResearchRequest) {
      report.innerHTML = `<p class="empty-state">Research failed: ${escapeHtml(error.message)}</p>`;
    }
  } finally {
    setBusy(submit, false);
  }
}

function renderCandidates(data) {
  const list = data.candidates || [];
  $('#report').innerHTML = `
    <p class="hint" style="margin-bottom:10px">${escapeHtml(data.error || 'Several fixtures match. Pick one:')}</p>
    <div class="row" style="margin-top:0">
      ${list.map((c) => `<button class="btn btn-sm" data-research="${escapeHtml(c.id)}">${escapeHtml(c.name)} · ${escapeHtml(kickoff(c.start))}</button>`).join('')}
    </div>`;
}

function formHtml(context) {
  if (!context) {
    return `<div class="ctx wide"><h4>Form &amp; head-to-head</h4>
      <p class="hint">No reliable match found in the ESPN team feed, so this is left blank rather than guessed.</p></div>`;
  }
  const dots = (seq) => String(seq || '').split('').map((r) => `<span class="fd ${r.toLowerCase()}">${r}</span>`).join('');
  const row = (side) => `
    <div class="form-row"><span class="form-name">${escapeHtml(side.team)}</span>${dots(side.sequence) || '<span class="hint">no results</span>'}</div>
    <ul class="res-list">${(side.results || []).map((r) => `<li><span>${escapeHtml(r.date)} · ${escapeHtml(r.opponent)}</span><b>${escapeHtml(r.score)} ${r.result}</b></li>`).join('') || '<li>No completed matches found</li>'}</ul>`;

  const meetings = (context.h2h?.meetings || []).length
    ? `<ul class="res-list">${context.h2h.meetings.map((m) => `<li><span>${escapeHtml(m.date)}</span><b>${escapeHtml(m.line)}</b></li>`).join('')}</ul>`
    : '<p class="hint">No head-to-head meetings in the current season feed.</p>';

  return `
    <div class="ctx"><h4>Current form · last 5</h4>${row(context.form.home)}<div style="height:10px"></div>${row(context.form.away)}</div>
    <div class="ctx"><h4>Head-to-head</h4>${meetings}
      <h4 style="margin-top:14px">Not in the feed</h4>
      <ul class="missing-list">${(context.missing || []).map((m) => `<li>${escapeHtml(m)}</li>`).join('')}</ul>
    </div>`;
}

function cornersHtml(context) {
  const corners = context?.corners;
  if (!corners || (corners.home.average === null && corners.away.average === null)) {
    return '<div class="ctx wide"><h4>Corners per game</h4><p class="hint">No corner counts in the match summaries for these sides yet.</p></div>';
  }
  const home = corners.home;
  const away = corners.away;
  const h2h = corners.h2h || {};
  const max = Math.max(home.average || 0, away.average || 0, 1);
  const bar = (team, data, tone) => `<div class="corner-row">
    <span class="corner-team">${escapeHtml(team)}</span>
    <span class="corner-bar"><i class="${tone}" style="width:${data.average === null ? 0 : Math.max(4, (data.average / max) * 100)}%"></i></span>
    <b>${data.average === null ? '—' : data.average.toFixed(1)}</b>
    <span class="hint">${data.matches || 0} games</span>
  </div>`;

  return `<div class="ctx wide">
    <h4>Corners per game</h4>
    ${bar(context.form.home.team, home, 'home')}
    ${bar(context.form.away.team, away, 'away')}
    <p class="hint" style="margin-top:10px">${h2h.matches
      ? `Head-to-head: ${h2h.averageTotal.toFixed(1)} corners per meeting (${h2h.averageHome.toFixed(1)} home, ${h2h.averageAway.toFixed(1)} away) across ${h2h.matches} match${h2h.matches > 1 ? 'es' : ''}.`
      : 'Head-to-head: no completed meeting with corner data.'}</p>
  </div>`;
}

function renderReport(data) {
  const { event, ai, aiError, context, sources, notes } = data;
  const market = event.market;
  const sides = event.hasDraw ? ['home', 'draw', 'away'] : ['home', 'away'];
  const sideName = (side) => (side === 'home' ? event.home.name : side === 'away' ? event.away.name : 'Draw');
  const single = !market || market.lineShop === false;

  const priceRows = market
    ? `<ul class="res-list">${sides.map((side) => `<li><span>${escapeHtml(sideName(side))}</span><b>${price(market.best[side]?.price)} · ${pct(market.consensus[side])}</b></li>`).join('')}</ul>
       <p class="hint" style="margin-top:10px">Price and fair probability. Margin ${(market.averageMargin * 100).toFixed(1)}%.</p>`
    : '<p class="hint">No prices published for this fixture yet.</p>';

  const aiHtml = ai
    ? `<div class="confidence" style="margin-top:20px">
        <span class="label" style="margin:0">confidence</span>
        <div class="confidence-bar"><i style="width:${Math.max(2, ai.confidence ?? 0)}%"></i></div>
        <b>${ai.confidence ?? '—'}</b>
      </div>
      ${ai.lean ? `<div class="lean"><strong>the read</strong>${escapeHtml(ai.lean)}</div>` : ''}
      <div class="report-grid">
        <div><h4>Why</h4><ol class="reason">${(ai.reasoning || []).map((r) => `<li>${escapeHtml(r)}</li>`).join('') || '<li>No reasoning returned.</li>'}</ol></div>
        <div>
          <h4>Risks</h4>
          <div class="taglist risk">${(ai.risks || []).map((r) => `<span class="tag">${escapeHtml(r)}</span>`).join('') || '<span class="tag">none flagged</span>'}</div>
          <h4 style="margin-top:18px">What the model says is missing</h4>
          <div class="taglist gaps">${(ai.dataGaps || []).map((g) => `<span class="tag">${escapeHtml(g)}</span>`).join('') || '<span class="tag">none flagged</span>'}</div>
        </div>
      </div>`
    : `<p class="hint" style="margin-top:16px">Narrative unavailable${aiError ? ` (${escapeHtml(aiError)})` : ''}. The maths above stands without it.</p>`;

  $('#report').innerHTML = `
    <div class="report">
      <div class="report-head">
        <span class="tag src">${event.source === 'sportybet' ? 'SportyBet NG' : event.source === 'oddsapi' ? 'Odds API' : 'ESPN'}</span>
        <span class="tag">${escapeHtml(event.leagueLabel)}</span>
        <span class="tag${single ? ' warn' : ' good'}">${single ? 'single book' : `${event.books.length} books`}</span>
      </div>
      <h3>${escapeHtml(ai?.headline || event.name)}</h3>
      <p class="report-meta">${escapeHtml(event.name)} · ${escapeHtml(kickoff(event.start))}</p>

      ${single ? '<div class="warn-line"><b>No line-shop.</b><span>Only SportyBet is publishing this fixture, so there is no second price to beat. Every outcome carries the book’s margin; no edge is shown.</span></div>' : ''}

      <div class="ctx-grid">
        <div class="ctx"><h4>Market</h4>${priceRows}</div>
        ${formHtml(context)}
        ${cornersHtml(context)}
      </div>

      ${aiHtml}
      <div class="sources">
        ${sources.map((s) => `<span>Source: ${escapeHtml(s.name)}</span>`).join('')}
        ${notes.map((n) => `<span>Note: ${escapeHtml(n)}</span>`).join('')}
        <span>Generated ${new Date(data.generatedAt).toLocaleTimeString()}</span>
      </div>
    </div>`;
}

/* ---------------------------------------------------------------- codes */

let latestSlipRequest = 0;
async function runSlip(code) {
  const requestId = ++latestSlipRequest;
  const out = $('#slip-out');
  const submit = $('#slip-form button[type="submit"]');
  setBusy(submit, true, 'Opening…');
  out.className = 'panel';
  out.innerHTML = '<div class="skeleton" style="height:190px"></div>';

  try {
    const data = await api('/api/slip', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, sport: state.sport }),
    });
    if (requestId !== latestSlipRequest) return;
    renderSlip(data);
  } catch (error) {
    if (requestId === latestSlipRequest) {
      out.className = 'panel empty-state';
      out.textContent = `Could not open that code: ${error.message}`;
    }
  } finally {
    setBusy(submit, false);
  }
}

function legVerdict(leg) {
  if ((leg.flags || []).some((flag) => flag.level === 'avoid')) return { cls: 'bad', label: 'avoid' };
  if ((leg.flags || []).some((flag) => flag.level === 'caution')) return { cls: 'warn', label: 'caution' };
  if (!leg.analysed) return { cls: '', label: 'unmatched' };
  return { cls: 'good', label: 'aligned' };
}

function renderSlip(data) {
  state.lastSlip = data;
  const out = $('#slip-out');
  if (!data.resolved) {
    out.className = 'panel empty-state';
    out.innerHTML = `<strong>${escapeHtml(data.code || '')}</strong><br />${escapeHtml(data.message || 'That code could not be read.')}`;
    return;
  }

  const avoid = [...new Set([...(data.avoid || []), ...((data.ai && data.ai.avoid) || [])])].slice(0, 12);
  const analysed = data.legs.filter((leg) => leg.analysed).length;

  out.innerHTML = `
    <div class="report-head">
      <span class="tag src">${escapeHtml(data.book)}</span>
      <span class="tag">${escapeHtml(data.code)}</span>
      <span class="tag">${data.legs.length} legs</span>
      <span class="tag">${analysed} matched in feed</span>
    </div>
    <div class="verdict"><b>${price(data.combined)}</b><span>combined decimal odds · book detected from the code</span></div>
    ${(data.structure?.markets || []).length ? `<div class="warn-line"><b>${data.structure.markets.length === 1 ? 'One market only.' : 'Mixed markets.'}</b><span>${data.structure.markets.map((m) => `${escapeHtml(m.market)} — ${m.legs} leg(s), ${m.researchedLegs} researched`).join(' · ')}${data.structure.impliedWinChance != null ? ` · implied chance at these prices: ${data.structure.impliedWinChance}%` : ''}</span></div>` : ''}
    ${avoid.length ? `<div class="warn-line"><b>Avoid for safety.</b><span>${avoid.map((name) => escapeHtml(name)).join(' · ')}</span></div>` : ''}
    ${data.best ? `<div class="ctx" style="margin-top:12px"><h4>Strongest option on this slip</h4>
      <p style="margin:0;font-size:13.5px"><strong>${escapeHtml(data.best.name)}</strong> in ${escapeHtml(data.best.event || 'the fixture')} at ${price(data.best.price)} · fair ${pct(data.best.fair)}.</p></div>` : ''}
    <div class="slip-legs">
      ${data.legs.map((leg) => {
        const verdict = legVerdict(leg);
        return `<div class="slip-leg ${verdict.cls}">
          <div class="slip-leg-top">
            <span class="slip-event">${escapeHtml(leg.event || 'Event')}${leg.kickoff ? `<em>${escapeHtml(kickoff(leg.kickoff))}</em>` : ''}</span>
            <span class="tag ${verdict.cls}">${verdict.label}</span>
            <b class="leg-price">${price(leg.odds)}</b>
          </div>
          <p class="slip-pick">${escapeHtml(leg.market || 'Market')} · <strong>${escapeHtml(leg.selection || 'pick')}</strong></p>
          ${leg.marketGuide?.settlementGuide ? `<details class="market-settlement"><summary>Bookmaker settlement rule</summary><p>${escapeHtml(leg.marketGuide.settlementGuide)}</p></details>` : ''}
          ${leg.headToHeadRecord?.meetings ? `<p class="slip-h2h">Head-to-head · ${leg.headToHeadRecord.meetings} id-matched meeting(s): <strong>${leg.headToHeadRecord.wins}-${leg.headToHeadRecord.draws}-${leg.headToHeadRecord.losses}</strong> (W-D-L)</p>` : ''}
          ${(leg.flags || []).length ? `<ul class="slip-flags">${leg.flags.map((flag) => `<li class="${flag.level}">${escapeHtml(flag.text)}</li>`).join('')}</ul>` : leg.analysed ? `<p class="hint">${escapeHtml(leg.read || 'Nothing in the feed works against this pick.')}</p>` : `<p class="hint">${escapeHtml(leg.marketGuide ? `${leg.marketGuide.meaning}${leg.marketGuide.when ? ` ${leg.marketGuide.when}` : ''}` : (leg.skipped ? `Skipped: ${leg.skipped}` : 'No feed research for this fixture — only the book price is known.'))}</p>`}
          ${leg.alternative ? `<p class="hint">Market leans <strong>${escapeHtml(leg.alternative.name)}</strong> at ${price(leg.alternative.price)} (fair ${pct(leg.alternative.fair)}).</p>` : ''}
        </div>`;
      }).join('')}
    </div>
    ${data.ai ? `<div class="ctx" style="margin-top:14px"><h4>The read</h4>
      <p style="margin:0;font-size:13.5px">${escapeHtml(data.ai.summary || '')}</p>
      ${(data.ai.avoid || []).length ? `<p class="hint" style="margin-top:8px">Cut: ${data.ai.avoid.map((name) => escapeHtml(name)).join(', ')}</p>` : ''}
      ${(data.ai.marketReads || []).length ? `<div style="margin-top:8px">${data.ai.marketReads.map((row) => `<p class="hint" style="margin:0 0 4px"><strong>${escapeHtml(row.market || '')}</strong> · ${Number(row.legs) || 0} leg(s) · ${escapeHtml(row.research || '')}<br />${escapeHtml(row['what it needs'] || '')}${row.verdict ? ` — ${escapeHtml(row.verdict)}` : ''}</p>`).join('')}</div>` : ''}
      ${data.ai.bestOption ? `<p class="hint">Safer pick: <strong>${escapeHtml(data.ai.bestOption.pick || '')}</strong> in ${escapeHtml(data.ai.bestOption.event || '')} — ${escapeHtml(data.ai.bestOption.why || '')}</p>` : ''}
    </div>` : ''}
    ${data.aiError ? `<p class="hint">Slip read unavailable: ${escapeHtml(data.aiError)}</p>` : ''}
    <p class="hint" style="margin-top:10px">Read from ${escapeHtml(data.book)}'s own slip endpoint; prices are as the book returned them. ${data.legs.length - analysed} leg(s) were not researched in depth.</p>`;
}

function bookingCodeHtml(bookingCode) {
  if (!bookingCode) return '';
  return `<div class="booking-result">
    <div><span class="booking-label">SportyBet booking code</span><strong class="booking-code">${escapeHtml(bookingCode.code)}</strong></div>
    <div class="row">
      <button class="btn btn-ghost btn-sm" type="button" data-copy-code="${escapeHtml(bookingCode.code)}">Copy code</button>
      <a class="btn btn-red btn-sm" href="${escapeHtml(bookingCode.url)}" target="_blank" rel="noopener noreferrer">Open SportyBet ↗</a>
    </div>
  </div>`;
}

function conversionStatusTag(status) {
  return status === 'carried'
    ? '<span class="tag good">Carried</span>'
    : '<span class="tag warn">Skipped</span>';
}

/** One row of the conversion report: the source pick, what it became on
 * SportyBet, and why anything that did not move stayed behind. */
function conversionLegRow(leg, skippedLeg = null) {
  const converted = leg.status === 'carried' ? leg.carriedAs : null;
  // Alternatives and the fixture id live on the skipped report, not on perLeg.
  const alternatives = (skippedLeg?.alternatives || leg.alternatives || []);
  const eventId = skippedLeg?.eventId || leg.eventId || '';
  const sourcePick = `${leg.market || 'Market'} · ${leg.selection || 'pick'}${leg.odds == null ? '' : ` · ${price(leg.odds)}`}`;
  const renamed = converted && leg.mappedEvent && leg.mappedEvent !== leg.event ? ` on ${leg.mappedEvent}` : '';
  const detail = converted
    ? `<span class="hint">→ ${escapeHtml(`${converted.market || leg.market || 'Market'} · ${converted.selection || leg.selection || 'pick'}${renamed}`)}</span>`
    : `<span class="hint">${escapeHtml(leg.reason || 'No SportyBet equivalent was found for this leg.')}</span>`;
  const swaps = !converted && alternatives.length
    ? `<span class="row" style="margin-top:8px;flex-wrap:wrap;gap:6px">${alternatives.map((alt) => `<button class="btn btn-ghost btn-sm" type="button" title="${escapeHtml(alt.reason || '')}" data-swap-leg="${leg.index}" data-swap-event-id="${escapeHtml(eventId)}" data-swap-market-id="${escapeHtml(alt.marketId || '')}" data-swap-outcome-id="${escapeHtml(alt.outcomeId || '')}" data-swap-specifier="${escapeHtml(alt.specifier ?? '')}" data-swap-market="${escapeHtml(alt.market || '')}" data-swap-selection="${escapeHtml(alt.selection || '')}" data-swap-odds="${alt.odds}">${escapeHtml(alt.selection || '')} · ${price(alt.odds)}</button>`).join('')}</span>`
    : '';
  return `<div class="leg">
      <span>${escapeHtml(leg.event || 'Leg')}<br /><span class="hint">${escapeHtml(sourcePick)}</span>${detail}${swaps}</span>
      <span>${conversionStatusTag(leg.status)}</span>
      <span class="leg-price">${converted ? price(converted.odds ?? leg.odds) : '—'}</span>
    </div>`;
}

function renderConversionResult(data, title) {
  const out = $('#conversion-out');
  out.className = 'panel';
  const legCount = Array.isArray(data.legs) ? data.legs.length : data.legs;
  const perLeg = Array.isArray(data.perLeg) ? data.perLeg : [];
  const carried = perLeg.filter((leg) => leg.status === 'carried').length;
  const headTag = perLeg.length ? `${carried} of ${perLeg.length} legs carried` : `${legCount} legs`;
  const skippedByIndex = new Map((Array.isArray(data.skipped) ? data.skipped : []).map((leg) => [leg.index, leg]));
  const legReport = perLeg.length
    ? `<div class="legs">${perLeg.map((leg) => conversionLegRow(leg, skippedByIndex.get(leg.index))).join('')}</div>`
    : `${data.legsList?.length ? `<div class="legs">${data.legsList.map((leg) => `<div class="leg"><span>${escapeHtml(leg.event || '')}<br /><span class="hint">${escapeHtml(leg.market || '')} · ${escapeHtml(leg.selection || '')}</span></span><span class="leg-price">${price(leg.odds)}</span></div>`).join('')}</div>` : ''}
    ${data.skipped?.length ? `<div class="warn-line"><b>${data.skipped.length} leg${data.skipped.length === 1 ? '' : 's'} not carried</b><span>${data.partial ? 'The new code is short of the source slip. Pick a swap to rebuild with that leg.' : ''}</span></div>
    <div class="legs">${data.skipped.map((leg) => `<div class="leg"><span>${escapeHtml(leg.event || 'Leg')}<br /><span class="hint">${escapeHtml(leg.market || 'Market')} · ${escapeHtml(leg.selection || 'pick')}</span><span class="hint">${escapeHtml(leg.reason || '')}</span>${(leg.alternatives || []).length ? `<span class="row" style="margin-top:8px;flex-wrap:wrap;gap:6px">${leg.alternatives.map((alt) => `<button class="btn btn-ghost btn-sm" type="button" title="${escapeHtml(alt.reason || '')}" data-swap-leg="${leg.index}" data-swap-event-id="${escapeHtml(leg.eventId || '')}" data-swap-market-id="${escapeHtml(alt.marketId || '')}" data-swap-outcome-id="${escapeHtml(alt.outcomeId || '')}" data-swap-specifier="${escapeHtml(alt.specifier ?? '')}" data-swap-market="${escapeHtml(alt.market || '')}" data-swap-selection="${escapeHtml(alt.selection || '')}" data-swap-odds="${alt.odds}">${escapeHtml(alt.selection || '')} · ${price(alt.odds)}</button>`).join('')}</span>` : ''}</span><span class="leg-price">—</span></div>`).join('')}</div>` : ''}`;
  out.innerHTML = `
    <div class="report-head"><span class="tag src">${escapeHtml(title)}</span><span class="tag">${headTag}</span>${perLeg.length && carried < perLeg.length ? '<span class="tag warn">Partial</span>' : ''}</div>
    ${data.combined == null ? '' : `<div class="verdict"><b>${price(data.combined)}</b><span>combined odds · confirm current prices in SportyBet</span></div>`}
    ${bookingCodeHtml(data.bookingCode)}
    ${data.note ? `<p class="hint" style="margin-top:10px">${escapeHtml(data.note)}</p>` : ''}
    ${data.duplicates?.length ? `<div class="warn-line"><b>Duplicates removed</b><span>${data.duplicates.map(escapeHtml).join(' · ')}</span></div>` : ''}
    ${data.started?.length ? `<div class="warn-line"><b>Started events excluded</b><span>${data.started.map(escapeHtml).join(' · ')}</span></div>` : ''}
    ${legReport}
    ${data.preview ? '<button class="btn btn-red" type="button" data-confirm-combine>Confirm and create code</button>' : ''}
    <p class="booking-note">${escapeHtml(data.supportMessage || 'This creates a shareable code only. No bet is placed.')}</p>`;
}
let codeConvertSwaps = [];

async function runCodeConvert(swaps = codeConvertSwaps) {
  const code = $('#conversion-code').value.trim();
  if (!code) return toast('Paste a booking code or link');
  codeConvertSwaps = swaps;
  const button = $('#convert-code-run');
  const out = $('#conversion-out');
  setBusy(button, true, 'Reading…');
  out.className = 'panel';
  out.innerHTML = '<div class="skeleton" style="height:130px"></div>';
  try {
    const response = await fetch('/api/convert-code', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, target: $('#conversion-target').value, swaps }),
    });
    const data = await response.json().catch(() => ({}));
    // A slip where nothing carried answers 422, but its per-leg report is still
    // the thing to show, so render it instead of a bare error string.
    if (!response.ok && !(data.perLeg || []).length) {
      throw new Error(data.error || data.detail || `HTTP ${response.status}`);
    }
    renderConversionResult({
      ...data,
      note: data.note || data.error,
      supportMessage: 'SportyBet and Bet9ja source slips are supported. BetKing, GokaBet and 1xBet codes cannot yet be read or minted.',
    }, `${data.sourceBook} → ${data.targetBook}`);
    // The report lands well below the form, so without this the button looks
    // like it did nothing. Instant, not smooth: a jump is not lost when the
    // animation cannot run (background tab, reduced motion, no frames yet).
    out.scrollIntoView({ block: 'start', behavior: 'instant' });
  } catch (error) {
    out.className = 'panel empty-state';
    out.textContent = error.message;
  } finally {
    setBusy(button, false);
  }
}

async function runCombineCodes(create = false) {
  const codes = $('#combine-codes').value.split(/\r?\n/).map((code) => code.trim()).filter(Boolean);
  if (codes.length < 2) return toast('Add at least two SportyBet codes');
  if (create && JSON.stringify(codes) !== JSON.stringify(state.combinePreviewCodes)) {
    state.combinePreviewCodes = null;
    return toast('The source codes changed. Review the combined slip again first.');
  }
  const button = $('#combine-run');
  const out = $('#conversion-out');
  setBusy(button, true, create ? 'Creating code…' : 'Reviewing…');
  out.className = 'panel';
  out.innerHTML = '<div class="skeleton" style="height:150px"></div>';
  try {
    const data = await api('/api/combine', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ codes, previewOnly: !create }),
    });
    state.combinePreviewCodes = data.preview ? codes : null;
    renderConversionResult({
      ...data,
      legs: data.legs.length,
      legsList: data.legs,
      supportMessage: data.preview
        ? 'No code exists yet. Confirm only if the listed legs and exclusions are correct.'
        : 'Only SportyBet source slips can be combined into a native code right now.',
    }, 'Combined SportyBet slip');
  } catch (error) {
    out.className = 'panel empty-state';
    out.textContent = error.message;
  } finally {
    setBusy(button, false);
  }
}

/* ------------------------------------------------------------------ ask */

let latestAskRequest = 0;
const ASK_REQUEST_BODY_BUDGET = 3500;

function renderAskThread() {
  const thread = $('#ask-thread');
  thread.innerHTML = state.askMessages.map((message) => {
    const role = message.role === 'user' ? 'user' : 'assistant';
    const label = role === 'user' ? 'you' : 'analyst';
    const build = message.build;
    const trim = message.trim;
    const buildHtml = build ? `
      ${build.picks?.length ? `<div class="legs">${build.picks.map((pick) => `<div class="leg"><span>${escapeHtml(pick.event)}<br /><span class="hint">${escapeHtml(pick.league)} · ${escapeHtml(pick.market || 'Market')} · ${escapeHtml(pick.pick)}</span></span><span class="leg-price">${price(pick.price)}</span><span class="tag" title="${escapeHtml(pick.probabilityType || 'Bookmaker-derived probability')}">${pick.fair}%</span></div>`).join('')}</div>` : ''}
      ${build.bookingCode ? `<div class="booking-result"><div><span class="booking-label">Verified SportyBet booking code</span><strong class="booking-code">${escapeHtml(build.bookingCode.code)}</strong></div><div class="row"><button class="btn btn-ghost btn-sm" type="button" data-copy-code="${escapeHtml(build.bookingCode.code)}">Copy code</button><a class="btn btn-red btn-sm" href="${escapeHtml(build.bookingCode.url)}" target="_blank" rel="noopener noreferrer">Open on SportyBet ↗</a></div></div>` : ''}
      ${build.bookingCodeMessage ? `<p class="booking-note">${escapeHtml(build.bookingCodeMessage)}</p>` : ''}
      ${build.note ? `<p class="hint">${escapeHtml(build.note)}</p>` : ''}` : '';
    const trimHtml = trim ? `
      <div class="verdict"><b>${price(trim.combined)}</b><span>combined odds · target ${price(trim.target)} ${trim.reached ? 'met' : 'not reached'} · ${trim.kept.length} legs kept</span></div>
      ${bookingCodeHtml(trim.bookingCode)}
      ${!trim.bookingCode && trim.bookingCodeMessage ? `<p class="booking-note">${escapeHtml(trim.bookingCodeMessage)}</p>` : ''}
      <div class="legs">${trim.kept.map((leg) => `<div class="leg${leg.swapped ? ' risk-ok' : ''}"><span>${escapeHtml(leg.event || '')}<br /><span class="hint">${escapeHtml(leg.market || 'Market')} · ${escapeHtml(leg.selection || 'pick')}</span>${leg.swapped ? `<span class="swap-from">was ${escapeHtml(leg.from.market || '')} · ${escapeHtml(leg.from.selection || '')} @ ${price(leg.from.odds)}</span>` : ''}</span><span class="leg-price">${price(leg.odds)}</span><span class="tag">${leg.implied}%</span></div>`).join('')}</div>
      ${trim.note ? `<p class="hint">${escapeHtml(trim.note)}</p>` : ''}` : '';
    const simpleLegs = (legs) => (legs?.length ? `<div class="legs">${legs.map((leg) => `<div class="leg"><span>${escapeHtml(leg.event || '')}<br /><span class="hint">${escapeHtml(leg.market || 'Market')} · ${escapeHtml(leg.selection || 'pick')}</span></span><span class="leg-price">${price(leg.odds)}</span></div>`).join('')}</div>` : '');
    const convertHtml = (message.conversions || []).map((row) => `
      <div class="verdict"><b>${row.combined == null ? '—' : price(row.combined)}</b><span>${escapeHtml(row.code)}${row.sourceBook ? ` · ${escapeHtml(row.sourceBook)}` : ''} → SportyBet${Array.isArray(row.perLeg) ? ` · ${row.perLeg.filter((leg) => leg.status === 'carried').length} of ${row.perLeg.length} legs carried` : ''}</span></div>
      ${bookingCodeHtml(row.bookingCode)}
      ${row.bookingCode ? '' : `<p class="booking-note">${escapeHtml(row.error || 'No code was created.')}</p>`}
      ${(row.skipped || []).length ? `<div class="warn-line"><b>${row.skipped.length} not carried</b><span>${row.skipped.map((leg) => escapeHtml(leg.event || 'Leg')).join(' · ')} — open the Convert panel to pick a swap.</span></div>` : ''}`).join('');
    const combine = message.combine;
    const combineHtml = combine?.bookingCode ? `
      <div class="verdict"><b>${price(combine.combined)}</b><span>combined odds · ${combine.legs.length} legs from ${combine.sourceCodes.length} codes</span></div>
      ${bookingCodeHtml(combine.bookingCode)}
      ${combine.started?.length ? `<div class="warn-line"><b>Started, left out</b><span>${combine.started.map(escapeHtml).join(' · ')}</span></div>` : ''}
      ${combine.duplicates?.length ? `<div class="warn-line"><b>Duplicates kept once</b><span>${combine.duplicates.map(escapeHtml).join(' · ')}</span></div>` : ''}
      ${simpleLegs(combine.legs)}` : '';
    const slip = message.slip;
    const riskHtml = slip ? `
      <div class="verdict"><b>${price(slip.combined)}</b><span>${escapeHtml(slip.code)} · ${slip.legs} legs · ${slip.analysedCount} researched${slip.impliedWinChance != null ? ` · ${Number(slip.impliedWinChance).toFixed(1)}% implied at book prices` : ''}</span></div>
      <div class="legs">${slip.risky.map((leg) => `<div class="leg ${leg.level === 'avoid' ? 'risk-high' : 'risk-mid'}"><span>${escapeHtml(leg.event || '')}<br /><span class="hint">${escapeHtml(leg.market || 'Market')} · ${escapeHtml(leg.selection || 'pick')}</span>${leg.flags.length ? `<span class="hint">${leg.flags.map(escapeHtml).join(' · ')}</span>` : ''}</span><span class="leg-price">${price(leg.odds)}</span><span class="tag ${leg.level === 'avoid' ? 'bad' : 'warn'}">${escapeHtml(leg.level)}</span></div>`).join('')}</div>
      <div class="row" style="margin-top:8px;flex-wrap:wrap;gap:6px">
        <button class="chip" type="button" data-q="Trim this slip to the safest 10 odds">Trim to 10 odds</button>
        <button class="chip" type="button" data-q="Convert this slip to SportyBet">Re-issue code</button>
        <button class="chip" type="button" data-q="Split this slip by kickoff time">Split by kickoff</button>
      </div>` : '';
    // The message box keeps the reply's line breaks (pre-wrap), so strip the
    // template's own whitespace between card elements.
    const cards = `${buildHtml}${trimHtml}${convertHtml}${combineHtml}${riskHtml}${splitGroupsHtml(message.split)}`.replace(/>\s+</g, '><').trim();
    return `<article class="ask-message ${role}"><span class="who">${label}</span>${escapeHtml(message.content)}${cards}</article>`;
  }).join('');
  thread.scrollTop = thread.scrollHeight;
  saveAskThread();
}

function splitGroupsHtml(split) {
  if (!split?.groups?.length) return '';
  const when = (group) => (group.from
    ? new Date(group.from).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })
      + (group.to && group.to !== group.from ? `–${new Date(group.to).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '')
    : 'Kickoff unknown');
  return `${split.groups.map((group) => `<div class="split-group">
      <div class="split-head"><b>${escapeHtml(when(group))}</b><span>${group.legs.length} legs · ${price(group.combined)}</span></div>
      <ul class="res-list">${group.legs.map((leg) => `<li><span>${escapeHtml(leg.event || '')} · ${escapeHtml(leg.selection || '')}</span><b>${price(leg.odds)}</b></li>`).join('')}</ul>
      ${bookingCodeHtml(group.bookingCode)}
      ${group.error ? `<p class="booking-note">${escapeHtml(group.error)}</p>` : ''}
    </div>`).join('')}
    ${split.started?.length ? `<div class="warn-line"><b>Started, left out</b><span>${split.started.map(escapeHtml).join(' · ')}</span></div>` : ''}`;
}

/* The thread and the codes in it survive a reload, so "trim this slip" still
 * knows which slip. Browser storage only; it never leaves this device. */
const ASK_STORE_KEY = 'sa-ask-thread-v1';
const ASK_WELCOME = '<div class="ask-message assistant"><span class="who">analyst</span>Paste a booking code and say what you want: convert it, trim it to a target, combine it with another code, or ask which leg is risky. Or ask for a fresh slip at the odds you want. I won\u2019t invent odds or promise outcomes.</div>';
const ASK_CODE_PATTERN = /\b[A-Za-z0-9]{5,12}\b/g;

function codesInText(text) {
  return (String(text || '').match(ASK_CODE_PATTERN) || [])
    .filter((token) => /[a-z]/i.test(token) && /\d/.test(token) && !/^\d+(?:k|st|nd|rd|th|odds?|legs?|games?)$/i.test(token)
      && !/^(?:bet9ja|1xbet|22bet)$/i.test(token))
    .map((token) => token.toUpperCase());
}

function codesInMessage(message) {
  if (message.role === 'user') return codesInText(message.content);
  return [
    message.slip?.code,
    message.trim?.bookingCode?.code,
    message.build?.bookingCode?.code,
    message.combine?.bookingCode?.code,
    ...(message.conversions || []).map((row) => row.bookingCode?.code),
    ...(message.split?.groups || []).map((group) => group.bookingCode?.code),
  ].filter(Boolean);
}

function askContextCodes() {
  const codes = state.askMessages.flatMap(codesInMessage);
  return [...new Set(codes.reverse())].reverse().slice(-4);
}

function saveAskThread() {
  try {
    localStorage.setItem(ASK_STORE_KEY, JSON.stringify(state.askMessages.slice(-30)));
  } catch { /* storage unavailable: the thread just won't persist */ }
}

function loadAskThread() {
  try {
    const rows = JSON.parse(localStorage.getItem(ASK_STORE_KEY) || '[]');
    if (Array.isArray(rows)) {
      state.askMessages = rows.filter((row) => row && typeof row.content === 'string' && ['user', 'assistant'].includes(row.role));
    }
  } catch { state.askMessages = []; }
  if (state.askMessages.length) renderAskThread();
}

function clearAskThread() {
  state.askMessages = [];
  state.askEvent = null;
  try { localStorage.removeItem(ASK_STORE_KEY); } catch { /* ignore */ }
  $('#ask-thread').innerHTML = ASK_WELCOME;
}

function askRequestBody(question) {
  const history = state.askMessages.slice(0, -1).slice(-4)
    .filter((message) => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
    .map(({ role, content }) => ({ role, content: content.slice(0, 800) }));
  const payload = {
    question,
    sport: $('#ask-sport').value,
    day: state.day,
    eventId: state.askEvent?.id,
    contextCodes: askContextCodes(),
    history,
  };
  let body = JSON.stringify(payload);
  while (body.length > ASK_REQUEST_BODY_BUDGET && payload.history.length) {
    payload.history.shift();
    body = JSON.stringify(payload);
  }
  return body;
}

async function runAsk(question) {
  const requestId = ++latestAskRequest;
  const askQuestion = String(question || '').slice(0, 400);
  const submit = $('#ask-form button[type="submit"]');
  setBusy(submit, true, 'Asking…');
  state.askMessages.push({ role: 'user', content: askQuestion });
  renderAskThread();
  try {
    const data = await api('/api/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: askRequestBody(askQuestion),
    });
    if (requestId !== latestAskRequest) return;
    if (!data.answer) {
      state.askMessages.push({ role: 'assistant', content: data.aiError || 'No answer returned.' });
      renderAskThread();
      return;
    }
    state.askMessages.push({
      role: 'assistant',
      content: data.answer,
      build: data.build || null,
      trim: data.trim || null,
      conversions: data.conversions || null,
      combine: data.combine || null,
      slip: data.slip || null,
      split: data.split || null,
    });
    renderAskThread();
  } catch (error) {
    if (requestId === latestAskRequest) {
      state.askMessages.push({ role: 'assistant', content: error.message });
      renderAskThread();
    }
  } finally {
    setBusy(submit, false);
  }
}

/* ------------------------------------------------------------- slip lab */

function switchTab(name) {
  $$('#lab-tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  for (const pane of ['audit', 'convert', 'stake']) $(`#pane-${pane}`).hidden = pane !== name;
  const out = $('#lab-out');
  out.className = 'panel empty-state';
  out.textContent = name === 'audit'
    ? 'Paste a slip to see combined odds, implied probability and which leg carries the risk.'
    : name === 'convert'
      ? 'Paste typed legs to calculate the combined odds. This does not create a bookmaker code.'
      : 'Enter your own probability and the price on offer to get fair value and a Kelly stake.';
}

function matchEvent(selection) {
  const wanted = tokens(selection);
  if (!wanted.length) return null;
  let best = null;
  for (const event of state.events) {
    const home = tokens(event.home.name);
    const away = tokens(event.away.name);
    const hitHome = home.some((t) => wanted.includes(t));
    const hitAway = away.some((t) => wanted.includes(t));
    const hitDraw = /draw/i.test(selection) && event.hasDraw;
    if (!hitHome && !hitAway && !hitDraw) continue;
    const side = hitDraw && !hitHome && !hitAway ? 'draw' : hitHome ? 'home' : 'away';
    best = { event, side };
    if (hitHome || hitAway) break;
  }
  return best;
}

function riskOf(edge) {
  if (edge === null) return { level: '', note: 'Not in the current feed, so it cannot be priced against the market.' };
  if (edge >= -0.02) return { level: 'risk-ok', note: `Fair value: ${(edge * 100).toFixed(1)}%.` };
  if (edge >= -0.08) return { level: 'risk-mid', note: `Slightly priced in: ${(edge * 100).toFixed(1)}%.` };
  return { level: 'risk-high', note: `Carrying the risk: ${(edge * 100).toFixed(1)}%.` };
}

async function runAudit() {
  const text = $('#audit-input').value.trim();
  if (!text) return toast('Paste at least one leg');
  const out = $('#lab-out');
  out.className = 'panel';
  out.innerHTML = '<div class="skeleton" style="height:180px"></div>';
  try {
    const data = await api('/api/convert', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const legs = data.legs.map((leg) => {
      const match = matchEvent(leg.selection);
      const market = match?.event?.market;
      const lineShop = Boolean(market && market.lineShop);
      const edge = lineShop ? leg.odds * market.consensus[match.side] - 1 : null;
      return { ...leg, match, edge, lineShop, risk: riskOf(edge) };
    });
    const priced = legs.filter((l) => l.edge !== null);
    const worst = priced.slice().sort((a, b) => a.edge - b.edge)[0];
    const cut = worst && worst.edge < -0.06 && legs.length > 1
      ? { leg: worst, combined: data.combined / worst.odds }
      : null;

    out.innerHTML = `
      <div class="verdict"><b>${price(data.combined)}</b><span>combined · implied ${pct(data.impliedProb)}</span></div>
      <div class="stat-row" style="margin:12px 0 4px">
        <div><b>${legs.length}</b><span>legs</span></div>
        <div><b>${priced.length}</b><span>priced</span></div>
        <div><b>${data.errors.length}</b><span>ignored</span></div>
      </div>
      ${legs.some((l) => l.match && !l.lineShop) ? '<div class="warn-line"><b>No line-shop.</b><span>Some legs sit in a market with one price only, so there is no second price to compare and no edge is shown.</span></div>' : ''}
      <div class="legs">
        ${legs.map((leg) => `<div class="leg ${leg.risk.level}">
          <span>${escapeHtml(leg.selection)}</span>
          <span class="leg-price">${price(leg.odds)}</span>
          <span class="tag${leg.match && !leg.lineShop ? ' warn' : ''}">${leg.edge === null ? (leg.match ? 'single book' : 'unpriced') : `${(leg.edge * 100).toFixed(1)}%`}</span>
          <span class="leg-note">${escapeHtml(leg.match
            ? `${leg.match.event.home.name} v ${leg.match.event.away.name} · ${leg.lineShop ? leg.risk.note : 'one price only, so no edge can be measured.'}`
            : leg.risk.note)}</span>
        </div>`).join('')}
      </div>
      ${cut ? `<p class="hint">Trim the weakest leg (<strong>${escapeHtml(cut.leg.selection)}</strong>) and the slip pays <strong>${price(cut.combined)}</strong>.</p>` : ''}
      ${data.errors.length ? `<p class="hint" style="margin-top:8px">${data.errors.map(escapeHtml).join('<br />')}</p>` : ''}
      <p class="hint" style="margin-top:10px">${escapeHtml(data.note)}</p>`;
  } catch (error) {
    out.className = 'panel empty-state';
    out.textContent = `Audit failed: ${error.message}`;
  }
}

async function runConvert() {
  const text = $('#convert-input').value.trim();
  if (!text) return toast('Paste at least one leg');
  const out = $('#lab-out');
  out.className = 'panel';
  out.innerHTML = '<div class="skeleton" style="height:140px"></div>';
  try {
    const data = await api('/api/convert', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    out.innerHTML = `
      <p class="label" style="margin:0 0 6px">manual slip odds</p>
      <div class="verdict"><b>${price(data.combined)}</b><span>equivalent decimal odds · implied ${pct(data.impliedProb)}</span></div>
      <div class="legs">
        ${data.legs.map((leg) => `<div class="leg"><span>${escapeHtml(leg.selection)}</span><span class="leg-price">${price(leg.odds)}</span><span class="tag">${price(leg.odds)}</span></div>`).join('')}
      </div>
      ${data.errors.length ? `<p class="hint">${data.errors.map(escapeHtml).join('<br />')}</p>` : ''}
      <p class="hint" style="margin-top:10px">${escapeHtml(data.note)}</p>`;
  } catch (error) {
    out.className = 'panel empty-state';
    out.textContent = `Conversion failed: ${error.message}`;
  }
}

function runStake() {
  const p = Number($('#stake-prob').value) / 100;
  const odds = Number($('#stake-odds').value);
  const bank = Number($('#stake-bank').value);
  const fraction = Number($('#stake-fraction').value);
  const out = $('#lab-out');
  out.className = 'panel';

  if (!(p > 0 && p < 1) || !(odds > 1) || !(bank > 0)) {
    out.innerHTML = '<p class="empty-state">Enter a probability between 1 and 99, a price above 1.00 and a bankroll.</p>';
    return;
  }
  const b = odds - 1;
  const ev = p * b - (1 - p);
  const kelly = ev / b;
  const stake = Math.max(0, kelly * fraction * bank);

  out.innerHTML = `
    <div class="verdict"><b>${ev >= 0 ? '+' : ''}${(ev * 100).toFixed(1)}%</b><span>expected value per ₦1 staked</span></div>
    <div class="stat-row" style="margin:12px 0 4px">
      <div><b>${pct(p * odds - 1)}</b><span>edge at this price</span></div>
      <div><b>${(kelly * 100).toFixed(1)}%</b><span>full kelly</span></div>
      <div><b>${money(stake)}</b><span>${fraction === 1 ? 'full' : fraction === 0.5 ? 'half' : 'quarter'} kelly stake</span></div>
    </div>
    <p class="hint" style="margin-top:10px">${ev <= 0
      ? 'At your own probability this price is negative value. The maths says pass.'
      : 'Kelly assumes your probability is right — the number most likely to be wrong. Cap the stake.'}</p>`;
}

function addToSlip(team, side, odds) {
  const area = $('#audit-input');
  const label = side === 'draw' ? 'Draw' : `${team} to win`;
  const line = `${label} ${price(odds)}`;
  area.value = area.value.trim() ? `${area.value.trim()}\n${line}` : line;
  switchTab('audit');
  toast(`${label} added to the slip`);
}

/* --------------------------------------------------------------- record */

function loadRecord() {
  try {
    const raw = JSON.parse(localStorage.getItem(RECORD_KEY) || '[]');
    const result = normalizeRecords(raw);
    recordLoadIssue = '';
    if (result.skipped && !recordIssueNotified) {
      toast(`${result.skipped} invalid or duplicate record(s) were skipped. Export a backup before editing.`);
      recordIssueNotified = true;
    }
    return result.records;
  } catch {
    recordLoadIssue = 'Saved records could not be read. Import a valid backup before adding or editing records.';
    if (!recordIssueNotified) {
      toast(recordLoadIssue);
      recordIssueNotified = true;
    }
    return [];
  }
}

function saveRecord(rows) {
  if (recordLoadIssue) throw new Error(recordLoadIssue);
  const result = normalizeRecords(rows);
  if (result.skipped) throw new Error('The record update contained invalid entries and was not saved.');
  localStorage.setItem(RECORD_KEY, JSON.stringify(result.records));
}

function renderRecord() {
  const rows = loadRecord();
  const metrics = recordMetrics(rows);

  $('#record-stats').innerHTML = `
    <div><b>${money(metrics.totalStaked)}</b><span>total staked</span></div>
    <div><b style="color:${metrics.profit >= 0 ? 'var(--good)' : 'var(--red-bright)'}">${metrics.profit >= 0 ? '+' : ''}${money(metrics.profit)}</b><span>${metrics.roi.toFixed(1)}% settled ROI</span></div>
    <div><b>${metrics.won} / ${metrics.settled}</b><span>won / settled</span></div>`;

  const notice = $('#record-notice');
  if (notice) {
    notice.textContent = recordLoadIssue;
    notice.hidden = !recordLoadIssue;
  }
  const actionsDisabled = Boolean(recordLoadIssue);
  $('#record-actions').querySelectorAll('button, input').forEach((control) => {
    control.disabled = actionsDisabled && control.id !== 'record-import-button' && control.id !== 'record-import';
  });

  $('#log-body').innerHTML = rows.length
    ? `<table class="log">
        <thead><tr><th>Slip</th><th class="num">Odds</th><th class="num">Stake</th><th>Status</th><th></th></tr></thead>
        <tbody>
          ${rows.map((r) => `<tr>
            <td>${escapeHtml(r.slip)}</td>
            <td class="num">${price(r.odds)}</td>
            <td class="num">${money(r.stake)}</td>
            <td><span class="pill ${r.status}">${r.status}</span></td>
            <td style="text-align:right">
              ${['won', 'lost', 'push'].map((s) => `<button class="mini" data-settle="${escapeHtml(r.id)}" data-status="${s}" aria-label="Set ${escapeHtml(r.slip)} as ${s}">${s}</button>`).join('')}
              <button class="mini" data-del="${escapeHtml(r.id)}" aria-label="Delete ${escapeHtml(r.slip)}">×</button>
            </td>
          </tr>`).join('')}
        </tbody>
      </table>`
    : '<p class="empty-state">No bets logged. Every settled bet here is one you can check later.</p>';
}

function addBet(event) {
  event.preventDefault();
  const slip = $('#log-slip').value.trim();
  const odds = Number($('#log-odds').value);
  const stake = Number($('#log-stake').value);
  if (!slip || slip.length > 500) return toast('Add a slip description up to 500 characters');
  if (!Number.isFinite(odds) || !(odds > 1) || odds > 1_000_000) return toast('Odds must be finite, above 1.00, and no greater than 1,000,000');
  if (!Number.isFinite(stake) || !(stake > 0) || stake > 1_000_000_000_000) return toast('Stake must be a positive, finite NGN amount');

  const rows = loadRecord();
  if (recordLoadIssue) return toast(recordLoadIssue);
  rows.unshift({ id: crypto.randomUUID(), slip, odds, stake, status: $('#log-status').value, date: new Date().toISOString() });
  try {
    saveRecord(rows);
  } catch (error) {
    return toast(error.message);
  }
  $('#log-slip').value = '';
  $('#log-odds').value = '';
  $('#log-stake').value = '';
  renderRecord();
  toast('Bet logged');
}

function settle(id, status) {
  if (!['won', 'lost', 'push'].includes(status)) return;
  try {
    saveRecord(loadRecord().map((r) => (r.id === id ? { ...r, status } : r)));
  } catch (error) {
    return toast(error.message);
  }
  renderRecord();
}

function downloadRecord() {
  const records = loadRecord();
  if (recordLoadIssue) return toast(recordLoadIssue);
  const payload = exportRecordPayload(records);
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `sport-analyst-record-${dateKey(new Date())}.json`;
  link.click();
  URL.revokeObjectURL(url);
  toast(`${records.length} record(s) exported`);
}

async function importRecord(file) {
  if (!file) return;
  if (file.size > 2_000_000) return toast('Backup files must be smaller than 2 MB');
  try {
    const imported = parseRecordExport(await file.text());
    const current = recordLoadIssue ? [] : loadRecord();
    const merged = mergeRecords(current, imported.records);
    localStorage.setItem(RECORD_KEY, JSON.stringify(merged.records));
    recordLoadIssue = '';
    recordIssueNotified = false;
    renderRecord();
    const newCount = merged.records.length - current.length;
    const skipped = imported.skipped + imported.records.length - newCount;
    toast(`${newCount} new record(s) imported; ${skipped} invalid or duplicate row(s) skipped`);
  } catch (error) {
    toast(error.message || 'The record backup could not be imported');
  }
}

/* ---------------------------------------------------------------- events */

function bind() {
  $('#league-chips').addEventListener('click', (event) => {
    const star = event.target.closest('[data-fav]');
    if (star) return toggleFavourite(star.dataset.fav);
    const chip = event.target.closest('[data-league]');
    if (!chip) return;
    state.league = chip.dataset.league;
    renderFeed();
  });

  $('#day-tabs').addEventListener('click', (event) => {
    const tab = event.target.closest('[data-day]');
    if (!tab) return;
    state.day = tab.dataset.day === 'today'
      ? dateKey(new Date())
      : tab.dataset.day === 'tomorrow'
        ? dateKey(new Date(Date.now() + 86400000))
        : dateKey(new Date());
    $$('#day-tabs .day-tab').forEach((row) => row.classList.toggle('active', row === tab));
    renderFeed();
  });

  $('#day-date').addEventListener('change', (event) => {
    if (!event.target.value) return;
    state.day = event.target.value;
    $$('#day-tabs .day-tab').forEach((row) => row.classList.remove('active'));
    renderFeed();
  });

  $('#split-run').addEventListener('click', async () => {
    const code = state.lastSlip?.resolved ? state.lastSlip.code : $('#slip-input').value.trim();
    if (!code) return toast('Paste or open a code first');
    const out = $('#trim-out');
    const button = $('#split-run');
    out.className = 'panel';
    out.hidden = false;
    out.innerHTML = '<div class="skeleton" style="height:120px"></div>';
    setBusy(button, true, 'Splitting…');
    try {
      const data = await api('/api/split', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, windowMinutes: Number($('#split-window').value) }),
      });
      out.innerHTML = `<p class="label" style="margin:0 0 10px">Split by kickoff · ${data.groups.length} slip(s)</p>${splitGroupsHtml(data)}<p class="booking-note">${escapeHtml(data.note || '')}</p>`;
    } catch (error) {
      out.className = 'panel empty-state';
      out.textContent = error.message;
    } finally {
      setBusy(button, false);
    }
  });

  $('#build-run').addEventListener('click', async () => {
    const target = Number($('#build-target').value);
    if (!(target > 1)) return toast('Give a target price above 1.00');
    const marketPreference = $('#build-market-preference').value;
    const out = $('#build-out');
    out.hidden = false;
    out.className = 'panel';
    out.innerHTML = '<div class="skeleton" style="height:140px"></div>';
    try {
      const data = await api('/api/build', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target, day: state.day, marketPreference }),
      });
      out.innerHTML = `
        <div class="report-head"><span class="tag src">market-aware build</span><span class="tag">${escapeHtml(data.day)}</span><span class="tag good">${data.picks.length} picks</span><span class="tag">${data.considered} fixtures considered</span></div>
        <div class="verdict"><b>${price(data.combined)}</b><span>${data.reachedTarget ? `combined odds · target ${data.target} reached` : `closest available combined odds · target ${data.target} not reached`}</span></div>
        <div class="legs">${data.picks.map((pick) => `<div class="leg"><span>${escapeHtml(pick.event)}<br /><span class="hint">${escapeHtml(pick.league)} · ${escapeHtml(pick.market || 'Match result')} · ${escapeHtml(pick.pick)}</span></span><span class="leg-price">${price(pick.price)}</span><span class="tag" title="${escapeHtml(pick.probabilityType || 'De-vigged probability from SportyBet prices')}">${pick.fair}%</span></div>`).join('')}</div>
        ${data.bookingCode ? `<div class="booking-result"><div><span class="booking-label">SportyBet booking code</span><strong class="booking-code">${escapeHtml(data.bookingCode.code)}</strong></div><div class="row"><button class="btn btn-ghost btn-sm" type="button" data-copy-code="${escapeHtml(data.bookingCode.code)}">Copy code</button><a class="btn btn-red btn-sm" href="${escapeHtml(data.bookingCode.url)}" target="_blank" rel="noopener noreferrer">Open on SportyBet ↗</a></div></div>` : ''}
        <p class="booking-note">${escapeHtml(data.bookingCodeMessage || 'SportyBet code was not created. Bet9ja, BetKing, GokaBet and 1xBet codes cannot be minted.')}</p>
        <p class="hint" style="margin-top:10px">${escapeHtml(data.note)}</p>`;
    } catch (error) {
      out.className = 'panel empty-state';
      out.textContent = `Build failed: ${error.message}`;
    }
  });

  $('#trim-run').addEventListener('click', async () => {
    const code = ($('#slip-input').value.trim() || $('#conversion-code').value.trim()).toUpperCase();
    const target = Number($('#trim-target').value);
    if (!code) return toast('Paste a SportyBet code or link first');
    if (!(target > 1)) return toast('Give a target price above 1.00');
    const out = $('#trim-out');
    out.className = 'panel';
    out.innerHTML = '<div class="skeleton" style="height:120px"></div>';
    try {
      const data = await api('/api/trim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, target }),
      });
      const swaps = data.swapped || [];
      out.innerHTML = `
        <div class="report-head"><span class="tag src">${escapeHtml(code)}</span><span class="tag">target ${target}</span><span class="tag good">${data.kept.length} legs</span>${swaps.length ? `<span class="tag">${swaps.length} swapped</span>` : ''}</div>
        <div class="verdict"><b>${price(data.combined)}</b><span>${data.reached === false ? `target ${target} not reached · ` : 'trimmed combined · '}${data.dropped} legs cut · ${swaps.length} options swapped</span></div>
        ${bookingCodeHtml(data.bookingCode)}
        <p class="booking-note">${escapeHtml(data.bookingCodeMessage || 'No new code was created.')}</p>
        <div class="legs">${data.kept.map((leg) => `<div class="leg${leg.swapped ? ' risk-ok' : ''}"><span>${escapeHtml(leg.event || '')}<br /><span class="hint">${escapeHtml(leg.market || '')} · ${escapeHtml(leg.selection || '')}</span>${leg.swapped ? `<span class="swap-from">was ${escapeHtml(leg.from.market || '')} · ${escapeHtml(leg.from.selection || '')} @ ${price(leg.from.odds)}</span>` : ''}</span><span class="leg-price">${price(leg.odds)}</span><span class="tag">${leg.implied}%</span></div>`).join('')}</div>
        ${swaps.length ? `<div class="swap-line"><b>Swapped, not cut.</b><div class="swap-list">${swaps.map((swap) => `<div class="swap-row"><span>${escapeHtml(swap.event || '')}</span><span class="swap-move"><s>${escapeHtml(swap.from.market || '')} · ${escapeHtml(swap.from.selection || '')} @ ${price(swap.from.odds)}</s><b>${escapeHtml(swap.to.market || '')} · ${escapeHtml(swap.to.selection || '')} @ ${price(swap.to.odds)}</b></span><span class="hint">${escapeHtml(swap.why || '')}</span></div>`).join('')}</div></div>` : ''}
        ${data.avoid.length ? `<div class="warn-line"><b>Cut.</b><span>${data.avoid.map((leg) => `${escapeHtml(leg.event || '')} · ${escapeHtml(leg.selection || '')} (${leg.implied}%)`).join(' · ')}</span></div>` : ''}
        <p class="hint" style="margin-top:10px">${escapeHtml(data.note)}</p>`;
    } catch (error) {
      out.className = 'panel empty-state';
      out.textContent = `Trim failed: ${error.message}`;
    }
  });

  $('#board').addEventListener('click', (event) => {
    const add = event.target.closest('[data-add]');
    if (add) return addToSlip(add.dataset.team, add.dataset.side, Number(add.dataset.price));
    const research = event.target.closest('[data-research]');
    if (research) return analyse({ sport: state.sport, eventId: research.dataset.research });
  });

  $('#report').addEventListener('click', (event) => {
    const research = event.target.closest('[data-research]');
    if (research) analyse({ sport: state.sport, eventId: research.dataset.research });
  });

  $('#research-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const query = $('#research-input').value.trim();
    analyse(query ? { sport: state.sport, query } : { sport: state.sport });
  });

  $('#slip-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const code = $('#slip-input').value.trim();
    if (!code) return toast('Paste a booking code first');
    runSlip(code);
  });

  $('#code-convert-form').addEventListener('submit', (event) => {
    event.preventDefault();
    runCodeConvert([]);
  });

  $('#conversion-code').addEventListener('input', () => { codeConvertSwaps = []; });

  $('#paste-code').addEventListener('click', async () => {
    try {
      $('#conversion-code').value = await navigator.clipboard.readText();
      $('#conversion-code').focus();
    } catch {
      toast('Clipboard access unavailable — paste the code into the field');
    }
  });

  $('#combine-run').addEventListener('click', runCombineCodes);

  $('#conversion-out').addEventListener('click', async (event) => {
    const swap = event.target.closest('[data-swap-leg]');
    if (swap) {
      const index = Number(swap.dataset.swapLeg);
      codeConvertSwaps = [
        ...codeConvertSwaps.filter((row) => Number(row.index) !== index),
        {
          index,
          eventId: swap.dataset.swapEventId || undefined,
          marketId: swap.dataset.swapMarketId,
          outcomeId: swap.dataset.swapOutcomeId,
          specifier: swap.dataset.swapSpecifier || null,
          market: swap.dataset.swapMarket,
          selection: swap.dataset.swapSelection,
          odds: Number(swap.dataset.swapOdds),
        },
      ];
      return runCodeConvert(codeConvertSwaps);
    }
    const button = event.target.closest('[data-copy-code]');
    if (!button) {
      if (event.target.closest('[data-confirm-combine]')) runCombineCodes(true);
      return;
    }
    try {
      await navigator.clipboard.writeText(button.dataset.copyCode);
      toast('Booking code copied');
    } catch {
      toast('Copy unavailable — select the code and copy it manually');
    }
  });

  $('#trim-out').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy-code]');
    if (!button) return;
    try {
      await navigator.clipboard.writeText(button.dataset.copyCode);
      toast('Booking code copied');
    } catch {
      toast('Copy unavailable — select the code and copy it manually');
    }
  });

  $('#ask-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const question = $('#ask-input').value.trim();
    if (!question) return toast('Type a question first');
    $('#ask-input').value = '';
    runAsk(question);
  });

  $('#ask-suggest').addEventListener('click', (event) => {
    const fill = event.target.closest('[data-fill]');
    if (fill) {
      // Code-based jobs need the user's code, so drop the template in the box
      // with the caret where the code goes instead of sending it half-empty.
      const input = $('#ask-input');
      const template = fill.dataset.fill;
      const gap = template.indexOf('  ');
      const caret = gap >= 0 ? gap + 1 : 0;
      input.value = template;
      input.focus();
      input.setSelectionRange(caret, caret);
      return;
    }
    const chip = event.target.closest('[data-q]');
    if (!chip) return;
    runAsk(chip.dataset.q);
  });

  $('#ask-sport').addEventListener('change', () => { state.askEvent = null; });

  $('#ask-new').addEventListener('click', clearAskThread);

  $('#ask-thread').addEventListener('click', async (event) => {
    const followUp = event.target.closest('[data-q]');
    if (followUp) {
      runAsk(followUp.dataset.q);
      return;
    }
    const button = event.target.closest('[data-copy-code]');
    if (!button) return;
    try {
      await navigator.clipboard.writeText(button.dataset.copyCode);
      toast('Booking code copied');
    } catch {
      toast('Copy unavailable — select the code and copy it manually');
    }
  });

  $('#lab-tabs').addEventListener('click', (event) => {
    const tab = event.target.closest('[data-tab]');
    if (tab) switchTab(tab.dataset.tab);
  });

  $('#audit-run').addEventListener('click', runAudit);
  $('#audit-clear').addEventListener('click', () => { $('#audit-input').value = ''; switchTab('audit'); });
  $('#convert-run').addEventListener('click', runConvert);
  $('#stake-run').addEventListener('click', runStake);

  $('#log-form').addEventListener('submit', addBet);
  $('#record-export').addEventListener('click', downloadRecord);
  $('#record-import-button').addEventListener('click', () => $('#record-import').click());
  $('#record-import').addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    importRecord(file).finally(() => { event.target.value = ''; });
  });
  $('#log-body').addEventListener('click', (event) => {
    const settleButton = event.target.closest('[data-settle]');
    if (settleButton) return settle(settleButton.dataset.settle, settleButton.dataset.status);
    const del = event.target.closest('[data-del]');
    if (del) {
      try {
        saveRecord(loadRecord().filter((r) => r.id !== del.dataset.del));
        renderRecord();
      } catch (error) {
        toast(error.message);
      }
    }
  });

  $('#nav').addEventListener('click', (event) => {
    const link = event.target.closest('a');
    if (!link) return;
    setActiveNav(link.getAttribute('href'));
  });

  $('#mobile-nav').addEventListener('click', (event) => {
    const link = event.target.closest('a');
    if (!link) return;
    setActiveNav(link.getAttribute('href'));
  });

  const sections = [
    ['ask', '#ask'],
    ['scan', '#scan'],
    ['build', '#build'],
    ['feed', '#build'],
    ['research', '#research'],
    ['record', '#record'],
  ].map(([id, navTarget]) => ({ element: document.getElementById(id), navTarget }));
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const section = sections.find((row) => row.element === entry.target);
      if (section) setActiveNav(section.navTarget);
    }
  }, { rootMargin: '-45% 0px -50% 0px' });
  sections.forEach(({ element }) => element && observer.observe(element));

  window.addEventListener('scroll', trackScroll, { passive: true });
  window.addEventListener('resize', trackScroll, { passive: true });
  trackScroll();
}

state.day = dateKey(new Date());
boot();
