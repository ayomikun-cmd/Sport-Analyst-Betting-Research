/* Sport Analyst — live tracker, match centre and alerts (client) */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
const pct = (value) => (value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`);
const odds = (value) => (Number.isFinite(Number(value)) && value ? Number(value).toFixed(2) : '—');
const kickoffText = (iso) =>
  iso
    ? new Date(iso).toLocaleString('en-NG', {
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Africa/Lagos',
      })
    : '';

const REFRESH_MS = 30_000;
const PREFS_KEY = 'sa.livePrefs';
const LAST_CODE_KEY = 'sa.lastCode';
const STATUS_LABEL = {
  pending: 'Not started',
  winning: 'Winning',
  losing: 'Losing',
  level: 'Level',
  won: 'Won',
  lost: 'Lost',
  void: 'Void',
  unknown: 'Not tracked',
};
const STATUS_TONE = { winning: 'good', won: 'good', losing: 'bad', lost: 'bad', level: 'warn', void: 'warn' };
const SLIP_LABEL = {
  won: 'Slip won',
  lost: 'Slip lost',
  losing: 'Live · a pick is losing',
  live: 'Live',
  open: 'Not started yet',
};

function readStored(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  } catch {
    return fallback;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
  } catch {
    /* private mode or blocked storage */
  }
}

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const postJson = (path, body) =>
  api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const state = {
  code: null,
  slip: null,
  open: new Set(),
  centres: new Map(),
  timer: null,
  pushKey: null,
  following: new Set(),
};

/* ---------------------------------------------------------------- render */

function minuteBadge(game) {
  const live = game.state;
  if (!live) return '<span class="live-badge">—</span>';
  if (live.status === 'live') return `<span class="live-badge on">${live.minute ?? ''}'</span>`;
  if (live.status === 'ht') return '<span class="live-badge on">HT</span>';
  if (live.status === 'ended') return `<span class="live-badge">${live.extraTime ? 'AET' : 'FT'}</span>`;
  if (live.status === 'void') return '<span class="live-badge">Off</span>';
  return `<span class="live-badge">${escapeHtml(kickoffText(game.kickoff))}</span>`;
}

function scoreText(game) {
  const score = game.state?.score;
  return score ? `${score.home} - ${score.away}` : 'v';
}

function pickRow(pick) {
  const tone = STATUS_TONE[pick.status] || '';
  const hasChance = pick.bookChance !== null || pick.modelChance !== null;
  const chances = hasChance
    ? `<span class="live-chance">Book ${pct(pick.bookChance)} · Model ${pct(pick.modelChance)}</span>`
    : '';
  const label = STATUS_LABEL[pick.status] || pick.status;
  return `<div class="live-pick">
    <span class="live-pick-name">${escapeHtml(pick.label)}${pick.odds ? ` <span class="hint">@ ${odds(pick.odds)}</span>` : ''}</span>
    <span class="live-pick-side">${chances}<span class="tag ${tone}">${escapeHtml(label)}${pick.early ? ' early' : ''}</span></span>
    ${pick.detail ? `<span class="hint live-pick-detail">${escapeHtml(pick.detail)}</span>` : ''}
  </div>`;
}

function bellHtml(game) {
  if (!state.pushKey || !game.eventId || ['ended', 'void'].includes(game.state?.status)) return '';
  const on = state.following.has(game.eventId);
  return `<button class="mini live-bell${on ? ' on' : ''}" type="button" data-bell="${escapeHtml(game.eventId)}" aria-pressed="${on}">${on ? '🔔 Alerts on' : '🔕 Alerts off'}</button>`;
}

function gameCard(game) {
  const open = state.open.has(game.eventId);
  const active = ['live', 'ht', 'pre'].includes(game.state?.status);
  const expected =
    game.expected && active
      ? `<span class="hint">Expected final goals ${game.expected.home} – ${game.expected.away}</span>`
      : '';
  const ninety =
    game.state?.extraTime && game.state.regulation
      ? `<span class="hint">90 min: ${game.state.regulation.home}-${game.state.regulation.away}</span>`
      : '';
  return `<article class="panel live-game${open ? ' open' : ''}">
    <button class="live-game-head" type="button" data-toggle="${escapeHtml(game.eventId || '')}" aria-expanded="${open}">
      ${minuteBadge(game)}
      <span class="live-teams">
        <span class="live-team">${escapeHtml(game.home || 'Home')}</span>
        <strong class="live-score">${escapeHtml(scoreText(game))}</strong>
        <span class="live-team">${escapeHtml(game.away || 'Away')}</span>
      </span>
      <span class="live-league hint">${escapeHtml(game.league || '')}</span>
    </button>
    ${game.picks.map(pickRow).join('')}
    ${
      game.streakWarning
        ? `<p class="hint"><span class="tag warn">Streak risk</span> ${escapeHtml(game.streakWarning.text)}</p>`
        : ''
    }
    <div class="live-game-foot">${expected}${ninety}${bellHtml(game)}</div>
    <div class="live-centre" data-centre="${escapeHtml(game.eventId || '')}"${open ? '' : ' hidden'}>${open ? centreHtml(game) : ''}</div>
  </article>`;
}

const STAT_ROWS = [
  ['possession', 'Possession', '%'],
  ['shots', 'Shots', ''],
  ['shotsOnTarget', 'On target', ''],
  ['corners', 'Corners', ''],
  ['yellowCards', 'Yellow cards', ''],
  ['redCards', 'Red cards', ''],
  ['fouls', 'Fouls', ''],
  ['offsides', 'Offsides', ''],
  ['saves', 'Saves', ''],
  ['xg', 'xG', ''],
];

function statsHtml(stats) {
  if (!stats) return '';
  const rows = STAT_ROWS.filter(([key]) => stats.home?.[key] !== undefined || stats.away?.[key] !== undefined)
    .map(([key, label, unit]) => {
      const home = Number(stats.home?.[key]) || 0;
      const away = Number(stats.away?.[key]) || 0;
      const share = home + away > 0 ? (home / (home + away)) * 100 : 50;
      return `<div class="stat-bar"><span>${home}${unit}</span><span class="stat-name">${label}</span><span>${away}${unit}</span>
        <div class="stat-track" aria-hidden="true"><i style="width:${share.toFixed(1)}%"></i></div></div>`;
    })
    .join('');
  return rows ? `<h4>Statistics</h4><div class="stat-bars">${rows}</div>` : '';
}

function eventIcon(event) {
  if (event.type === 'Goal') return '⚽';
  if (event.type === 'Card') return /red/i.test(event.detail || '') ? '🟥' : '🟨';
  if (event.type === 'subst') return '⇄';
  if (event.type === 'Var') return 'VAR';
  return '•';
}

function eventsHtml(events, game) {
  if (!events?.length) return '';
  const rows = events
    .slice()
    .reverse()
    .map((event) => {
      const team = event.side === 'home' ? game.home : game.away;
      const minute = `${event.minute ?? ''}${event.extra ? `+${event.extra}` : ''}'`;
      const assist = event.assist ? ` · assist ${escapeHtml(event.assist)}` : '';
      return `<li><span class="mono">${minute}</span> ${eventIcon(event)} <strong>${escapeHtml(event.player || '')}</strong> <span class="hint">${escapeHtml(event.detail || event.type || '')} · ${escapeHtml(team || '')}${assist}</span></li>`;
    })
    .join('');
  return `<h4>Timeline</h4><ul class="live-events">${rows}</ul>`;
}

function lineupsHtml(lineups) {
  if (!lineups?.length) return '';
  const player = (row) =>
    `<li><span class="mono">${row.number ?? ''}</span> ${escapeHtml(row.name || '')}${Number.isFinite(row.rating) ? ` <span class="rating">${row.rating.toFixed(1)}</span>` : ''}</li>`;
  const team = (row) => `<div><strong>${escapeHtml(row.team || '')}</strong>
      <span class="hint">${escapeHtml(row.formation || '')}${row.coach ? ` · ${escapeHtml(row.coach)}` : ''}</span>
      <ul class="live-list">${row.startXI.map(player).join('')}</ul>
      ${row.substitutes.length ? `<details><summary class="hint">Substitutes</summary><ul class="live-list">${row.substitutes.map(player).join('')}</ul></details>` : ''}</div>`;
  return `<h4>Line-ups</h4><div class="live-columns">${lineups.map(team).join('')}</div>`;
}

function missingHtml(missing, game) {
  if (!missing?.length) return '';
  const rows = missing
    .map((row) => {
      const team = row.side === 'home' ? game.home : game.away;
      const reason = row.reason ? ` · ${escapeHtml(row.reason)}` : '';
      return `<li>${escapeHtml(row.player || '')} <span class="hint">${escapeHtml(team || '')} · ${escapeHtml(row.type || '')}${reason}</span></li>`;
    })
    .join('');
  return `<h4>Not playing</h4><ul class="live-list">${rows}</ul>`;
}

function resultsList(rows) {
  if (!rows?.length) return '<p class="hint">Not available.</p>';
  return `<ul class="live-list">${rows
    .slice(0, 10)
    .map((row) => {
      const chip = row.result ? `<span class="form-chip ${row.result}">${row.result}</span>` : '';
      const teams =
        row.home || row.away
          ? `${escapeHtml(row.home || '')} <strong>${escapeHtml(row.score || '')}</strong> ${escapeHtml(row.away || '')}`
          : `<strong>${escapeHtml(row.score || '')}</strong>`;
      return `<li>${chip}<span class="hint">${escapeHtml(row.date || '')}</span> ${teams}</li>`;
    })
    .join('')}</ul>`;
}

function formHtml(form, h2h, game) {
  if (!form && !h2h?.length) return '';
  const recent = form
    ? `<h4>Recent games</h4><div class="live-columns">
        <div><strong>${escapeHtml(game.home || '')}</strong>${resultsList(form.home)}</div>
        <div><strong>${escapeHtml(game.away || '')}</strong>${resultsList(form.away)}</div>
      </div>`
    : '';
  return `${recent}${h2h?.length ? `<h4>Head to head</h4>${resultsList(h2h)}` : ''}`;
}

function centreHtml(game) {
  const centre = state.centres.get(game.eventId);
  if (!centre) return '<p class="hint">Loading the match centre…</p>';
  if (centre.error) return `<p class="hint">${escapeHtml(centre.error)}</p>`;
  const sources = [centre.sources?.live, centre.sources?.detail].filter(Boolean).join(' · ');
  const noStats = centre.statsAvailable
    ? ''
    : '<p class="hint">Full statistics, timeline, line-ups with ratings and missing players appear once an API-Football key is configured.</p>';
  const read = centre.read ? `<p>${escapeHtml(centre.read).replace(/\n/g, '<br>')}</p>` : '';
  return `${statsHtml(centre.stats)}${eventsHtml(centre.events, game)}${lineupsHtml(centre.lineups)}${missingHtml(centre.missing, game)}${formHtml(centre.form, centre.h2h, game)}
    ${centre.referee ? `<p class="hint">Referee: ${escapeHtml(centre.referee)}</p>` : ''}
    ${noStats}
    <div class="live-read">
      <button class="btn btn-ghost btn-sm" type="button" data-read="${escapeHtml(game.eventId)}">AI read on this game</button>
      <div class="live-read-out" data-read-out="${escapeHtml(game.eventId)}">${read}</div>
    </div>
    <p class="hint">Sources: ${escapeHtml(sources || 'SportyBet')}</p>`;
}

function render() {
  const slip = state.slip;
  if (!slip) return;
  $('#live-bar').hidden = false;
  const updated = new Date(slip.refreshedAt).toLocaleTimeString('en-NG', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Lagos',
  });
  $('#live-summary').innerHTML =
    `<strong>${escapeHtml(slip.code)}</strong> · ${escapeHtml(SLIP_LABEL[slip.status] || slip.status)} · ${odds(slip.combined)} odds <span class="hint">· updated ${escapeHtml(updated)}</span>`;
  $('#live-out').innerHTML = `${slip.games.map(gameCard).join('')}<p class="hint">${escapeHtml(slip.note || '')}</p>`;
}

/* ----------------------------------------------------------------- data */

async function loadSlip(code, { quiet = false } = {}) {
  if (!code) return;
  if (code !== state.code) {
    state.open.clear();
    state.centres.clear();
  }
  state.code = code;
  writeStored(LAST_CODE_KEY, String(code).trim().toUpperCase());
  if (!quiet) $('#live-out').innerHTML = '<div class="panel empty-state">Reading the slip and its games…</div>';
  try {
    const slip = await api(`/api/live/slip?code=${encodeURIComponent(code)}`);
    // Another code was opened while this one was loading.
    if (state.code !== code) return;
    state.slip = slip;
    render();
    for (const eventId of state.open) loadCentre(eventId);
  } catch (error) {
    if (state.code !== code) return;
    if (!quiet) $('#live-out').innerHTML = `<div class="panel empty-state">${escapeHtml(error.message)}</div>`;
  }
  schedule();
}

function gameFor(eventId) {
  return state.slip?.games.find((game) => game.eventId === eventId) || null;
}

async function loadCentre(eventId) {
  const game = gameFor(eventId);
  if (!game) return;
  const previous = state.centres.get(eventId);
  try {
    const params = new URLSearchParams({ eventId, kickoff: game.kickoff || '' });
    const centre = await api(`/api/live/match?${params}`);
    state.centres.set(eventId, { ...centre, read: previous?.read || null });
  } catch (error) {
    state.centres.set(eventId, { error: error.message, read: previous?.read || null });
  }
  const holder = $(`[data-centre="${CSS.escape(eventId)}"]`);
  if (holder && state.open.has(eventId)) holder.innerHTML = centreHtml(game);
}

function anyActive() {
  return (state.slip?.games || []).some((game) => {
    const status = game.state?.status;
    if (status === 'live' || status === 'ht') return true;
    const kickoff = Date.parse(game.kickoff || '');
    return (status === 'pre' || !status) && Number.isFinite(kickoff) && kickoff - Date.now() < 20 * 60 * 1000;
  });
}

function schedule() {
  clearTimeout(state.timer);
  if (!state.code) return;
  const delay = anyActive() ? REFRESH_MS : 5 * 60 * 1000;
  state.timer = setTimeout(() => {
    if (document.visibilityState === 'visible') loadSlip(state.code, { quiet: true });
    else schedule();
  }, delay);
}

/* --------------------------------------------------------------- alerts */

function prefs() {
  const saved = readStored(PREFS_KEY, {});
  return {
    goals: true,
    picks: true,
    cards: true,
    corners: false,
    results: true,
    ...(saved && typeof saved === 'object' ? saved : {}),
  };
}

function urlBase64ToBytes(value) {
  const padded = (value + '='.repeat((4 - (value.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
}

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent);
const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;

async function currentSubscription(create) {
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription && create) {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      throw new Error('Notifications are blocked for this site. Allow them in your browser settings.');
    }
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToBytes(state.pushKey),
    });
  }
  return subscription;
}

function watchFor(game) {
  return {
    eventId: game.eventId,
    prefs: prefs(),
    picks: game.picks
      .filter((pick) => pick.selection?.marketId)
      .map((pick) => ({
        key: pick.key,
        label: pick.label,
        selection: pick.selection,
        market: pick.market,
        pick: pick.pick,
      })),
  };
}

async function follow(games) {
  const watches = games
    .filter((game) => game?.eventId && !['ended', 'void'].includes(game.state?.status))
    .map(watchFor);
  if (!watches.length) throw new Error('Every game on this slip has finished.');
  const subscription = await currentSubscription(true);
  const result = await postJson('/api/push/subscribe', { subscription: subscription.toJSON(), watches });
  state.following = new Set(result.following);
}

async function unfollow(eventIds) {
  const subscription = await currentSubscription(false);
  if (!subscription) return;
  const result = await postJson('/api/push/unsubscribe', { subscription: subscription.toJSON(), eventIds });
  state.following = new Set(result.following);
}

async function syncFollowing() {
  try {
    const subscription = await currentSubscription(false);
    if (!subscription) return;
    const result = await postJson('/api/push/following', { subscription: subscription.toJSON() });
    state.following = new Set(result.following);
  } catch {
    /* alerts unavailable */
  }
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

async function initAlerts() {
  const note = $('#live-push-note');
  if (!pushSupported()) {
    if (isIos() && !isStandalone()) {
      $('#live-prefs').hidden = false;
      note.textContent =
        'On iPhone, alerts work once this site is on your Home Screen: tap Share, then "Add to Home Screen", and open it from there.';
    }
    return;
  }
  try {
    await navigator.serviceWorker.register('/sw.js');
    state.pushKey = (await api('/api/push/key')).publicKey;
  } catch {
    return;
  }
  $('#live-alerts').hidden = false;
  $('#live-prefs').hidden = false;
  note.textContent = 'Alerts arrive even with this page closed, and stop shortly after full time.';
  for (const box of $$('[data-pref]')) {
    box.checked = Boolean(prefs()[box.dataset.pref]);
    box.addEventListener('change', () => {
      writeStored(PREFS_KEY, { ...prefs(), [box.dataset.pref]: box.checked });
      const followed = (state.slip?.games || []).filter((game) => state.following.has(game.eventId));
      if (followed.length) follow(followed).catch((error) => toast(error.message));
    });
  }
  await syncFollowing();
  if (state.slip) render();
}

/* --------------------------------------------------------------- events */

function bind() {
  const input = $('#live-code');
  try {
    input.value = localStorage.getItem(LAST_CODE_KEY) || '';
  } catch {
    /* storage off */
  }

  $('#live-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const code = input.value.trim();
    if (code) loadSlip(code);
  });
  $('#live-refresh').addEventListener('click', () => loadSlip(state.code, { quiet: true }));
  $('#live-alerts').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await follow(state.slip?.games || []);
      toast(`Alerts on for ${state.following.size} game(s).`);
      render();
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  });

  $('#live-out').addEventListener('click', async (event) => {
    const toggle = event.target.closest('[data-toggle]');
    if (toggle?.dataset.toggle) {
      const eventId = toggle.dataset.toggle;
      if (state.open.has(eventId)) {
        state.open.delete(eventId);
        render();
      } else {
        state.open.add(eventId);
        render();
        loadCentre(eventId);
      }
      return;
    }

    const bell = event.target.closest('[data-bell]');
    if (bell) {
      const eventId = bell.dataset.bell;
      bell.disabled = true;
      try {
        if (state.following.has(eventId)) await unfollow([eventId]);
        else await follow([gameFor(eventId)]);
        render();
      } catch (error) {
        toast(error.message);
        bell.disabled = false;
      }
      return;
    }

    const read = event.target.closest('[data-read]');
    if (read) {
      const eventId = read.dataset.read;
      const game = gameFor(eventId);
      const out = $(`[data-read-out="${CSS.escape(eventId)}"]`);
      read.disabled = true;
      out.innerHTML = '<p class="hint">Reading the game…</p>';
      try {
        const result = await postJson('/api/live/read', {
          eventId,
          kickoff: game.kickoff,
          picks: game.picks.map((pick) => ({
            key: pick.key,
            label: pick.label,
            market: pick.market,
            pick: pick.pick,
            selection: pick.selection,
          })),
        });
        state.centres.set(eventId, { ...(state.centres.get(eventId) || {}), read: result.read });
        out.innerHTML = `<p>${escapeHtml(result.read).replace(/\n/g, '<br>')}</p>`;
      } catch (error) {
        out.innerHTML = `<p class="hint">${escapeHtml(error.message)}</p>`;
      } finally {
        read.disabled = false;
      }
    }
  });

  // "Track live" buttons elsewhere in the app.
  document.addEventListener('click', (event) => {
    const link = event.target.closest('[data-live-code]');
    if (!link) return;
    input.value = link.dataset.liveCode;
    loadSlip(link.dataset.liveCode);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.code && anyActive()) loadSlip(state.code, { quiet: true });
  });
}

bind();
initAlerts();
