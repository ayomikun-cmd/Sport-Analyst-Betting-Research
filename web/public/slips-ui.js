/* Sport Analyst — keep an eye on open slips, and make shorter ones that pay the same (client) */

import { recheckHtml, worthText } from './slip-view.js';
import { go } from './views.js';
import {
  MAX_SLIPS,
  filledSnapshot,
  lastGame,
  newsNames,
  slipChanges,
  slipSnapshot,
  spentThisWeek,
  storedSlips,
} from './slips-state.js';
import { normalizeRecords } from './record-store.js';
import { backOf, monthMoney, placedOdds, settleBets } from './money.js';

const SLIPS_KEY = 'sa.slips';
const LIMIT_KEY = 'sa.weekLimit';
const NBA_KEY = 'sa.nbaWatch';
const RECORD_KEY = 'sport-analyst.record.v1';
const CHECK_EVERY_MS = 12 * 60_000;

const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
const naira = (value) => `₦${Math.round(Number(value) || 0).toLocaleString('en')}`;
const odds = (value) =>
  Number(value).toLocaleString(
    'en',
    value >= 1000 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 },
  );
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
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

/** "1 in 1,300": easier to picture than 0.077%. */
function oneIn(chance) {
  if (!(chance > 0)) return 'too small to show';
  const n = 1 / chance;
  if (n < 2) return `${Math.round(chance * 100)}%`;
  if (n < 10) return `1 in ${n.toFixed(1)}`;
  const step = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1);
  return `1 in ${(Math.round(n / step) * step).toLocaleString('en')}`;
}

let toastTimer;
function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 4000);
}

async function api(path, body) {
  const res = await fetch(
    path,
    body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined,
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback;
  } catch {
    return fallback;
  }
}
function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ weekly limit */

const weekLimit = () => {
  const limit = Number(read(LIMIT_KEY, 0));
  return limit > 0 ? limit : 0;
};
const weekSpent = () => spentThisWeek(normalizeRecords(read(RECORD_KEY, [])));

function renderLimit() {
  const out = $('#plan-limit-status');
  const limit = weekLimit();
  const spent = weekSpent();
  out.textContent = limit
    ? spent >= limit
      ? `You have used ${naira(spent)} of your ${naira(limit)} for this week. New shorter slips are off until Monday, or until you change the limit.`
      : `${naira(spent)} of ${naira(limit)} used this week, counting the bets you marked as placed.`
    : 'Optional. Counts the bets you mark as placed, from Monday to Sunday.';
}

/** Why this stake breaks the weekly limit, or null when it fits. */
function overLimit(stake) {
  const limit = weekLimit();
  if (!limit) return null;
  const left = limit - weekSpent();
  if (stake <= left) return null;
  return left > 0
    ? `That stake goes past your weekly limit. You have ${naira(left)} left this week.`
    : `You have reached your ${naira(limit)} limit for this week.`;
}

/* -------------------------------------------------------------- the planner */

// Payouts are shown for the smallest usual stake.
const PLAN_STAKE = 100;
let plan = null;
let latestPlan = 0;

const PLAN_NAMES = {
  likely: ['Likely picks only', 'Every pick is 55% or better.'],
  fewer: ['Fewest games', 'Fewer games at longer odds. Each pick is 40% or better.'],
  smaller: ['A tenth of the win', 'What a smaller win does to your chances.'],
};

function newsLine({ news, event }) {
  if (!news) return '';
  if (!news.checked) return `<p class="slip-news">${escapeHtml(news.reason || 'Team news was not checked.')}</p>`;
  const names = newsNames(news, event);
  return `<p class="slip-news">${names ? `Missing or doubtful: ${escapeHtml(names)}` : 'No absences listed'} · <a href="${escapeHtml(news.url)}" target="_blank" rel="noopener noreferrer">Source</a></p>`;
}

function planPickHtml(pick) {
  return `<li class="edit-leg">
    <div class="edit-match"><b>${escapeHtml(pick.event)}</b><span>${escapeHtml(pick.league)} · ${escapeHtml(when(pick.kickoff))}</span></div>
    <div class="edit-pick"><span>${escapeHtml(pick.label)}<small>${Math.round(pick.fair)}% likely</small></span><span class="edit-price">${odds(pick.price)}</span></div>
    ${newsLine(pick)}
  </li>`;
}

function codeHtml({ code, url }) {
  return `<div class="booking-result">
    <div><span class="booking-label">SportyBet code</span><strong class="booking-code">${escapeHtml(code)}</strong></div>
    <div class="row">
      <button class="btn btn-ghost btn-sm" type="button" data-copy-code="${escapeHtml(code)}">Copy code</button>
      <a class="btn btn-red btn-sm" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open SportyBet ↗</a>
      <button class="btn btn-ghost btn-sm" type="button" data-placed="${escapeHtml(code)}">I placed this bet</button>
    </div>
  </div>`;
}

function planSlipHtml(slip, index) {
  const [name, about] = PLAN_NAMES[slip.id] || [slip.id, ''];
  const bonus = slip.bonusPays ? ` ${naira(slip.bonusPays)} of the payout is SportyBet's win bonus.` : '';
  return `<article class="panel plan-slip">
    <h3>${escapeHtml(name)}</h3>
    <p class="hint">${escapeHtml(about)}</p>
    <div class="stat-row">
      <div><b>${escapeHtml(oneIn(slip.chance))}</b><span>chance of winning</span></div>
      <div><b>${naira(slip.pays)}</b><span>pays on ${naira(plan.stake)}</span></div>
      <div><b>${slip.legs}</b><span>games</span></div>
      <div><b>${naira(slip.worth)}</b><span>what ₦100 is worth</span></div>
    </div>
    <p class="hint">Total odds ${odds(slip.odds)}.${escapeHtml(bonus)}</p>
    ${slip.booked ? codeHtml(slip.booked) : `<button class="btn btn-red btn-sm" type="button" data-book-plan="${index}">Get the code</button>`}
    <details class="edit-left"${slip.open ? ' open' : ''}><summary>See the ${plural(slip.legs, 'game')}</summary><ul class="edit-legs">${slip.picks.map(planPickHtml).join('')}</ul></details>
  </article>`;
}

function renderPlan() {
  const out = $('#plan-out');
  out.hidden = false;
  const { original } = plan;
  const intro = original
    ? `<p class="edit-summary"><b>${escapeHtml(original.code)}</b> has ${plural(original.legs, 'game')}, pays ${naira(original.pays)} on ${naira(plan.stake)} and wins about ${escapeHtml(oneIn(original.chance))}. ₦100 on it is worth about ${naira(original.worth)}. These pay at least the same:</p>`
    : '';
  const checked = plan.newsOnly
    ? 'Every game has team news: picks that rely on a side missing several regulars were left out.'
    : 'Some games are in leagues with no team news source; those say so.';
  out.innerHTML = `${intro}<div class="plan-slips">${plan.slips.map(planSlipHtml).join('')}</div>
    <p class="hint">Chances come from SportyBet's own prices with its cut taken out. "What ₦100 is worth" is the average you would get back for each ₦100 over many bets like this one. ${checked}${plan.bonusRead ? '' : " SportyBet's win bonus could not be read, so it is left out."}</p>`;
}

async function runPlan(request) {
  const requestId = ++latestPlan;
  const out = $('#plan-out');
  out.hidden = false;
  out.innerHTML = '<p class="hint" role="status">Reading SportyBet prices and team news. About 10 seconds…</p>';
  out.scrollIntoView({ behavior: 'instant', block: 'center' });
  try {
    const data = await api('/api/plan', request);
    if (requestId !== latestPlan) return;
    plan = data;
    renderPlan();
  } catch (error) {
    if (requestId === latestPlan) out.innerHTML = `<p class="empty-state">${escapeHtml(error.message)}</p>`;
  }
}

/** Slips that pay the same as a code with fewer games. */
function planForCode(code) {
  go('plan-out');
  runPlan({ code, stake: PLAN_STAKE });
}

async function bookPlan(index, button) {
  const slip = plan?.slips[index];
  if (!slip) return;
  const blocked = overLimit(plan.stake);
  if (blocked) return toast(blocked);
  const booking = plan;
  button.disabled = true;
  button.textContent = 'Making the code…';
  try {
    const data = await api('/api/plan/code', {
      stake: booking.stake,
      selections: slip.picks.map((pick) => pick.sportySelection),
    });
    slip.booked = data.bookingCode;
    slip.open = Boolean(button.closest('.plan-slip')?.querySelector('details')?.open);
    // The code's own prices are the ones that count.
    if (data.slip) Object.assign(slip, data.slip);
    trackSlip(data.bookingCode.code);
  } catch (error) {
    toast(error.message);
  }
  if (plan === booking) renderPlan();
}

function placed(code) {
  const slip = plan?.slips.find((row) => row.booked?.code === code);
  if (!slip) return;
  addBet({ code, games: slip.legs, odds: slip.odds, stake: plan.stake });
}

/* ------------------------------------------------------------------- money */

const loadBets = () => normalizeRecords(read(RECORD_KEY, []));

/** Notes a bet the person says they placed. Kept in this browser only. */
function addBet({ code, games, odds: total, stake }) {
  const bets = loadBets();
  if (bets.some((row) => row.code === code)) return toast('That bet is already counted');
  const bet = {
    id: crypto.randomUUID(),
    slip: `${games}-game slip ${code}`,
    odds: Math.max(total, 1.01),
    stake,
    status: 'open',
    date: new Date().toISOString(),
    code,
  };
  if (!write(RECORD_KEY, [bet, ...bets])) return toast('This browser is not saving, so the bet was not counted');
  renderLimit();
  renderMoney();
  renderSlips();
  const limit = weekLimit();
  toast(
    limit && weekSpent() > limit
      ? `Counted. You are now past your ${naira(limit)} weekly limit.`
      : `${naira(stake)} counted`,
  );
}

const BET_STATUS = { open: 'Waiting', won: 'Won', lost: 'Lost', push: 'Stake back', cashed: 'Cashed out' };

function betHtml(bet) {
  const back = backOf(bet);
  return `<li class="bet-row">
    <div><b>${escapeHtml(bet.code || bet.slip)}</b><small>${escapeHtml(when(bet.date))} · ${naira(bet.stake)} at ${odds(bet.odds)} · ${BET_STATUS[bet.status]}</small></div>
    <label>Got back ₦<input class="input" type="number" min="0" step="any" inputmode="decimal" data-bet-back="${escapeHtml(bet.id)}" value="${back === null ? '' : Math.round(back)}" placeholder="?" /></label>
    <button class="btn btn-ghost btn-sm" type="button" data-bet-remove="${escapeHtml(bet.id)}" aria-label="Remove ${escapeHtml(bet.code || bet.slip)}">✕</button>
  </li>`;
}

function renderMoney() {
  const out = $('#money');
  const bets = loadBets();
  const month = monthMoney(bets);
  const last = monthMoney(bets, new Date(), 1);
  out.hidden = !month.bets && !last.bets;
  if (out.hidden) return;
  const open = Boolean(out.querySelector('details')?.open);
  const result = (sum) => (sum.net >= 0 ? `up ${naira(sum.net)}` : `down ${naira(-sum.net)}`);
  const recent = [...month.rows, ...last.rows].slice(0, 40);
  out.innerHTML = `<h3>This month</h3>
    <div class="stat-row">
      <div><b>${naira(month.staked)}</b><span>staked</span></div>
      <div><b>${naira(month.back)}</b><span>came back</span></div>
      <div><b>${month.settled ? `${month.net < 0 ? '−' : '+'}${naira(Math.abs(month.net))}` : '—'}</b><span>result</span></div>
    </div>
    <p class="hint">${[
      `${plural(month.bets, 'bet')}, ${month.won} of ${month.settled} settled came back with more than was staked.`,
      month.waiting ? `${naira(month.waiting)} is on bets still waiting, and is not in the result.` : '',
      last.settled ? `Last month: ${naira(last.staked)} staked, ${result(last)}.` : '',
    ]
      .filter(Boolean)
      .join(' ')}</p>
    <details class="edit-left"${open ? ' open' : ''}><summary>See the bets</summary>
      <ul class="bet-rows">${recent.map(betHtml).join('')}</ul>
      <p class="hint">Wins are worked out from the odds, without bonuses or tax. Type the real amount if it was different, or if you cashed out.</p>
    </details>`;
}

function changeBet(id, change) {
  write(
    RECORD_KEY,
    loadBets().flatMap((bet) => (bet.id === id ? change(bet) : [bet])),
  );
  renderMoney();
  renderLimit();
  renderSlips();
}

/** Settles what SportyBet says is over, on My slips or not. */
async function settlePlaced(known) {
  const waiting = loadBets().filter((bet) => bet.status === 'open' && bet.code);
  if (!waiting.length) return;
  const found = new Map(known);
  const others = waiting
    .map((bet) => bet.code)
    .filter((code) => !found.has(code))
    .slice(0, MAX_SLIPS);
  if (others.length) {
    const data = await api('/api/slips/check', { codes: others }).catch(() => ({ slips: [] }));
    for (const row of data.slips) found.set(row.code, row);
  }
  const slips = loadSlips();
  const { bets, changed } = settleBets(loadBets(), found, (code) => slips.find((row) => row.code === code)?.legs);
  if (!changed) return;
  write(RECORD_KEY, bets);
  renderMoney();
}

/* ---------------------------------------------------------------- my slips */

let checks = new Map();
let overlaps = [];
let checkedAt = null;
let checking = null;
let games = null;

const loadSlips = () => storedSlips(read(SLIPS_KEY, []));

/** Adds a code to the list without a fuss: used when this app makes one. */
function trackSlip(code) {
  const clean = String(code || '').toUpperCase();
  let slips = loadSlips();
  if (!/^[A-Z0-9-]{4,24}$/.test(clean) || slips.some((row) => row.code === clean)) return;
  // A full list gives up a finished slip, never one that is still open.
  if (slips.length >= MAX_SLIPS) {
    const done = [...slips].reverse().find((row) => ['won', 'lost'].includes(checks.get(row.code)?.status));
    if (!done) {
      toast(`My slips holds ${MAX_SLIPS}. Remove one to follow ${clean}.`);
      return;
    }
    slips = slips.filter((row) => row !== done);
  }
  write(SLIPS_KEY, storedSlips([{ code: clean, added: new Date().toISOString(), legs: null, told: [] }, ...slips]));
  renderSlips();
  checkSlips();
}

const STATUS = {
  waiting: ['Not started', ''],
  running: ['In play', ''],
  won: ['Won', 'good'],
  lost: ['Lost', 'warn'],
};

/** The stake on a slip, or a small form to say what it was. */
function betLineHtml(slip, check, bet) {
  if (bet) {
    const back = backOf(bet);
    return `<p class="hint"><b>${naira(bet.stake)}</b> on it at ${odds(bet.odds)}${back === null ? `, pays about ${naira(bet.stake * bet.odds)}` : `, ${naira(back)} came back`}.</p>`;
  }
  if (!['waiting', 'running'].includes(check?.status) || !placedOdds(slip, check)) return '';
  return `<form class="row bet-form" data-bet-form="${escapeHtml(slip.code)}">
      <input class="input" type="number" name="stake" min="1" step="any" inputmode="decimal" required placeholder="Stake ₦" aria-label="Stake on ${escapeHtml(slip.code)} in naira" />
      <button class="btn btn-ghost btn-sm" type="submit">I placed this bet</button>
    </form>`;
}

function slipHtml(slip) {
  const check = checks.get(slip.code);
  const [label, tone] = STATUS[check?.status] || [check?.error ? 'Not read' : 'Checking…', ''];
  const changes = check?.changes || [];
  const { worth } = check || {};
  const last = check?.status === 'running' ? lastGame(check) : null;
  const bet = loadBets().find((row) => row.code === slip.code);
  const lost = check?.status === 'lost' ? check.legs.filter((leg) => leg.result === 'lost') : [];
  return `<li class="slip-row">
    <div class="slip-head"><strong class="booking-code">${escapeHtml(slip.code)}</strong><span class="tag ${tone}">${label}</span>
      <button class="btn btn-ghost btn-sm" type="button" data-drop-slip="${escapeHtml(slip.code)}" aria-label="Remove ${escapeHtml(slip.code)}">Remove</button></div>
    ${check?.error ? `<p class="hint">${escapeHtml(check.error)}</p>` : ''}
    ${
      worth
        ? `<p class="hint">${plural(worth.legs, 'game')} at ${odds(worth.odds)}, ${escapeHtml(oneIn(worth.chance))} to win. ₦100 on it is worth about ${naira(worth.worth)}. First game ${escapeHtml(when(check.firstKickoff))}.</p>`
        : check?.lastKickoff
          ? `<p class="hint">${plural(check.legs.length, 'game')}, last one ${escapeHtml(when(check.lastKickoff))}.</p>`
          : ''
    }
    ${last ? `<p class="warn-line slip-last"><b>One game left</b><span>${escapeHtml(last.event)}, ${escapeHtml(when(last.kickoff))}. ${escapeHtml(last.label)}. Everything else has won.</span></p>` : ''}
    ${
      lost.length
        ? `<p class="hint">Lost by ${escapeHtml(
            lost
              .slice(0, 3)
              .map((leg) => `${leg.event} (${leg.label})`)
              .join('; '),
          )}${lost.length > 3 ? ` and ${lost.length - 3} more` : ''}.</p>`
        : ''
    }
    ${betLineHtml(slip, check, bet)}
    ${recheckHtml(check?.recheck)}
    ${
      changes.length
        ? `<div class="warn-line slip-changes"><b>${plural(changes.length, 'change')} since you saved it</b><ul>${changes.map((change) => `<li>${escapeHtml(change.text)}</li>`).join('')}</ul><span>If you have not bet yet, you can still change it before ${escapeHtml(when(check.firstKickoff))}.</span></div>`
        : ''
    }
    ${
      check?.status === 'waiting'
        ? `<div class="row">${changes.length ? `<button class="btn btn-red btn-sm" type="button" data-remake="${escapeHtml(slip.code)}">Make a new version</button>` : ''}${worth?.legs >= 6 ? `<button class="btn btn-ghost btn-sm" type="button" data-shorter="${escapeHtml(slip.code)}">Same payout, fewer games</button>` : ''}</div>`
        : ''
    }
  </li>`;
}

function overlapHtml() {
  if (!overlaps.length) return '';
  const rows = overlaps
    .slice(0, 8)
    .map(
      (row) =>
        `<li><b>${escapeHtml(row.event)}</b><span>${row.slips.map((slip) => escapeHtml(slip.code)).join(', ')}${row.samePick ? '' : ' (different picks)'}</span></li>`,
    )
    .join('');
  const same = overlaps.filter((row) => row.samePick).length;
  return `<div class="panel slip-overlap"><h3>${plural(overlaps.length, 'game')} on more than one slip</h3>
    <p class="hint">${same ? 'One bad result there loses every slip it is on, so these slips are not separate chances.' : 'The slips take different picks on these games, so one result can win one slip and lose another.'}</p>
    <ul class="slip-shared">${rows}</ul>${overlaps.length > 8 ? `<p class="hint">And ${overlaps.length - 8} more.</p>` : ''}</div>`;
}

function renderGames() {
  const out = $('#nba-status');
  if (!read(NBA_KEY, null)?.on) {
    out.textContent = '';
    return;
  }
  if (!games) return;
  const waiting = games.games.length - games.open;
  out.textContent = games.games.length
    ? `SportyBet has opened ${games.open} of the ${plural(games.games.length, 'NBA game')} in the next three days.${waiting ? ` ${waiting} still to come.` : ''}`
    : 'No NBA games in the next three days.';
}

function renderSlips() {
  const slips = loadSlips();
  // A stake being typed must survive the check that runs every few minutes.
  const typing = Object.fromEntries(
    [...document.querySelectorAll('[data-bet-form]')].map((form) => [form.dataset.betForm, form.elements.stake.value]),
  );
  const focused = document.activeElement?.closest?.('[data-bet-form]')?.dataset.betForm;
  $('#slips-list').innerHTML = slips.length
    ? `<ul class="slip-list">${slips.map(slipHtml).join('')}</ul>`
    : '<p class="empty-state">No slips yet. Codes you make here are added for you, or add one above.</p>';
  for (const form of document.querySelectorAll('[data-bet-form]')) {
    form.elements.stake.value = typing[form.dataset.betForm] || '';
    if (form.dataset.betForm === focused) form.elements.stake.focus();
  }
  $('#slips-overlap').innerHTML = overlapHtml();
  $('#slips-checked').textContent = checkedAt
    ? `Checked ${new Date(checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Checked again every 12 minutes while this page is open, and about an hour before the first game.`
    : '';
  $('#slips-alerts').hidden = !('Notification' in window) || Notification.permission !== 'default' || !slips.length;
  renderGames();
}

async function notify(title, body, url) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const registration = await navigator.serviceWorker.register('/sw.js');
    await registration.showNotification(title, { body, icon: '/img/icon-192.png', tag: title, data: { url } });
  } catch {
    /* the change is still shown on the page */
  }
}

/** This phone's address for alerts, when they are on. */
async function phoneAlerts() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    return (await registration?.pushManager.getSubscription())?.toJSON() || null;
  } catch {
    return null;
  }
}

async function checkSlips() {
  if (checking) {
    checking.again = true;
    return;
  }
  const run = { again: false };
  checking = run;
  const slips = loadSlips();
  const jobs = [];
  if (slips.length) {
    jobs.push(
      phoneAlerts()
        .then((subscription) =>
          api('/api/slips/check', { codes: slips.map((row) => row.code), watch: true, subscription }),
        )
        .then((data) => {
          const found = new Map(data.slips.map((row) => [row.code, row]));
          const alerts = [];
          // Read again: a code may have been added or removed meanwhile.
          const kept = loadSlips().map((slip) => {
            const check = found.get(slip.code);
            if (!check || check.error) return slip;
            const before = slip.legs ? filledSnapshot(slip.legs, check) : slipSnapshot(check);
            check.changes = check.status === 'waiting' ? slipChanges(before, check) : [];
            const last = check.status === 'running' && lastGame(check);
            const news = last
              ? [{ id: `last:${last.eventId}`, text: `One game left: ${last.event}. Everything else has won.` }]
              : check.changes;
            const fresh = news.filter((change) => !slip.told.includes(change.id));
            if (fresh.length) alerts.push({ code: slip.code, fresh });
            return { ...slip, legs: before, told: [...slip.told, ...fresh.map((change) => change.id)].slice(-60) };
          });
          write(SLIPS_KEY, kept);
          checks = found;
          overlaps = data.overlaps;
          checkedAt = data.checkedAt;
          for (const { code, fresh } of alerts) {
            const title = fresh[0].id.startsWith('last:')
              ? `${code}: one game left`
              : `${code}: ${plural(fresh.length, 'change')}`;
            notify(title, fresh[0].text, '/#slips');
          }
          if (alerts.length) toast(`${plural(alerts.length, 'slip')} changed. See My slips.`);
          document.dispatchEvent(new CustomEvent('sa:worth', { detail: data.slips }));
        }),
    );
  } else {
    checks = new Map();
    overlaps = [];
  }
  const watch = read(NBA_KEY, null);
  if (watch?.on) {
    jobs.push(
      api('/api/games-open').then((data) => {
        games = data;
        const open = data.games.filter((game) => game.open).map((game) => `${game.event}|${game.start}`);
        const known = Array.isArray(watch.open) ? watch.open : null;
        const fresh = known ? open.filter((id) => !known.includes(id)) : [];
        if (read(NBA_KEY, null)?.on)
          write(NBA_KEY, { on: true, open: [...new Set([...(known || []), ...open])].slice(-60) });
        if (fresh.length) {
          const text = `${plural(fresh.length, 'more NBA game')} open on SportyBet`;
          notify(text, fresh.map((id) => id.split('|')[0]).join(', '), '/#ask');
          toast(text);
        }
      }),
    );
  }
  const failed = (await Promise.allSettled(jobs)).find((job) => job.status === 'rejected');
  checking = null;
  await settlePlaced(checks);
  renderSlips();
  if (failed) $('#slips-checked').textContent = `The last check failed: ${failed.reason.message}`;
  if (run.again) checkSlips();
}

/* -------------------------------------------------------------------- setup */

function init() {
  const limit = weekLimit();
  if (limit) $('#plan-limit').value = limit;
  renderLimit();
  $('#plan-limit').addEventListener('change', (event) => {
    const value = Number(event.target.value);
    write(LIMIT_KEY, value > 0 ? value : 0);
    renderLimit();
  });
  $('#plan-out').addEventListener('click', (event) => {
    const book = event.target.closest('[data-book-plan]');
    if (book) bookPlan(Number(book.dataset.bookPlan), book);
    const bet = event.target.closest('[data-placed]');
    if (bet) placed(bet.dataset.placed);
  });

  $('#slips-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#slips-code');
    const code = (input.value.match(/shareCode=([A-Za-z0-9-]+)/i)?.[1] || input.value).trim().toUpperCase();
    if (!/^[A-Z0-9-]{4,24}$/.test(code)) return toast('Paste a SportyBet code or link');
    if (loadSlips().some((row) => row.code === code)) return toast('That slip is already here');
    trackSlip(code);
    input.value = '';
  });
  $('#slips-list').addEventListener('submit', (event) => {
    const code = event.target.dataset.betForm;
    if (!code) return;
    event.preventDefault();
    const slip = loadSlips().find((row) => row.code === code);
    const check = checks.get(code);
    const stake = Number(event.target.elements.stake.value);
    const total = placedOdds(slip, check);
    if (!(stake > 0) || !total) return toast('Type how much you staked');
    event.target.elements.stake.value = '';
    addBet({ code, games: check.legs.length, odds: total, stake });
  });
  $('#money').addEventListener('change', (event) => {
    const id = event.target.dataset.betBack;
    if (!id) return;
    const typed = event.target.value.trim();
    const paid = Number(typed);
    if (typed && !(paid >= 0)) return renderMoney();
    changeBet(id, (bet) => {
      if (!typed) return [{ ...bet, status: 'open', paid: undefined }];
      return [{ ...bet, paid, status: bet.status === 'open' ? 'cashed' : bet.status }];
    });
  });
  $('#money').addEventListener('click', (event) => {
    const id = event.target.closest('[data-bet-remove]')?.dataset.betRemove;
    if (id && window.confirm('Remove this bet from your record?')) changeBet(id, () => []);
  });
  $('#slips-list').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const { dropSlip, remake, shorter } = button.dataset;
    if (dropSlip) {
      write(
        SLIPS_KEY,
        loadSlips().filter((row) => row.code !== dropSlip),
      );
      overlaps = overlaps
        .map((row) => ({ ...row, slips: row.slips.filter((slip) => slip.code !== dropSlip) }))
        .filter((row) => row.slips.length > 1);
      renderSlips();
    }
    if (remake) {
      $('#edit-code').value = remake;
      const keep = $('input[name="edit-target"][value="keep"]');
      keep.checked = true;
      keep.dispatchEvent(new Event('change', { bubbles: true }));
      go('edit');
    }
    if (shorter) planForCode(shorter);
  });
  $('#slips-alerts').addEventListener('click', async () => {
    await Notification.requestPermission();
    renderSlips();
  });
  $('#slips-check').addEventListener('click', () => checkSlips());
  const nba = $('#nba-watch');
  nba.checked = Boolean(read(NBA_KEY, null)?.on);
  nba.addEventListener('change', () => {
    write(NBA_KEY, nba.checked ? { on: true, open: null } : { on: false });
    renderGames();
    if (nba.checked) checkSlips();
  });

  // A code just made here is checked with the rest, which tells what it is worth.
  document.addEventListener('sa:worth', (event) => {
    for (const { code, worth } of event.detail) {
      if (!worth) continue;
      for (const out of document.querySelectorAll(`[data-worth-of="${CSS.escape(code)}"]`)) {
        out.textContent = `${worthText(worth.worth)} · ${oneIn(worth.chance)} to win`;
      }
    }
  });
  document.addEventListener('sa:code', (event) => trackSlip(event.detail?.code));
  document.addEventListener('sa:plan-code', (event) => planForCode(event.detail?.code));
  document.addEventListener('visibilitychange', () => {
    const last = checkedAt ? Date.parse(checkedAt) : 0;
    if (!document.hidden && Date.now() - last > CHECK_EVERY_MS / 2) checkSlips();
  });
  setInterval(() => {
    if (loadSlips().length || read(NBA_KEY, null)?.on || loadBets().some((bet) => bet.status === 'open')) checkSlips();
  }, CHECK_EVERY_MS);
  renderSlips();
  renderMoney();
  if (loadSlips().length || nba.checked || loadBets().some((bet) => bet.status === 'open')) checkSlips();
}

init();
