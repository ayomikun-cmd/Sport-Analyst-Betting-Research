/* Sport Analyst — client */

import {
  exportRecordPayload,
  mergeRecords,
  normalizeRecords,
  parseRecordExport,
  recordMetrics,
} from './record-store.js';
import { askHistory, setBusy } from './ui-behavior.js';
import { oddsSnapshot } from './feed-state.js';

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
  loadedSport: null,
  feedError: '',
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
const STOP = new Set([
  'to',
  'win',
  'wins',
  'the',
  'fc',
  'vs',
  'v',
  'at',
  'and',
  'or',
  'over',
  'under',
  'match',
  'bet',
  'both',
  'teams',
  'score',
  'goals',
  'draw',
  'home',
  'away',
]);

/* ------------------------------------------------------------- formatting */

const money = (n) => `₦${Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`;
const pct = (n) => `${(Number(n) * 100).toFixed(1)}%`;
const price = (n) => (Number.isFinite(Number(n)) ? Number(n).toFixed(2) : '—');
const escapeHtml = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

function initials(name) {
  const words = String(name || '')
    .replace(/[^A-Za-z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 3).toUpperCase();
  return words
    .slice(0, 3)
    .map((w) => w[0])
    .join('')
    .toUpperCase();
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
    const askStatus = $('#ask-ai-status');
    if (askStatus) {
      askStatus.hidden = Boolean(health.ai);
      askStatus.textContent = health.ai
        ? ''
        : 'AI chat is offline: ANTHROPIC_API_KEY is not configured on the server. Slip building still uses bookmaker data; AI discussion and research need that key.';
    }
    renderChips();
  } catch {
    setStatus('down', 'offline');
  }
  loadFeed(state.sport);
  renderRecord();
  bind();
  observeReveals();
  setInterval(refreshOddsSnapshots, 60_000);
}

function setStatus(kind, text) {
  const el = $('#status');
  if (!el) return;
  el.className = `status ${kind}`;
  $('#status-text').textContent = text;
}

function refreshOddsSnapshots() {
  for (const element of $$('[data-odds-snapshot]')) {
    const snapshot = oddsSnapshot(element.dataset.oddsSnapshot);
    element.textContent = snapshot.text;
    element.classList.toggle('stale', snapshot.stale);
    element.classList.toggle('fresh', snapshot.state === 'current');
    element.setAttribute('aria-label', snapshot.text);
  }
}

function renderChips() {
  const favourites = loadFavourites();
  // Hide a league chip until the feed has a priced fixture for it, so choosing
  // it can never land on an empty board.
  const active = state.events && state.events.length ? new Set(state.events.map((event) => event.league)) : null;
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
  if (!revealObserver)
    revealObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add('in');
          revealObserver.unobserve(entry.target);
        }
      },
      { rootMargin: '0px 0px -10% 0px', threshold: 0.06 },
    );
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
  const hasPreviousSnapshot = state.loadedSport === sport && state.events.length > 0;
  state.feedError = '';
  board.setAttribute('aria-busy', 'true');
  $('#feed-meta').setAttribute('aria-busy', 'true');
  $('#feed-count').textContent = hasPreviousSnapshot
    ? 'refreshing prices · showing the previous snapshot'
    : 'loading fixtures…';
  if (!hasPreviousSnapshot) {
    board.innerHTML =
      '<div class="skeleton" style="height:200px"></div><div class="skeleton" style="height:200px"></div>';
  }

  try {
    const data = await api(`/api/odds?sport=${encodeURIComponent(sport)}&limit=24`);
    if (!Array.isArray(data.events)) throw new Error('The feed returned an unreadable fixture list.');
    state.events = data.events;
    state.loadedSport = sport;
    state.updated = data.updated || null;
    state.feedError = '';
    renderFeed();
  } catch (error) {
    state.feedError = error.message;
    if (hasPreviousSnapshot) {
      renderFeed();
    } else {
      $('#feed-count').textContent = 'feed unavailable';
      $('#feed-snapshot').dataset.oddsSnapshot = '';
      board.innerHTML = `<div class="panel empty-state" role="alert">Could not load prices: ${escapeHtml(error.message)} <button class="btn btn-ghost btn-sm" type="button" data-retry-feed>Retry</button></div>`;
      refreshOddsSnapshots();
    }
  } finally {
    board.setAttribute('aria-busy', 'false');
    $('#feed-meta').setAttribute('aria-busy', 'false');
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

  const label =
    wanted === dateKey(new Date())
      ? 'today'
      : wanted === dateKey(new Date(Date.now() + 86400000))
        ? 'tomorrow'
        : wanted;
  const leagueLabel = state.league === 'all' ? 'all leagues' : labelFor(state.league);
  $('#feed-count').textContent = `${list.length} fixtures · ${label} · ${leagueLabel}`;
  $('#feed-snapshot').dataset.oddsSnapshot = state.updated || '';
  const retry = state.feedError
    ? `<div class="panel feed-alert" role="status">Refresh failed: ${escapeHtml(state.feedError)} <button class="btn btn-ghost btn-sm" type="button" data-retry-feed>Retry</button></div>`
    : '';
  const content = list.length
    ? list.map(fixtureCard).join('')
    : '<div class="panel empty-state">No fixtures on this day for this filter. Pick another day or All leagues.</div>';
  $('#board').innerHTML = `${retry}${content}`;
  refreshOddsSnapshots();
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

  const odds = sides
    .map((side) => {
      const team = side === 'home' ? event.home.name : side === 'away' ? event.away.name : 'Draw';
      const pick = market ? market.best[side] : null;
      if (!pick) {
        return `<div class="odd missing"><span class="odd-label">${side === 'draw' ? 'X' : side === 'home' ? '1' : '2'}</span><span class="odd-price">—</span><span class="odd-fair">no price</span></div>`;
      }
      const fair = market.consensus[side];
      const highlight = !single && pick.price === Math.max(...sides.map((s) => market.best[s]?.price || 0));
      return `<button class="odd${highlight ? ' best' : ''}" title="Bookmaker price; percentage is de-vigged market probability, not a forecast" data-add="1" data-team="${escapeHtml(team)}" data-side="${side}" data-price="${pick.price}">
      <span class="odd-label">${side === 'home' ? '1' : side === 'draw' ? 'X' : '2'}</span>
      <span class="odd-price">${price(pick.price)}</span>
      <span class="odd-fair">${pct(fair)} market</span>
    </button>`;
    })
    .join('');
  const snapshot = event.oddsUpdated || state.updated || '';

  return `<article class="fx" data-reveal style="--i:${index}">
    <div class="fx-top">
      <span class="fx-league">${escapeHtml(event.leagueLabel)}</span>
      ${event.live ? '<span class="tag warn">live</span>' : ''}
      <span class="fx-time${isSoon(event.start) ? ' soon' : ''}">${escapeHtml(kickoff(event.start))}</span>
    </div>
    <div class="fx-teams">${teamRow(event.home)}${teamRow(event.away)}</div>
    <div class="odds" style="grid-template-columns:repeat(${sides.length},1fr)">${odds}</div>
    <p class="odds-snapshot" data-odds-snapshot="${escapeHtml(snapshot)}"></p>
    <div class="fx-foot">
      <span class="tag src">${event.source === 'sportybet' ? 'SportyBet' : event.source === 'oddsapi' ? 'OddsAPI' : 'ESPN'}</span>
      <span class="tag${single ? ' warn' : ' good'}">${single ? 'single book · no line-shop' : `${event.books.length} books`}</span>
      <button class="btn btn-sm fx-research" data-ask-event="${escapeHtml(event.id)}">Ask about this match</button>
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
  const dots = (seq) =>
    String(seq || '')
      .split('')
      .map((r) => `<span class="fd ${r.toLowerCase()}">${r}</span>`)
      .join('');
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
    <p class="hint" style="margin-top:10px">${
      h2h.matches
        ? `Head-to-head: ${h2h.averageTotal.toFixed(1)} corners per meeting (${h2h.averageHome.toFixed(1)} home, ${h2h.averageAway.toFixed(1)} away) across ${h2h.matches} match${h2h.matches > 1 ? 'es' : ''}.`
        : 'Head-to-head: no completed meeting with corner data.'
    }</p>
  </div>`;
}

function renderReport(data) {
  const { event, ai, aiError, context, sources, notes } = data;
  const market = event.market;
  const sides = event.hasDraw ? ['home', 'draw', 'away'] : ['home', 'away'];
  const sideName = (side) => (side === 'home' ? event.home.name : side === 'away' ? event.away.name : 'Draw');
  const single = !market || market.lineShop === false;
  const snapshot = event.oddsUpdated || '';

  const priceRows = market
    ? `<ul class="res-list">${sides.map((side) => `<li><span>${escapeHtml(sideName(side))}</span><b>${price(market.best[side]?.price)} · ${pct(market.consensus[side])}</b></li>`).join('')}</ul>
       <p class="hint" style="margin-top:10px">Prices and de-vigged market probabilities; not independent forecasts. Margin ${(market.averageMargin * 100).toFixed(1)}%.</p>
       <p class="odds-snapshot" data-odds-snapshot="${escapeHtml(snapshot)}"></p>`
    : '<p class="hint">No prices published for this fixture yet.</p>';

  const aiHtml = ai
    ? `<div class="confidence" style="margin-top:20px">
        <span class="label" style="margin:0">narrative confidence · not a win probability</span>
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
  refreshOddsSnapshots();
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
    rememberCode(code);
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
    ${
      data.best
        ? `<div class="ctx" style="margin-top:12px"><h4>Strongest option on this slip</h4>
      <p style="margin:0;font-size:13.5px"><strong>${escapeHtml(data.best.name)}</strong> in ${escapeHtml(data.best.event || 'the fixture')} at ${price(data.best.price)} · fair ${pct(data.best.fair)}.</p></div>`
        : ''
    }
    <div class="slip-legs">
      ${data.legs
        .map((leg) => {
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
          ${(leg.flags || []).length ? `<ul class="slip-flags">${leg.flags.map((flag) => `<li class="${flag.level}">${escapeHtml(flag.text)}</li>`).join('')}</ul>` : leg.analysed ? `<p class="hint">${escapeHtml(leg.read || 'Nothing in the feed works against this pick.')}</p>` : `<p class="hint">${escapeHtml(leg.marketGuide ? `${leg.marketGuide.meaning}${leg.marketGuide.when ? ` ${leg.marketGuide.when}` : ''}` : leg.skipped ? `Skipped: ${leg.skipped}` : 'No feed research for this fixture — only the book price is known.')}</p>`}
          ${leg.alternative ? `<p class="hint">Market leans <strong>${escapeHtml(leg.alternative.name)}</strong> at ${price(leg.alternative.price)} (fair ${pct(leg.alternative.fair)}).</p>` : ''}
        </div>`;
        })
        .join('')}
    </div>
    ${
      data.ai
        ? `<div class="ctx" style="margin-top:14px"><h4>The read</h4>
      <p style="margin:0;font-size:13.5px">${escapeHtml(data.ai.summary || '')}</p>
      ${(data.ai.avoid || []).length ? `<p class="hint" style="margin-top:8px">Cut: ${data.ai.avoid.map((name) => escapeHtml(name)).join(', ')}</p>` : ''}
      ${(data.ai.marketReads || []).length ? `<div style="margin-top:8px">${data.ai.marketReads.map((row) => `<p class="hint" style="margin:0 0 4px"><strong>${escapeHtml(row.market || '')}</strong> · ${Number(row.legs) || 0} leg(s) · ${escapeHtml(row.research || '')}<br />${escapeHtml(row['what it needs'] || '')}${row.verdict ? ` — ${escapeHtml(row.verdict)}` : ''}</p>`).join('')}</div>` : ''}
      ${data.ai.bestOption ? `<p class="hint">Safer pick: <strong>${escapeHtml(data.ai.bestOption.pick || '')}</strong> in ${escapeHtml(data.ai.bestOption.event || '')} — ${escapeHtml(data.ai.bestOption.why || '')}</p>` : ''}
    </div>`
        : ''
    }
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
  return status === 'carried' ? '<span class="tag good">Carried</span>' : '<span class="tag warn">Skipped</span>';
}

/** One row of the conversion report: the source pick, what it became on
 * SportyBet, and why anything that did not move stayed behind. */
function conversionLegRow(leg, skippedLeg = null) {
  const converted = leg.status === 'carried' ? leg.carriedAs : null;
  // Alternatives and the fixture id live on the skipped report, not on perLeg.
  const alternatives = skippedLeg?.alternatives || leg.alternatives || [];
  const eventId = skippedLeg?.eventId || leg.eventId || '';
  const sourcePick = `${leg.market || 'Market'} · ${leg.selection || 'pick'}${leg.odds == null ? '' : ` · ${price(leg.odds)}`}`;
  const renamed = converted && leg.mappedEvent && leg.mappedEvent !== leg.event ? ` on ${leg.mappedEvent}` : '';
  const detail = converted
    ? `<span class="hint">→ ${escapeHtml(`${converted.market || leg.market || 'Market'} · ${converted.selection || leg.selection || 'pick'}${renamed}`)}</span>`
    : `<span class="hint">${escapeHtml(leg.reason || 'No SportyBet equivalent was found for this leg.')}</span>`;
  const swaps =
    !converted && alternatives.length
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
    ${
      data.skipped?.length
        ? `<div class="warn-line"><b>${data.skipped.length} leg${data.skipped.length === 1 ? '' : 's'} not carried</b><span>${data.partial ? 'The new code is short of the source slip. Pick a swap to rebuild with that leg.' : ''}</span></div>
    <div class="legs">${data.skipped.map((leg) => `<div class="leg"><span>${escapeHtml(leg.event || 'Leg')}<br /><span class="hint">${escapeHtml(leg.market || 'Market')} · ${escapeHtml(leg.selection || 'pick')}</span><span class="hint">${escapeHtml(leg.reason || '')}</span>${(leg.alternatives || []).length ? `<span class="row" style="margin-top:8px;flex-wrap:wrap;gap:6px">${leg.alternatives.map((alt) => `<button class="btn btn-ghost btn-sm" type="button" title="${escapeHtml(alt.reason || '')}" data-swap-leg="${leg.index}" data-swap-event-id="${escapeHtml(leg.eventId || '')}" data-swap-market-id="${escapeHtml(alt.marketId || '')}" data-swap-outcome-id="${escapeHtml(alt.outcomeId || '')}" data-swap-specifier="${escapeHtml(alt.specifier ?? '')}" data-swap-market="${escapeHtml(alt.market || '')}" data-swap-selection="${escapeHtml(alt.selection || '')}" data-swap-odds="${alt.odds}">${escapeHtml(alt.selection || '')} · ${price(alt.odds)}</button>`).join('')}</span>` : ''}</span><span class="leg-price">—</span></div>`).join('')}</div>`
        : ''
    }`;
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
  rememberCode(code);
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
    renderConversionResult(
      {
        ...data,
        note: data.note || data.error,
        supportMessage:
          'SportyBet and Bet9ja source slips are supported. BetKing, GokaBet and 1xBet codes cannot yet be read or minted.',
      },
      `${data.sourceBook} → ${data.targetBook}`,
    );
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
  const codes = $('#combine-codes')
    .value.split(/\r?\n/)
    .map((code) => code.trim())
    .filter(Boolean);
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
    renderConversionResult(
      {
        ...data,
        legs: data.legs.length,
        legsList: data.legs,
        supportMessage: data.preview
          ? 'No code exists yet. Confirm only if the listed legs and exclusions are correct.'
          : 'Only SportyBet source slips can be combined into a native code right now.',
      },
      'Combined SportyBet slip',
    );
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

// The last code read, trimmed or converted, so Ask understands "this slip".
const LAST_CODE_KEY = 'sa.lastCode';
function rememberCode(code) {
  const clean = String(code || '')
    .trim()
    .toUpperCase();
  if (!/^[A-Z0-9-]{4,24}$/.test(clean)) return;
  try {
    localStorage.setItem(LAST_CODE_KEY, clean);
  } catch {
    /* storage off */
  }
}
function recallCode() {
  try {
    return localStorage.getItem(LAST_CODE_KEY) || '';
  } catch {
    return '';
  }
}

const ASK_EXAMPLES = [
  'build a game from Friday to Sunday with about 200 odds',
  'trim this slip below 20 odds',
  'give me 50 odds soccer today',
  'convert MAG1NM to SportyBet',
  'which football games today have corner data?',
  'trim MAG1NM to 10 odds',
  'split this slip by kickoff time',
  "is there value in Arsenal's next game?",
];
function rotateAskPlaceholder() {
  const input = $('#ask-input');
  if (!input) return;
  let index = 0;
  const show = () => {
    input.placeholder = `Ask anything… try "${ASK_EXAMPLES[index % ASK_EXAMPLES.length]}"`;
    index += 1;
  };
  show();
  setInterval(() => {
    if (document.activeElement !== input && !input.value) show();
  }, 4000);
}

function splitGroupsHtml(split) {
  if (!split?.groups?.length) return '';
  const when = (group) =>
    group.from
      ? new Date(group.from).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) +
        (group.to && group.to !== group.from
          ? `–${new Date(group.to).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
          : '')
      : 'Kickoff unknown';
  const groups = split.groups
    .map(
      (group) => `<div class="split-group">
      <div class="split-head"><b>${escapeHtml(when(group))}</b><span>${group.legs.length} legs · ${price(group.combined)}</span></div>
      <ul class="res-list">${group.legs.map((leg) => `<li><span>${escapeHtml(leg.event || '')} · ${escapeHtml(leg.selection || '')}</span><b>${price(leg.odds)}</b></li>`).join('')}</ul>
      ${bookingCodeHtml(group.bookingCode)}
      ${group.error ? `<p class="booking-note">${escapeHtml(group.error)}</p>` : ''}
    </div>`,
    )
    .join('');
  const started = split.started?.length
    ? `<div class="warn-line"><b>Started, left out</b><span>${split.started.map(escapeHtml).join(' · ')}</span></div>`
    : '';
  return groups + started;
}

function renderAskThread() {
  const thread = $('#ask-thread');
  thread.innerHTML = state.askMessages
    .map((message) => {
      const role = message.role === 'user' ? 'user' : 'assistant';
      const label = role === 'user' ? 'you' : 'analyst';
      const build = message.build;
      const trim = message.trim;
      const buildHtml = build
        ? `
      <div class="report-head"><span class="tag src">market-aware build</span><span class="tag">${escapeHtml(build.startDay && build.endDay ? `${build.startDay} – ${build.endDay}` : build.day || 'upcoming')}</span><span class="tag good">${build.picks?.length || 0} picks</span><span class="tag">target ${price(build.target)}</span></div>
      <div class="verdict"><b>${price(build.combined)}</b><span>combined odds · ${build.reachedTarget ? 'target met' : 'target not reached'} · ${build.considered || 0} options checked</span></div>
      ${build.picks?.length ? `<div class="legs">${build.picks.map((pick) => `<div class="leg"><span>${escapeHtml(pick.event)}<br /><span class="hint">${escapeHtml(pick.league)} · ${escapeHtml(pick.market || 'Market')} · ${escapeHtml(pick.pick)}</span></span><span class="leg-price">${price(pick.price)}<small class="odds-snapshot" data-odds-snapshot="${escapeHtml(pick.oddsUpdated || '')}"></small></span><span class="tag" title="${escapeHtml(pick.probabilityType || 'Bookmaker-derived probability')}">${pick.fair}% market</span></div>`).join('')}</div>` : ''}
      ${build.bookingCode ? `<div class="booking-result"><div><span class="booking-label">Verified SportyBet booking code</span><strong class="booking-code">${escapeHtml(build.bookingCode.code)}</strong></div><div class="row"><button class="btn btn-ghost btn-sm" type="button" data-copy-code="${escapeHtml(build.bookingCode.code)}">Copy code</button><a class="btn btn-red btn-sm" href="${escapeHtml(build.bookingCode.url)}" target="_blank" rel="noopener noreferrer">Open on SportyBet ↗</a></div></div>` : ''}
      ${build.bookingCodeMessage ? `<p class="booking-note">${escapeHtml(build.bookingCodeMessage)}</p>` : ''}
      ${build.note ? `<p class="hint">${escapeHtml(build.note)}</p>` : ''}`
        : '';
      const trimHtml = trim
        ? `
      <div class="verdict"><b>${price(trim.combined)}</b><span>combined odds · ${trim.cap ? `limit ${price(trim.target)} ${trim.reached ? 'kept' : 'not possible'}` : `target ${price(trim.target)} ${trim.reached ? 'met' : 'not reached'}`} · ${trim.kept.length} legs kept</span></div>
      ${bookingCodeHtml(trim.bookingCode)}
      ${!trim.bookingCode && trim.bookingCodeMessage ? `<p class="booking-note">${escapeHtml(trim.bookingCodeMessage)}</p>` : ''}
      <div class="legs">${trim.kept.map((leg) => `<div class="leg${leg.swapped ? ' risk-ok' : ''}"><span>${escapeHtml(leg.event || '')}<br /><span class="hint">${escapeHtml(leg.market || 'Market')} · ${escapeHtml(leg.selection || 'pick')}</span>${leg.swapped ? `<span class="swap-from">was ${escapeHtml(leg.from.market || '')} · ${escapeHtml(leg.from.selection || '')} @ ${price(leg.from.odds)}</span>` : ''}</span><span class="leg-price">${price(leg.odds)}</span><span class="tag">${leg.implied}%</span></div>`).join('')}</div>
      ${trim.note ? `<p class="hint">${escapeHtml(trim.note)}</p>` : ''}`
        : '';
      const splitHtml = splitGroupsHtml(message.split);
      return `<article class="ask-message ${role}"><span class="who">${label}</span>${escapeHtml(message.content)}${buildHtml}${trimHtml}${splitHtml}</article>`;
    })
    .join('');
  thread.scrollTop = thread.scrollHeight;
  refreshOddsSnapshots();
}

function askRequestBody(question) {
  const history = askHistory(state.askMessages);
  const payload = {
    question,
    sport: $('#ask-sport').value,
    day: state.day,
    eventId: state.askEvent?.id,
    lastCode: recallCode(),
    history,
  };
  let body = JSON.stringify(payload);
  while (body.length > ASK_REQUEST_BODY_BUDGET && payload.history.length) {
    payload.history.shift();
    body = JSON.stringify(payload);
  }
  return body;
}

async function runAsk(question, context = {}) {
  const requestId = ++latestAskRequest;
  const askQuestion = String(question || '').slice(0, 400);
  if (context.eventId) state.askEvent = { id: context.eventId, name: context.eventName || '' };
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
    if (data.code) rememberCode(data.code);
    if (data.event) state.askEvent = { id: data.event.id, name: data.event.name };
    if (data.convert) {
      $('#conversion-code').value = data.convert.code;
      if ($('#conversion-target')) $('#conversion-target').value = data.convert.target;
      if (data.convert.run) runCodeConvert([]);
    }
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
  out.textContent =
    name === 'audit'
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
    const cut =
      worst && worst.edge < -0.06 && legs.length > 1 ? { leg: worst, combined: data.combined / worst.odds } : null;

    out.innerHTML = `
      <div class="verdict"><b>${price(data.combined)}</b><span>combined · implied ${pct(data.impliedProb)}</span></div>
      <div class="stat-row" style="margin:12px 0 4px">
        <div><b>${legs.length}</b><span>legs</span></div>
        <div><b>${priced.length}</b><span>priced</span></div>
        <div><b>${data.errors.length}</b><span>ignored</span></div>
      </div>
      ${legs.some((l) => l.match && !l.lineShop) ? '<div class="warn-line"><b>No line-shop.</b><span>Some legs sit in a market with one price only, so there is no second price to compare and no edge is shown.</span></div>' : ''}
      <div class="legs">
        ${legs
          .map(
            (leg) => `<div class="leg ${leg.risk.level}">
          <span>${escapeHtml(leg.selection)}</span>
          <span class="leg-price">${price(leg.odds)}</span>
          <span class="tag${leg.match && !leg.lineShop ? ' warn' : ''}">${leg.edge === null ? (leg.match ? 'single book' : 'unpriced') : `${(leg.edge * 100).toFixed(1)}%`}</span>
          <span class="leg-note">${escapeHtml(
            leg.match
              ? `${leg.match.event.home.name} v ${leg.match.event.away.name} · ${leg.lineShop ? leg.risk.note : 'one price only, so no edge can be measured.'}`
              : leg.risk.note,
          )}</span>
        </div>`,
          )
          .join('')}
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
    out.innerHTML =
      '<p class="empty-state">Enter a probability between 1 and 99, a price above 1.00 and a bankroll.</p>';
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
    <p class="hint" style="margin-top:10px">${
      ev <= 0
        ? 'At your own probability this price is negative value. The maths says pass.'
        : 'Kelly assumes your probability is right — the number most likely to be wrong. Cap the stake.'
    }</p>`;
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
  $('#record-actions')
    .querySelectorAll('button, input')
    .forEach((control) => {
      control.disabled = actionsDisabled && control.id !== 'record-import-button' && control.id !== 'record-import';
    });

  $('#log-body').innerHTML = rows.length
    ? `<div class="table-scroll"><table class="log">
        <thead><tr><th>Slip</th><th class="num">Odds</th><th class="num">Stake</th><th>Status</th><th></th></tr></thead>
        <tbody>
          ${rows
            .map(
              (r) => `<tr>
            <td>${escapeHtml(r.slip)}${r.code ? `<br /><span class="hint">${escapeHtml(r.code)}</span>` : ''}</td>
            <td class="num">${price(r.odds)}</td>
            <td class="num">${money(r.stake)}</td>
            <td><span class="pill ${r.status}">${r.status}</span></td>
            <td style="text-align:right">
              ${r.code && r.status === 'open' ? `<button class="mini" data-check="${escapeHtml(r.id)}" aria-label="Check ${escapeHtml(r.slip)} result on SportyBet">check</button>` : ''}
              ${['won', 'lost', 'push'].map((s) => `<button class="mini" data-settle="${escapeHtml(r.id)}" data-status="${s}" aria-label="Set ${escapeHtml(r.slip)} as ${s}">${s}</button>`).join('')}
              <button class="mini" data-del="${escapeHtml(r.id)}" aria-label="Delete ${escapeHtml(r.slip)}">×</button>
            </td>
          </tr>`,
            )
            .join('')}
        </tbody>
      </table></div>`
    : '<p class="empty-state">No bets logged. Every settled bet here is one you can check later.</p>';
}

function addBet(event) {
  event.preventDefault();
  const slip = $('#log-slip').value.trim();
  const odds = Number($('#log-odds').value);
  const stake = Number($('#log-stake').value);
  if (!slip || slip.length > 500) return toast('Add a slip description up to 500 characters');
  if (!Number.isFinite(odds) || !(odds > 1) || odds > 1_000_000)
    return toast('Odds must be finite, above 1.00, and no greater than 1,000,000');
  if (!Number.isFinite(stake) || !(stake > 0) || stake > 1_000_000_000_000)
    return toast('Stake must be a positive, finite NGN amount');

  const rows = loadRecord();
  if (recordLoadIssue) return toast(recordLoadIssue);
  const rawCode = $('#log-code')?.value.trim() || '';
  const code = rawCode ? (rawCode.match(/shareCode=([A-Za-z0-9-]+)/i)?.[1] || rawCode).toUpperCase() : '';
  if (code && !/^[A-Z0-9-]{4,24}$/.test(code)) return toast('That booking code does not look right');
  rows.unshift({
    id: crypto.randomUUID(),
    slip,
    odds,
    stake,
    status: $('#log-status').value,
    date: new Date().toISOString(),
    ...(code ? { code } : {}),
  });
  try {
    saveRecord(rows);
  } catch (error) {
    return toast(error.message);
  }
  $('#log-slip').value = '';
  if ($('#log-code')) $('#log-code').value = '';
  $('#log-odds').value = '';
  $('#log-stake').value = '';
  renderRecord();
  toast('Bet logged');
}

// Settles open bets from the results SportyBet reports on their codes.
async function checkResults(ids = null) {
  const rows = loadRecord();
  if (recordLoadIssue) return toast(recordLoadIssue);
  const due = rows.filter((r) => r.code && r.status === 'open' && (!ids || ids.includes(r.id)));
  if (!due.length) return toast('No open bets with a SportyBet code to check');
  const updates = new Map();
  const notes = [];
  for (const row of due) {
    try {
      const data = await api('/api/settle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: row.code }),
      });
      if (['won', 'lost', 'push'].includes(data.status)) {
        // Void legs pay at 1.00, so a winner with voids pays the reduced odds.
        const odds = data.status === 'won' && data.voids && data.settledOdds > 1 ? data.settledOdds : row.odds;
        updates.set(row.id, { status: data.status, odds });
        notes.push(`${row.code}: ${data.status}${odds !== row.odds ? ` at ${price(odds)} (void legs)` : ''}`);
      } else if (data.status === 'manual') {
        notes.push(`${row.code}: a half-won or half-lost leg, settle by hand`);
      } else {
        notes.push(`${row.code}: ${data.pending} leg(s) still to play`);
      }
    } catch (error) {
      notes.push(`${row.code}: ${error.message}`);
    }
  }
  if (updates.size) {
    try {
      saveRecord(loadRecord().map((r) => (updates.has(r.id) ? { ...r, ...updates.get(r.id) } : r)));
    } catch (error) {
      return toast(error.message);
    }
    renderRecord();
  }
  toast(notes.join(' · '));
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
    state.day =
      tab.dataset.day === 'today'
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
      rememberCode(code);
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
        <div class="legs">${data.picks.map((pick) => `<div class="leg"><span>${escapeHtml(pick.event)}<br /><span class="hint">${escapeHtml(pick.league)} · ${escapeHtml(pick.market || 'Match result')} · ${escapeHtml(pick.pick)}</span></span><span class="leg-price">${price(pick.price)}<small class="odds-snapshot" data-odds-snapshot="${escapeHtml(pick.oddsUpdated || '')}"></small></span><span class="tag" title="${escapeHtml(pick.probabilityType || 'De-vigged probability from SportyBet prices')}">${pick.fair}% market</span></div>`).join('')}</div>
        ${data.bookingCode ? `<div class="booking-result"><div><span class="booking-label">SportyBet booking code</span><strong class="booking-code">${escapeHtml(data.bookingCode.code)}</strong></div><div class="row"><button class="btn btn-ghost btn-sm" type="button" data-copy-code="${escapeHtml(data.bookingCode.code)}">Copy code</button><a class="btn btn-red btn-sm" href="${escapeHtml(data.bookingCode.url)}" target="_blank" rel="noopener noreferrer">Open on SportyBet ↗</a></div></div>` : ''}
        <p class="booking-note">${escapeHtml(data.bookingCodeMessage || 'SportyBet code was not created. Bet9ja, BetKing, GokaBet and 1xBet codes cannot be minted.')}</p>
        <p class="hint" style="margin-top:10px">${escapeHtml(data.note)}</p>`;
      refreshOddsSnapshots();
    } catch (error) {
      out.className = 'panel empty-state';
      out.textContent = `Build failed: ${error.message}`;
    }
  });

  $('#trim-run').addEventListener('click', async () => {
    const code = ($('#slip-input').value.trim() || $('#conversion-code').value.trim()).toUpperCase();
    const target = Number($('#trim-target').value);
    const cap = $('#trim-mode')?.value === 'cap';
    if (!code) return toast('Paste a SportyBet code or link first');
    if (!(target > 1)) return toast('Give a target price above 1.00');
    rememberCode(code);
    const out = $('#trim-out');
    out.className = 'panel';
    out.innerHTML = '<div class="skeleton" style="height:120px"></div>';
    try {
      const data = await api('/api/trim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, target, cap }),
      });
      const swaps = data.swapped || [];
      const goal = cap ? `at most ${target}` : `target ${target}`;
      out.innerHTML = `
        <div class="report-head"><span class="tag src">${escapeHtml(code)}</span><span class="tag">${goal}</span><span class="tag good">${data.kept.length} legs</span>${swaps.length ? `<span class="tag">${swaps.length} swapped</span>` : ''}</div>
        <div class="verdict"><b>${price(data.combined)}</b><span>${!data.kept.length ? 'no leg fits · ' : data.reached === false ? `${goal} not reached · ` : 'trimmed combined · '}${data.dropped} legs cut · ${swaps.length} options swapped</span></div>
        ${bookingCodeHtml(data.bookingCode)}
        <p class="booking-note">${escapeHtml(data.bookingCodeMessage || 'No new code was created.')}</p>
        <div class="legs">${data.kept.map((leg) => `<div class="leg${leg.swapped ? ' risk-ok' : ''}"><span>${escapeHtml(leg.event || '')}<br /><span class="hint">${escapeHtml(leg.market || '')} · ${escapeHtml(leg.selection || '')}</span>${leg.swapped ? `<span class="swap-from">was ${escapeHtml(leg.from.market || '')} · ${escapeHtml(leg.from.selection || '')} @ ${price(leg.from.odds)}</span>` : ''}</span><span class="leg-price">${price(leg.odds)}</span><span class="tag">${leg.implied}%</span></div>`).join('')}</div>
        ${swaps.length ? `<div class="swap-line"><b>Swapped, not cut.</b><div class="swap-list">${swaps.map((swap) => `<div class="swap-row"><span>${escapeHtml(swap.event || '')}</span><span class="swap-move"><s>${escapeHtml(swap.from.market || '')} · ${escapeHtml(swap.from.selection || '')} @ ${price(swap.from.odds)}</s><b>${escapeHtml(swap.to.market || '')} · ${escapeHtml(swap.to.selection || '')} @ ${price(swap.to.odds)}</b></span><span class="hint">${escapeHtml(swap.why || '')}</span></div>`).join('')}</div></div>` : ''}
        ${data.started?.length ? `<div class="warn-line"><b>Already kicked off, left out.</b><span>${data.started.map(escapeHtml).join(' · ')}</span></div>` : ''}
        ${data.avoid.length ? `<div class="warn-line"><b>Cut.</b><span>${data.avoid.map((leg) => `${escapeHtml(leg.event || '')} · ${escapeHtml(leg.selection || '')} (${leg.implied}%)`).join(' · ')}</span></div>` : ''}
        <p class="hint" style="margin-top:10px">${escapeHtml(data.note)}</p>`;
    } catch (error) {
      out.className = 'panel empty-state';
      out.textContent = `Trim failed: ${error.message}`;
    }
  });

  $('#board').addEventListener('click', (event) => {
    const retry = event.target.closest('[data-retry-feed]');
    if (retry) return loadFeed(state.sport);
    const add = event.target.closest('[data-add]');
    if (add) return addToSlip(add.dataset.team, add.dataset.side, Number(add.dataset.price));
    const askAboutEvent = event.target.closest('[data-ask-event]');
    if (askAboutEvent) {
      const fixture = state.events.find((row) => row.id === askAboutEvent.dataset.askEvent);
      $('#ask').scrollIntoView({ behavior: 'smooth', block: 'start' });
      return runAsk('Research the selected match: price, recent form, head-to-head, corners, and what is missing.', {
        eventId: askAboutEvent.dataset.askEvent,
        eventName: fixture?.name || '',
      });
    }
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

  $('#conversion-code').addEventListener('input', () => {
    codeConvertSwaps = [];
  });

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

  rotateAskPlaceholder();
  $('#ask-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const question = $('#ask-input').value.trim();
    if (!question) return toast('Type a question first');
    $('#ask-input').value = '';
    runAsk(question);
  });

  $('#ask-suggest').addEventListener('click', (event) => {
    const chip = event.target.closest('[data-q]');
    if (!chip) return;
    $('#ask-input').value = chip.dataset.q;
    runAsk(chip.dataset.q);
  });

  $('#ask-sport').addEventListener('change', () => {
    state.askEvent = null;
  });

  $('#ask-thread').addEventListener('click', async (event) => {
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
  $('#audit-clear').addEventListener('click', () => {
    $('#audit-input').value = '';
    switchTab('audit');
  });
  $('#convert-run').addEventListener('click', runConvert);
  $('#stake-run').addEventListener('click', runStake);

  $('#log-form').addEventListener('submit', addBet);
  $('#record-export').addEventListener('click', downloadRecord);
  $('#record-import-button').addEventListener('click', () => $('#record-import').click());
  $('#record-import').addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    importRecord(file).finally(() => {
      event.target.value = '';
    });
  });
  $('#record-check')?.addEventListener('click', () => checkResults());
  $('#log-body').addEventListener('click', (event) => {
    const checkButton = event.target.closest('[data-check]');
    if (checkButton) return checkResults([checkButton.dataset.check]);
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
    ['feed', '#feed'],
    ['record', '#record'],
  ].map(([id, navTarget]) => ({ element: document.getElementById(id), navTarget }));
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const section = sections.find((row) => row.element === entry.target);
        if (section) setActiveNav(section.navTarget);
      }
    },
    { rootMargin: '-45% 0px -50% 0px' },
  );
  sections.forEach(({ element }) => element && observer.observe(element));

  window.addEventListener('scroll', trackScroll, { passive: true });
  window.addEventListener('resize', trackScroll, { passive: true });
  trackScroll();
}

/* --------------------------------------------------------------- ledger */

function ledgerHtml(data) {
  const { slips, legs, picked } = data;
  const ratio = (n) => (n === null || n === undefined ? '—' : pct(n));
  const num = (n, places = 3) => (n === null || n === undefined ? '—' : Number(n).toFixed(places));
  const stats = `<div class="stat-row">
      <div><b>${slips.logged}</b><span>Slips logged</span></div>
      <div><b>${slips.settled ? `${slips.won}/${slips.settled}` : '—'}</b><span>Slips won</span></div>
      <div><b>${picked?.legs ? `${picked.won}/${picked.legs}` : '—'}</b><span>Picked legs won</span></div>
      <div><b>${legs.logged ?? 0}</b><span>Options logged</span></div>
      <div><b>${ratio(legs.averageFair)} → ${ratio(legs.hitRate)}</b><span>Fair chance → actual</span></div>
      <div><b>${num(legs.brier)}</b><span>Brier (fair) · implied ${num(legs.brierImplied)}</span></div>
    </div>`;
  const rows = legs.calibration
    .map(
      (row) =>
        `<tr><td>${escapeHtml(row.range)}</td><td class="num">${row.legs}</td><td class="num">${pct(row.expected)}</td><td class="num">${pct(row.actual)}</td></tr>`,
    )
    .join('');
  const table = rows
    ? `<div class="table-scroll"><table class="log"><thead><tr><th>Fair chance</th><th class="num">Options</th><th class="num">Expected</th><th class="num">Actual</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : '';
  const pending = legs.pending ? ` ${legs.pending} option(s) still waiting for results.` : '';
  const form = legs.logged ? ` Form and head-to-head found for ${legs.withForm ?? 0} of ${legs.logged}.` : '';
  return `${stats}${table}<p class="hint">${escapeHtml(data.note)}${pending}${form}</p>`;
}

function initLedger() {
  const body = $('#ledger-body');
  if (!body) return;
  let loaded = false;
  const load = async () => {
    if (loaded) return;
    loaded = true;
    try {
      body.innerHTML = ledgerHtml(await api('/api/ledger'));
    } catch (error) {
      body.innerHTML = `<p class="hint">${escapeHtml(error.message)}</p>`;
    }
  };
  if (!('IntersectionObserver' in window)) return load();
  const observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) {
      observer.disconnect();
      load();
    }
  });
  observer.observe(body);
}

state.day = dateKey(new Date());
boot();
initLedger();
