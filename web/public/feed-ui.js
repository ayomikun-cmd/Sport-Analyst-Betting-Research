/* Sport Analyst — the Feed and Alerts tabs (client) */

import { avatar, follows, getPunters, isFollowed, punterById, setPunters, toggleFollow } from './punters.js';
import {
  editGamesHtml,
  editSummary,
  escapeHtml,
  gamesHtml,
  killersText,
  oddsText,
  oneIn,
  plural,
  recheckHtml,
  scoreText,
  shortOdds,
  worthText,
} from './slip-view.js';
import { go } from './views.js';

const SEEN_KEY = 'sa.tipfeed.seen';
const READ_KEY = 'sa.alerts.read';
const EVERY_MS = 2 * 60_000;
const BUSY_MS = 30_000;
// Fewer settled slips than this say more about luck than about the punter.
const ENOUGH = 5;
const TOP_PUNTERS = 3;
const $ = (selector) => document.querySelector(selector);
const games = (count) => plural(count, 'game');
const slipUrl = (code) => `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(code)}`;

let data = null;
let pushKey = null;
let subscribed = false;
let timer;
let tab = 'following';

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
    body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
  );
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
  return payload;
}

/* ------------------------------------------------------------------ dates */

const dayStart = (value) => new Date(value).setHours(0, 0, 0, 0);
function dayName(iso) {
  const days = Math.round((dayStart(iso) - dayStart(Date.now())) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  if (days === -1) return 'Yesterday';
  return new Date(iso).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
}
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function ago(iso) {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)}h ago`;
  return dayName(iso);
}

/* ---------------------------------------------------------------- tickets */

/** A punter's own edits of one slip are shown together, with ours under them. */
function editsRow({ codes, whole }) {
  const read = codes.filter(isRead);
  const settled = codes.every((row) => ['won', 'lost'].includes(row.result?.status));
  const won = codes.find((row) => row.result?.status === 'won');
  return {
    ...(read[0] || codes[0]),
    edits: codes,
    starts: read
      .map((row) => row.starts)
      .filter(Boolean)
      .sort()[0],
    result: settled ? (won || codes[0]).result : null,
    versions: whole?.versions || [],
    joined: whole?.state === 'done' ? whole.code : null,
  };
}

/** Every slip in a post, as one row each. A slip cut into codes is one slip.
 * When one code already holds the games of the others, they stay apart. */
function slipsOf(post) {
  const { whole, codes } = post;
  if (post.editOf && codes.length > 1) return [editsRow(post)];
  if (whole?.state !== 'done') return codes;
  if (!codes.some((row) => row.code === whole.code)) return [whole];
  return codes.map((row) => (row.code === whole.code ? { ...row, versions: whole.versions } : row));
}

const isRead = (row) => row.state === 'done' || Boolean(row.sporty);

function statusOf(row) {
  if (row.result?.status === 'won' || row.result?.status === 'lost') return row.result.status;
  if (!isRead(row)) return row.state === 'failed' ? 'closed' : 'reading';
  if (row.starts && Date.parse(row.starts) <= Date.now()) return 'live';
  return row.left === 0 ? 'live' : 'open';
}

const startTime = (iso) => `${dayName(iso)} @ ${clock(iso).replace(' ', '').toLowerCase()}`;
const CLOCK =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3 2" /></svg>';

function startLine(row, status) {
  if (status === 'won' || status === 'lost') return 'Settled';
  if (status === 'reading') return 'Reading the slip…';
  if (status === 'live') return row.starts ? `Started ${startTime(row.starts)}` : 'Games have started';
  if (status === 'closed') return row.book === 'Bet9ja' ? 'Start time not shown by Bet9ja' : 'Could not be opened';
  return row.starts ? `Starts ${startTime(row.starts)}` : '';
}

const copyButton = (code) =>
  `<button class="copy" type="button" data-copy="${escapeHtml(code)}" aria-label="Copy ${escapeHtml(code)}">⧉</button>`;

function editChip(post, row, version) {
  // An edit that fell short is shown by the odds it has, not by the ones asked for.
  const size = version.same || version.reached === false ? version.odds || version.target : version.target;
  const label = `${shortOdds(size).replace(/\.\d+$/, (part) => (size < 10 ? part : ''))} odds`;
  if (version.state === 'waiting') return `<span class="edit-chip busy">Cutting to ${label}…</span>`;
  if (version.state !== 'done') return '';
  const bad = version.recheck?.problems?.length;
  return `<button class="edit-chip${bad ? ' bad' : ''}" type="button" data-slip="${escapeHtml(post.id)}" data-code="${escapeHtml(row.joined || row.code)}" data-at="${version.target}">
    <b>${label}</b><span class="mono">${escapeHtml(version.code)}</span><small>${bad ? 'needs changing, see why' : version.same && version.chance ? oneIn(version.chance) : version.swaps ? `${version.swaps} swapped` : games(version.legs)}</small>${version.worth && !version.result ? `<small class="chip-worth">₦100 ≈ ₦${Math.round(version.worth)}</small>` : ''}</button>`;
}

/** Our option next to the punter's own edit at the same odds. Nothing is said
 * unless ours pays about as much and is likelier. */
function betterLine(name, row) {
  const ours = (row.versions || []).find((version) => version.same && version.state === 'done');
  if (!ours?.chance) return '';
  const rivals = (row.edits || [row]).filter((one) => one.chance && one.odds);
  const [closest] = rivals.sort((a, b) => Math.abs(a.odds - ours.odds) - Math.abs(b.odds - ours.odds));
  if (!closest || ours.chance <= closest.chance || ours.odds < closest.odds * 0.97) return '';
  return `Same odds, better chance: ours is ${oneIn(ours.chance)}, ${name}'s ${closest.code} is ${oneIn(closest.chance)}.`;
}

/** How a slip did pick by pick, next to our edits of it. */
function scoreHtml(name, row) {
  const theirs = row.result?.score;
  const ours = (row.versions || []).filter((version) => version.result?.score);
  if (!theirs && !ours.length) return '';
  const line = (who, score) =>
    `<li><span>${escapeHtml(who)}</span><b>${escapeHtml(scoreText(score))}</b>${score.last ? `<small>One game left: ${escapeHtml(score.last.event)} (${escapeHtml(score.last.pick)}).</small>` : score.wrong ? `<small>${escapeHtml(killersText(score))}</small>` : ''}</li>`;
  return `<ul class="ticket-score">${theirs ? line(name, theirs) : ''}${ours
    .map((version) => line(`Our edit ${version.code}`, version.result.score))
    .join('')}</ul>`;
}

const worthLine = (row) => {
  const text = statusOf(row) === 'open' && worthText(row.worth);
  return text ? `<p class="ticket-worth">${escapeHtml(text)}</p>` : '';
};

function editsTicketHtml(post, row, status) {
  const name = punterById(post.source)?.name || post.source;
  const better = betterLine(name, row);
  const chips = row.versions.map((version) => editChip(post, row, version)).join('');
  const line = (one) => {
    const result = { won: 'Won', lost: 'Lost' }[one.result?.status];
    const about = isRead(one)
      ? [
          `${shortOdds(one.odds)} odds`,
          oneIn(one.chance).replace('about ', ''),
          one.worth && `₦100 ≈ ₦${Math.round(one.worth)}`,
        ]
          .filter(Boolean)
          .join(' · ')
      : one.state === 'failed'
        ? 'Could not be opened'
        : 'Reading…';
    return `<li><strong>${escapeHtml(one.code)}</strong>${copyButton(one.code)}<span>${escapeHtml(result || about)}</span>${isRead(one) ? `<button class="btn btn-ghost btn-sm" type="button" data-slip="${escapeHtml(post.id)}" data-code="${escapeHtml(one.code)}">See slip</button>` : ''}</li>`;
  };
  return `<li class="ticket edits ${status}">
    <div class="ticket-main">
      ${ticketWho(post)}
      <p class="ticket-tag">${escapeHtml(name)}'s edits on ${escapeHtml(post.editOf)}</p>
      <ul class="ticket-lines">${row.edits.map(line).join('')}</ul>
      <p class="ticket-when">${CLOCK}${escapeHtml(startLine(row, status))}</p>
    </div>
    ${scoreHtml(name, { versions: row.versions })}
    ${chips ? `<div class="ticket-edits"><span>${better ? 'Our better options' : 'Our edits'}</span>${chips}${better ? `<p class="hint">${escapeHtml(better)}</p>` : ''}</div>` : ''}
  </li>`;
}

const ticketWho = (post) => {
  const punter = punterById(post.source);
  const name = punter?.name;
  const page = punter?.handle
    ? `<a href="#punter=${encodeURIComponent(punter.handle)}">${escapeHtml(name)}</a>`
    : escapeHtml(post.source);
  return `<div class="ticket-who">${avatar(name)}<div><b>${page}</b><a href="${escapeHtml(post.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(ago(post.postedAt))} · see post ↗</a></div></div>`;
};

function ticketHtml(post, row) {
  const punter = punterById(post.source);
  const status = statusOf(row);
  if (row.edits) return editsTicketHtml(post, row, status);
  const better = betterLine(punter?.name || '', row);
  const book = row.book || (post.whole === row ? 'SportyBet' : 'Code');
  const code = row.sporty?.code || row.code;
  const canOpen = isRead(row) && (book !== 'Bet9ja' || row.sporty);
  const stub =
    status === 'won' || status === 'lost'
      ? `<b class="stub-result">${status === 'won' ? 'Won' : 'Lost'}</b><span>${row.odds > 1 ? `${shortOdds(row.odds)} odds` : games(row.legs)}</span>`
      : canOpen
        ? `<b>${row.left === 0 ? '—' : shortOdds((row.sporty || row).odds)}</b><span>odds</span><b class="stub-legs">${row.legs}</b><span>${row.legs === 1 ? 'game' : 'games'}</span>`
        : book === 'Bet9ja'
          ? `<button class="btn btn-red btn-sm" type="button" data-convert-code="${escapeHtml(row.code)}">Convert</button>`
          : `<span>${status === 'reading' ? '…' : '—'}</span>`;
  const edits = (row.versions || []).map((version) => editChip(post, row, version)).join('');
  return `<li class="ticket ${status}">
    <div class="ticket-main">
      ${ticketWho(post)}
      ${post.editOf ? `<p class="ticket-tag">${escapeHtml(punter?.name || '')}'s edit on ${escapeHtml(post.editOf)}</p>` : ''}
      <div class="ticket-code"><span class="book ${book === 'Bet9ja' ? 'bet9ja' : ''}">${escapeHtml(row.from ? `${row.from.length} codes joined` : book)}</span><strong>${escapeHtml(row.code)}</strong>${copyButton(row.code)}</div>
      ${row.sporty ? `<div class="ticket-code"><span class="book">SportyBet copy</span><strong>${escapeHtml(row.sporty.code)}</strong>${copyButton(row.sporty.code)}</div>` : ''}
      <p class="ticket-when">${CLOCK}${escapeHtml(startLine(row, status))}</p>
      ${worthLine(row)}
      ${row.state === 'failed' ? `<p class="hint">${escapeHtml(book === 'Bet9ja' ? 'Tap Convert to try this code. If Bet9ja blocks it, add a screenshot of the slip there.' : row.error || '')}</p>` : ''}
      ${
        canOpen
          ? `<div class="ticket-actions"><button class="btn btn-ghost btn-sm" type="button" data-slip="${escapeHtml(post.id)}" data-code="${escapeHtml(row.code)}">See slip</button><a class="btn btn-red btn-sm" href="${escapeHtml(slipUrl(code))}" target="_blank" rel="noopener noreferrer">SportyBet ↗</a></div>`
          : ''
      }
    </div>
    <div class="ticket-stub">${stub}</div>
    ${scoreHtml(punter?.name || 'Posted slip', row)}
    ${edits ? `<div class="ticket-edits"><span>${better ? 'Our better options' : 'Our edits'}</span>${edits}${better ? `<p class="hint">${escapeHtml(better)}</p>` : ''}</div>` : ''}
  </li>`;
}

/** The punters with the best win rate, once they have enough settled slips. */
function topPunters() {
  return getPunters()
    .filter((row) => row.stats?.settled >= ENOUGH && row.stats.winRate > 0)
    .sort((a, b) => b.stats.winRate - a.stats.winRate)
    .slice(0, TOP_PUNTERS);
}

function emptyText() {
  if (tab === 'following' && !follows().length) return 'You do not follow anyone yet. Pick some punters in Discover.';
  if (tab === 'top') {
    return topPunters().length
      ? 'The top punters have no slips like this right now.'
      : `Nobody has ${ENOUGH} settled slips and a win yet. Results are read every half hour.`;
  }
  return data.sources.some((source) => source.checkedAt) ? 'No slips like this right now.' : 'Looking for new codes…';
}

/** Games that are on the open slips of more than one punter. */
function renderShared() {
  const nameOf = (id) => punterById(id)?.name || id;
  const rows = (data.shared || []).filter(
    (game) => tab !== 'following' || new Set(game.picks.map((row) => row.source).filter(isFollowed)).size > 1,
  );
  const line = (game) => {
    const picks = new Map();
    for (const row of game.picks) {
      const key = `${row.pick} (${row.market})`;
      picks.set(key, [...new Set([...(picks.get(key) || []), nameOf(row.source)])]);
    }
    return `<li><b>${escapeHtml(game.event)}</b><span>${escapeHtml(startTime(game.kickoff))}</span>${[...picks]
      .map(([pick, names]) => `<small>${escapeHtml(names.join(', '))}: ${escapeHtml(pick)}</small>`)
      .join('')}</li>`;
  };
  $('#tipfeed-shared').innerHTML = rows.length
    ? `<details class="shared-games"><summary>${games(rows.length)} on more than one punter's slip</summary>
        <p class="hint">If you play slips from two punters, one bad result in a shared game can lose both.</p>
        <ul>${rows.map(line).join('')}</ul></details>`
    : '';
}

function render() {
  const top = topPunters().map((row) => row.id);
  const wanted = { following: isFollowed, all: () => true, top: (id) => top.includes(id) }[tab];
  const only = $('#tipfeed-status').value;
  const rows = data.posts
    .filter((post) => wanted(post.source))
    .flatMap((post) => slipsOf(post).map((row) => ({ post, row })))
    .filter(({ row }) => {
      const status = statusOf(row);
      if (only === 'open') return ['open', 'reading', 'closed'].includes(status);
      return only === 'settled' ? ['won', 'lost'].includes(status) : true;
    });
  const failed = data.posts.filter((post) => wanted(post.source) && !post.codes.length && post.pictureError);
  $('#tipfeed-list').innerHTML = rows.length
    ? `<ul class="tickets">${rows.map(({ post, row }) => ticketHtml(post, row)).join('')}</ul>`
    : `<p class="panel empty-state">${escapeHtml(emptyText())}</p>`;
  if (failed.length && only !== 'settled') {
    $('#tipfeed-list').insertAdjacentHTML(
      'beforeend',
      `<p class="hint">${plural(failed.length, 'picture')} could not be read: ${failed
        .map(
          (post) =>
            `<a href="${escapeHtml(post.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(punterById(post.source)?.name || '')}, ${escapeHtml(ago(post.postedAt))}</a>`,
        )
        .join(' · ')}</p>`,
    );
  }
  renderShared();
  const broken = data.sources.filter((source) => source.problem).map((source) => source.name);
  const checked = data.sources
    .map((source) => source.checkedAt)
    .filter(Boolean)
    .sort()
    .at(-1);
  $('#tipfeed-note').textContent = [
    checked ? `Checked ${ago(checked)}` : 'Checking…',
    broken.length ? `could not read ${broken.join(' and ')}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  renderAlerts();
}

/* ------------------------------------------------------------- slip sheet */

function codeBar(label, code, detail) {
  return `<div class="tip-code">
    <div><span class="booking-label">${escapeHtml(label)}</span><strong class="booking-code">${escapeHtml(code)}</strong><span class="hint">${escapeHtml(detail)}</span></div>
    <div class="row"><button class="btn btn-ghost btn-sm" type="button" data-copy="${escapeHtml(code)}">Copy</button><button class="btn btn-ghost btn-sm" type="button" data-follow="${escapeHtml(code)}">Save to my slips</button><a class="btn btn-red btn-sm" href="${escapeHtml(slipUrl(code))}" target="_blank" rel="noopener noreferrer">Open ↗</a></div>
  </div>`;
}

function missingHtml(missing) {
  if (!missing.length) return '';
  return `<details class="sv-block"><summary>${games(missing.length)} left out of the SportyBet slip</summary><ul class="sv-games">${missing
    .map(
      (leg) =>
        `<li class="sv-game"><div class="sv-top"><b>${escapeHtml(leg.event)}</b></div><div class="sv-tags"><span>${escapeHtml(leg.pick)}</span><span class="sv-why">${escapeHtml(leg.reason)}</span></div></li>`,
    )
    .join('')}</ul></details>`;
}

const targetText = (target) => Number(target).toLocaleString('en');

function sheetHtml(slip) {
  const { original, versions } = slip;
  const firstGame = (picks) => {
    const [first] = picks
      .map((pick) => pick.kickoff)
      .filter(Boolean)
      .sort();
    return first ? `first game ${startTime(first)}` : '';
  };
  const settled = { won: 'Won', lost: 'Lost' }[original.result?.status];
  const detail = [
    games(original.legs),
    original.odds > 1 ? `${oddsText(original.odds)} odds` : '',
    original.left && original.left < original.legs ? `${original.left} still to start when read` : '',
    firstGame(original.picks),
    settled || '',
    original.result?.score ? scoreText(original.result.score) : settled ? '' : worthText(original.worth),
  ]
    .filter(Boolean)
    .join(' · ');
  const jumps = versions.length
    ? `<nav class="sv-jumps" aria-label="Parts of this slip"><button type="button" data-jump="original">Original</button>${versions
        .map((row) => `<button type="button" data-jump="${row.target}">Edit to ${targetText(row.target)}</button>`)
        .join('')}</nav>`
    : '';
  const step = (version) => {
    const notes = [
      version.reached === false ? `The games left only reach ${oddsText(version.odds)} odds.` : '',
      ...(version.warnings || []),
      `Team news checked for ${version.newsChecked || 0} of ${games(version.legs)}.`,
    ].filter(Boolean);
    return `<section class="sv-step" data-part="${version.target}">
      <h3>Our edit to about ${targetText(version.target)} odds</h3>
      ${codeBar('SportyBet code', version.code, [`${oddsText(version.odds)} odds`, games(version.legs), firstGame(version.picks), oneIn(version.chance), version.result?.score ? scoreText(version.result.score) : worthText(version.worth)].filter(Boolean).join(' · '))}
      ${recheckHtml(version.recheck)}
      <p class="edit-summary">${escapeHtml(editSummary(version))}</p>
      ${editGamesHtml(version)}
      <p class="hint">${notes.map(escapeHtml).join('<br />')}</p>
    </section>`;
  };
  return `${jumps}<section class="sv-step" data-part="original">
      <h3>${escapeHtml(original.from ? `The ${original.from.length} codes joined into one slip` : slip.editOf ? `${slip.name}'s edit on ${slip.editOf}` : 'The original slip')}</h3>
      ${original.copy ? `<p class="edit-summary">${escapeHtml(original.book)} code ${escapeHtml(original.code)}</p>${codeBar('Same slip on SportyBet', original.copy.code, `${original.copy.legs} of ${games(original.legs)} · ${oddsText(original.copy.odds)} odds`)}` : codeBar(`${original.book} code`, original.code, detail)}
      ${original.from ? `<p class="hint">Posted as ${original.from.map(escapeHtml).join(', ')}.</p>` : ''}
      ${missingHtml(original.missing)}
      ${original.picks.length ? gamesHtml(original.picks) : '<p class="hint">Its games could not be read just now. Open the code on SportyBet to see them.</p>'}
    </section>${versions.map(step).join('')}`;
}

let sheetFor = null;
async function openSlip(post, code, at) {
  const sheet = $('#slip-sheet');
  const body = $('#slip-sheet-body');
  const key = `${post} ${code}`;
  sheetFor = key;
  const known = data?.posts.find((row) => row.id === post);
  $('#slip-sheet-title').textContent = known
    ? `${punterById(known.source)?.name || ''} · ${ago(known.postedAt)}`
    : 'Slip';
  body.innerHTML = '<div class="skeleton" style="height:220px"></div>';
  if (!sheet.open) sheet.showModal();
  body.scrollTop = 0;
  try {
    const slip = await api(`/api/feed/slip?post=${encodeURIComponent(post)}&code=${encodeURIComponent(code)}`);
    if (sheetFor !== key) return;
    body.innerHTML = sheetHtml(slip);
    if (at) jump(at);
  } catch (error) {
    if (sheetFor === key) body.innerHTML = `<p class="empty-state">${escapeHtml(error.message)}</p>`;
  }
}

function jump(part) {
  const body = $('#slip-sheet-body');
  const target = body.querySelector(`[data-part="${part}"]`);
  // 56px is the bar of buttons that stays at the top.
  if (target) body.scrollTo({ top: target.offsetTop - 56, behavior: 'smooth' });
}

/* ----------------------------------------------------------------- alerts */

function saved(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
function keep(key, ids) {
  try {
    localStorage.setItem(key, JSON.stringify([...new Set(ids)].slice(0, 200)));
    return true;
  } catch {
    return false;
  }
}

/** News about followed punters: new slips, and slips that won. */
function newsRows() {
  const rows = [];
  for (const post of data.posts.filter((row) => isFollowed(row.source) && row.ready)) {
    const name = punterById(post.source)?.name || post.source;
    const slips = post.editOf ? post.codes : slipsOf(post);
    const [row] = slips;
    if (row) {
      const about =
        isRead(row) && row.left !== 0
          ? `${games(row.legs)} at ${oddsText((row.sporty || row).odds)} odds${row.starts ? `. First game ${startTime(row.starts)}` : ''}`
          : isRead(row)
            ? `${games(row.legs)}, already started`
            : `${row.book || 'Code'} ${row.code}`;
      rows.push({
        id: post.id,
        at: post.postedAt,
        name,
        title: post.editOf
          ? `${name} posted ${plural(slips.length, 'edit')} on ${post.editOf}`
          : `${name} posted ${slips.length === 1 ? 'a slip' : `${slips.length} slips`}`,
        body: about,
        post: post.id,
        code: isRead(row) ? row.code : null,
      });
    }
    const ours = [...post.codes, post.whole].flatMap((slip) => slip?.versions || []);
    for (const slip of [...slips, ...ours].filter((one) => one.result?.score?.last)) {
      const { last } = slip.result.score;
      rows.push({
        id: `last:${slip.code}`,
        at:
          last.kickoff && Date.parse(last.kickoff) < Date.now()
            ? last.kickoff
            : slip.scoredAt || new Date().toISOString(),
        name,
        title: `One game left on ${slip.code}`,
        body: `${last.event}: ${last.pick}. Everything else has won.`,
        post: post.id,
        code: row && isRead(row) ? row.joined || row.code : null,
      });
    }
    for (const version of ours.filter((one) => one.result?.status === 'won')) {
      rows.push({
        id: `won:${version.code}`,
        at: version.scoredAt || post.postedAt,
        name,
        won: true,
        title: `Our edit of ${name}'s slip won`,
        body: `${version.code} · ${games(version.legs)} at ${oddsText(version.odds)} odds`,
        post: post.id,
        code: row && isRead(row) ? row.joined || row.code : null,
      });
    }
    for (const won of slips.filter((slip) => slip.result?.status === 'won')) {
      rows.push({
        id: `won:${won.code}`,
        at: won.result.settledAt || post.postedAt,
        name,
        won: true,
        title: `${name}'s slip won`,
        body: `${won.code} · ${games(won.legs)}${won.odds > 1 ? ` at ${oddsText(won.odds)} odds` : ''}`,
        post: post.id,
        code: won.code,
      });
    }
  }
  return rows.sort((a, b) => (a.at < b.at ? 1 : -1));
}

function renderAlerts() {
  const rows = newsRows();
  // The first visit starts with a clean slate instead of days of old news.
  if (!saved(READ_KEY) && rows.length) {
    keep(
      READ_KEY,
      rows.filter((row) => Date.now() - Date.parse(row.at) > 12 * 3_600_000).map((row) => row.id),
    );
  }
  const read = new Set(saved(READ_KEY) || []);
  const unread = rows.filter((row) => !read.has(row.id)).length;
  document.querySelectorAll('[data-unread]').forEach((badge) => {
    badge.hidden = !unread;
    badge.textContent = unread > 9 ? '9+' : unread;
  });
  $('#alerts-count').textContent = unread ? `${unread} unread` : 'All read';
  $('#alerts-read').hidden = !unread;
  const days = new Map();
  for (const row of rows) days.set(dayName(row.at), [...(days.get(dayName(row.at)) || []), row]);
  $('#alerts-list').innerHTML = rows.length
    ? [...days]
        .map(
          ([day, list]) =>
            `<h3 class="alert-day">${escapeHtml(day)}</h3><ul class="alert-rows">${list
              .map(
                (
                  row,
                ) => `<li><button type="button" class="alert-row${read.has(row.id) ? '' : ' unread'}" data-news="${escapeHtml(row.id)}" data-post="${escapeHtml(row.post)}" data-news-code="${escapeHtml(row.code || '')}">
                ${row.won ? '<span class="avatar won" aria-hidden="true">✓</span>' : avatar(row.name)}
                <span><b>${escapeHtml(row.title)}</b><small>${escapeHtml(row.body)}</small></span><time>${escapeHtml(clock(row.at))}</time></button></li>`,
              )
              .join('')}</ul>`,
        )
        .join('')
    : `<p class="panel empty-state">${follows().length ? 'Nothing new from the punters you follow.' : 'Follow punters in Discover to hear when they post.'}</p>`;
  renderSwitch();
}

function renderSwitch() {
  const supported = 'Notification' in window && 'serviceWorker' in navigator;
  const granted = supported && Notification.permission === 'granted';
  const denied = supported && Notification.permission === 'denied';
  $('#tipfeed-alert').hidden = !supported || denied || (granted && (subscribed || !pushKey));
  $('#alerts-auto').textContent = data.auto?.running
    ? `New posts are looked for every ${data.auto.everyMinutes} minutes, even when nobody has this site open.`
    : 'New posts are only looked for while someone has this site open.';
  $('#alerts-note').textContent = subscribed
    ? 'Alerts are on for the punters you follow, even with this page closed.'
    : granted
      ? 'Alerts show while this site is open in a tab.'
      : denied
        ? 'Alerts are blocked. Allow notifications for this site in your browser settings.'
        : '';
}

/** Announces posts that are ready and new to this browser. The first visit
 * only takes note of what is already there. */
async function announce() {
  const seen = saved(SEEN_KEY);
  const ready = data.posts.filter((post) => post.ready && post.alert);
  const fresh = seen ? ready.filter((post) => !seen.includes(post.id) && isFollowed(post.source)) : [];
  // Without storage every check would announce the same posts.
  if (!keep(SEEN_KEY, [...ready.map((post) => post.id), ...(seen || [])])) return;
  for (const post of fresh.slice(0, 3)) {
    toast(post.alert.title);
    if (subscribed || !('Notification' in window) || Notification.permission !== 'granted') continue;
    try {
      const registration = await navigator.serviceWorker.register('/sw.js');
      await registration.showNotification(post.alert.title, {
        body: post.alert.body,
        icon: '/img/icon-192.png',
        tag: post.id,
        data: { url: '/#alerts' },
      });
    } catch {
      /* the post is still on the page */
    }
  }
}

/* ---------------------------------------------------------------- loading */

async function refresh(path = '/api/feed/refresh') {
  clearTimeout(timer);
  const button = $('#tipfeed-refresh');
  button.disabled = true;
  try {
    data = await api(path);
    setPunters(data.sources);
    render();
    document.dispatchEvent(new CustomEvent('sa:punters'));
    await announce();
  } catch (error) {
    if (!data) $('#tipfeed-list').innerHTML = `<p class="panel empty-state">${escapeHtml(error.message)}</p>`;
  }
  button.disabled = false;
  timer = setTimeout(refresh, data?.posts.some((post) => post.working) ? BUSY_MS : EVERY_MS);
}

const keyBytes = (value) => {
  const padded = (value + '='.repeat((4 - (value.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
};

/** Phone alerts work only once the site has its notification keys. */
async function readPush() {
  if (!data?.push || !('PushManager' in window) || !('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('/sw.js');
    pushKey = (await api('/api/push/key')).publicKey;
    const subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (subscription) {
      subscribed = (await api('/api/feed/subscribed', { subscription: subscription.toJSON() })).subscribed;
    }
  } catch {
    pushKey = null;
  }
  renderSwitch();
}

async function savePush(subscription) {
  const body = { subscription: subscription.toJSON(), sources: follows() };
  subscribed = (await api('/api/feed/subscribe', body)).subscribed;
}

async function turnOnAlerts() {
  if ((await Notification.requestPermission()) !== 'granted') {
    throw new Error('Notifications are blocked for this site. Allow them in your browser settings.');
  }
  if (pushKey) {
    const { pushManager } = await navigator.serviceWorker.ready;
    await savePush(
      (await pushManager.getSubscription()) ||
        (await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(pushKey) })),
    );
  }
  toast('Alerts are on');
}

/** Alerts follow the list of punters, so a change there is sent on. */
async function moveAlerts() {
  if (!subscribed) return;
  const subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  if (subscription) await savePush(subscription);
}

/* ----------------------------------------------------------------- events */

async function copyCode(code) {
  try {
    await navigator.clipboard.writeText(code);
    toast(`${code} copied`);
  } catch {
    toast('Copy unavailable. Select the code and copy it.');
  }
}

function onClick(event) {
  const hit = (selector) => event.target.closest(selector);
  const copy = hit('[data-copy]');
  if (copy) return copyCode(copy.dataset.copy);
  const slip = hit('[data-slip]');
  if (slip) return openSlip(slip.dataset.slip, slip.dataset.code, slip.dataset.at);
  const track = hit('[data-follow]');
  if (track) {
    toast(`${track.dataset.follow} is in My slips`);
    // Sent second: My slips shows its own message when its list is full.
    return document.dispatchEvent(new CustomEvent('sa:code', { detail: { code: track.dataset.follow } }));
  }
  const convert = hit('[data-convert-code]');
  if (convert) {
    $('#slip-sheet').close();
    document.dispatchEvent(new CustomEvent('sa:convert-code', { detail: { code: convert.dataset.convertCode } }));
    return;
  }
  const part = hit('[data-jump]');
  if (part) return jump(part.dataset.jump);
}

function init() {
  $('#tipfeed-list').addEventListener('click', onClick);
  $('#tipfeed-refresh').addEventListener('click', () => refresh());
  $('#tipfeed-status').addEventListener('change', () => data && render());
  $('#tipfeed-tabs').addEventListener('click', (event) => {
    const button = event.target.closest('[data-feed-tab]');
    if (!button) return;
    tab = button.dataset.feedTab;
    document
      .querySelectorAll('[data-feed-tab]')
      .forEach((row) => row.setAttribute('aria-pressed', String(row === button)));
    if (data) render();
  });

  const sheet = $('#slip-sheet');
  sheet.addEventListener('click', (event) => {
    if (event.target === sheet || event.target.closest('[data-close]')) return sheet.close();
    onClick(event);
  });
  // The back button leaves the slip as well as the tab.
  window.addEventListener('hashchange', () => sheet.close());

  $('#alerts-list').addEventListener('click', (event) => {
    const row = event.target.closest('[data-news]');
    if (!row) return;
    keep(READ_KEY, [row.dataset.news, ...(saved(READ_KEY) || [])]);
    renderAlerts();
    if (row.dataset.newsCode) openSlip(row.dataset.post, row.dataset.newsCode);
    else go('tipster-feed');
  });
  $('#alerts-read').addEventListener('click', () => {
    keep(READ_KEY, [...newsRows().map((row) => row.id), ...(saved(READ_KEY) || [])]);
    renderAlerts();
  });
  $('#tipfeed-alert').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await turnOnAlerts();
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
      renderSwitch();
    }
  });

  // Follow buttons are on several tabs, so one listener serves them all.
  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-punter-follow]');
    if (!button) return;
    const id = button.dataset.punterFollow;
    const name = punterById(id)?.name || 'this punter';
    toast(toggleFollow(id) ? `Following ${name}` : `You no longer follow ${name}`);
  });
  document.addEventListener('sa:follows', () => {
    if (data) render();
    moveAlerts().catch(() => null);
  });

  $('#ask-bar').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#ask-bar-input');
    const question = input.value.trim();
    go('ask');
    if (!question) return $('#ask-input').focus();
    input.value = '';
    $('#ask-input').value = question;
    $('#ask-form').requestSubmit();
  });

  // What is saved shows at once; looking for new posts can take a while.
  refresh('/api/feed').then(() => {
    readPush();
    if (data) refresh();
  });
}

init();
