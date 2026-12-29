/* Sport Analyst — codes from followed tipsters (client) */

const SEEN_KEY = 'sa.tipfeed.seen';
const EVERY_MS = 2 * 60_000;
const BUSY_MS = 30_000;
const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
const odds = (value) =>
  Number(value).toLocaleString('en', value >= 100 ? { maximumFractionDigits: 0 } : { maximumFractionDigits: 2 });
const games = (count) => `${count} ${count === 1 ? 'game' : 'games'}`;
const when = (iso) =>
  new Date(iso).toLocaleString([], {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
const slipUrl = (code) => `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(code)}`;

let data = null;
let pushKey = null;
let subscribed = false;
let timer;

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

/** "about 1 in 1,300" is easier to picture than 0.077%. */
function oneIn(chancePercent) {
  if (!(chancePercent > 0)) return '';
  const n = 100 / chancePercent;
  if (n < 2) return `about ${Math.round(chancePercent)}% to win`;
  const step = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1);
  return `about 1 in ${(Math.round(n / step) * step).toLocaleString('en')} to win`;
}

function codeRow({ label, code, detail, sporty = true }) {
  return `<div class="tip-code">
    <div><span class="booking-label">${escapeHtml(label)}</span><strong class="booking-code">${escapeHtml(code)}</strong><span class="hint">${escapeHtml(detail)}</span></div>
    <div class="row"><button class="btn btn-ghost btn-sm" type="button" data-copy="${escapeHtml(code)}">Copy</button>${
      sporty
        ? `<button class="btn btn-ghost btn-sm" type="button" data-follow="${escapeHtml(code)}">Follow in My slips</button><a class="btn btn-red btn-sm" href="${escapeHtml(slipUrl(code))}" target="_blank" rel="noopener noreferrer">Open ↗</a>`
        : ''
    }</div>
  </div>`;
}

const problem = (text) => `<p class="hint tip-problem">${escapeHtml(text)}</p>`;

function versionHtml(version) {
  const label = `Cut to about ${odds(version.target)} odds`;
  if (version.state === 'waiting') return `<p class="hint">${label}: working on it…</p>`;
  if (version.state !== 'done') return problem(`${label}: ${version.error || 'not possible.'}`);
  const detail = [
    `${odds(version.odds)} odds`,
    games(version.legs),
    version.swaps ? `${version.swaps} ${version.swaps === 1 ? 'pick' : 'picks'} swapped` : '',
    oneIn(version.chance),
  ].filter(Boolean);
  const notes = [
    version.reached === false ? `The games left only reach ${odds(version.odds)} odds.` : '',
    ...(version.warnings || []),
    `Team news checked for ${version.newsChecked || 0} of ${games(version.legs)}.`,
  ].filter(Boolean);
  return `${codeRow({ label, code: version.code, detail: detail.join(' · ') })}<p class="hint">${notes.map(escapeHtml).join('<br />')}</p>`;
}

function missingHtml(missing) {
  if (!missing?.length) return '';
  return `<details class="tip-missing"><summary>${games(missing.length)} not on the SportyBet code</summary><ul>${missing
    .map(
      (leg) =>
        `<li><b>${escapeHtml(leg.event)}</b> ${escapeHtml(leg.pick)}<br /><span class="hint">${escapeHtml(leg.reason)}</span></li>`,
    )
    .join('')}</ul></details>`;
}

function slipHtml(row) {
  const versions = (row.versions || []).map(versionHtml).join('');
  if (row.book === 'Bet9ja') {
    const theirs = codeRow({
      label: 'Bet9ja code',
      code: row.code,
      detail: row.legs ? `${games(row.legs)} · ${odds(row.odds)} odds` : '',
      sporty: false,
    });
    if (row.sporty) {
      return `${theirs}${codeRow({
        label: 'Same slip on SportyBet',
        code: row.sporty.code,
        detail: `${row.sporty.legs} of ${games(row.legs)} · ${odds(row.sporty.odds)} odds`,
      })}${missingHtml(row.missing)}${versions}`;
    }
    if (row.state !== 'failed') return `${theirs}<p class="hint">Making the SportyBet copy…</p>`;
    return `${theirs}${problem(row.error)}<div class="row"><button class="btn btn-red btn-sm" type="button" data-picture>Convert from a screenshot</button></div>`;
  }
  if (row.state !== 'done') {
    const label = row.book ? `${row.book} code` : 'Code';
    return `${codeRow({ label, code: row.code, detail: '', sporty: false })}${row.state === 'failed' ? problem(row.error) : '<p class="hint">Reading it…</p>'}`;
  }
  const left = row.left === row.legs ? games(row.legs) : `${row.left} of ${games(row.legs)} still to start`;
  return `${codeRow({
    label: 'SportyBet code',
    code: row.code,
    detail: row.left ? `${left} · ${odds(row.odds)} odds` : `${games(row.legs)} · all have started`,
  })}${versions}`;
}

function wholeHtml(whole) {
  if (!whole) return '';
  if (whole.state === 'waiting') return '<p class="hint">Joining these codes into one slip…</p>';
  if (whole.state !== 'done') return problem(`These codes could not be joined into one slip: ${whole.error || ''}`);
  return `${codeRow({
    label: `All ${whole.from.length} codes as one slip`,
    code: whole.code,
    detail: `${games(whole.legs)} · ${odds(whole.odds)} odds`,
  })}${(whole.versions || []).map(versionHtml).join('')}`;
}

function postHtml(post) {
  const source = data.sources.find((row) => row.id === post.source);
  const each = post.codes.map(slipHtml).join('');
  const codes = post.whole
    ? `${wholeHtml(post.whole)}<details class="tip-missing"><summary>The ${post.codes.length} codes he posted</summary>${each}</details>`
    : each;
  return `<li class="panel tip-post">
    <div class="tip-head"><b>${escapeHtml(source?.name || post.source)}</b><span class="hint">${escapeHtml(when(post.postedAt))}</span><a class="hint" href="${escapeHtml(post.url)}" target="_blank" rel="noopener noreferrer">See post ↗</a></div>
    ${codes || (post.working ? '<p class="hint">Reading the picture…</p>' : '')}
    ${post.pictureError ? problem(post.pictureError) : ''}
  </li>`;
}

function render() {
  const list = $('#tipfeed-list');
  // Keep opened lists open when new data arrives.
  const open = new Set([...list.querySelectorAll('details[open]')].map((el) => el.dataset.key));
  list.innerHTML = data.posts.length
    ? `<ul class="tip-posts">${data.posts.map(postHtml).join('')}</ul>`
    : `<p class="empty-state">${
        data.sources.some((source) => source.checkedAt)
          ? 'No new codes in the last few days.'
          : 'Looking for new codes…'
      }</p>`;
  list.querySelectorAll('.tip-post').forEach((item, post) =>
    item.querySelectorAll('details').forEach((el, index) => {
      el.dataset.key = `${data.posts[post].id}:${index}`;
      el.open = open.has(el.dataset.key);
    }),
  );
  renderAlerts();
}

function renderAlerts() {
  const supported = 'Notification' in window && 'serviceWorker' in navigator;
  const granted = supported && Notification.permission === 'granted';
  const button = $('#tipfeed-alert');
  button.hidden = !supported || Notification.permission === 'denied' || (granted && (subscribed || !pushKey));
  const broken = data.sources.filter((source) => source.problem).map((source) => source.name);
  const checked = data.sources
    .map((source) => source.checkedAt)
    .filter(Boolean)
    .sort()
    .at(-1);
  $('#tipfeed-note').textContent = [
    broken.length ? `Could not read ${broken.join(' and ')} just now.` : '',
    subscribed
      ? 'Alerts are on, even with this page closed.'
      : granted
        ? 'Alerts are on while this site is open in a tab.'
        : supported && Notification.permission === 'denied'
          ? 'Alerts are blocked. Allow notifications for this site in your browser settings.'
          : '',
    checked ? `Checked ${new Date(checked).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

function readSeen() {
  try {
    const seen = JSON.parse(localStorage.getItem(SEEN_KEY));
    return Array.isArray(seen) ? seen : null;
  } catch {
    return null;
  }
}

/** Announces posts that are ready and new to this browser. The first visit
 * only takes note of what is already there. */
async function announce() {
  const seen = readSeen();
  const ready = data.posts.filter((post) => post.ready && post.alert);
  const fresh = seen ? ready.filter((post) => !seen.includes(post.id)) : [];
  try {
    localStorage.setItem(
      SEEN_KEY,
      JSON.stringify([...new Set([...ready.map((post) => post.id), ...(seen || [])])].slice(0, 120)),
    );
  } catch {
    return; // without storage every check would announce the same posts
  }
  for (const post of fresh.slice(0, 3)) {
    toast(post.alert.title);
    if (subscribed || !('Notification' in window) || Notification.permission !== 'granted') continue;
    try {
      const registration = await navigator.serviceWorker.register('/sw.js');
      await registration.showNotification(post.alert.title, {
        body: post.alert.body,
        icon: '/img/icon-192.png',
        tag: post.id,
        data: { url: '/#tipster-feed' },
      });
    } catch {
      /* the post is still on the page */
    }
  }
}

async function refresh(path = '/api/feed/refresh') {
  clearTimeout(timer);
  try {
    data = await api(path);
    render();
    await announce();
  } catch (error) {
    if (!data) $('#tipfeed-list').innerHTML = `<p class="empty-state">${escapeHtml(error.message)}</p>`;
  }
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
  renderAlerts();
}

async function turnOnAlerts() {
  if ((await Notification.requestPermission()) !== 'granted') {
    throw new Error('Notifications are blocked for this site. Allow them in your browser settings.');
  }
  if (pushKey) {
    const { pushManager } = await navigator.serviceWorker.ready;
    const subscription =
      (await pushManager.getSubscription()) ||
      (await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(pushKey) }));
    subscribed = (await api('/api/feed/subscribe', { subscription: subscription.toJSON() })).subscribed;
  }
  toast('Alerts are on');
}

function init() {
  $('#tipfeed-alert').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await turnOnAlerts();
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
      renderAlerts();
    }
  });
  $('#tipfeed-list').addEventListener('click', async (event) => {
    const follow = event.target.closest('[data-follow]');
    if (follow) {
      toast(`${follow.dataset.follow} is in My slips`);
      // Sent second: My slips shows its own message when its list is full.
      document.dispatchEvent(new CustomEvent('sa:code', { detail: { code: follow.dataset.follow } }));
      return;
    }
    if (event.target.closest('[data-picture]')) {
      document.querySelector('#picture-convert').scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const copy = event.target.closest('[data-copy]');
    if (!copy) return;
    try {
      await navigator.clipboard.writeText(copy.dataset.copy);
      toast('Code copied');
    } catch {
      toast('Copy unavailable. Select the code and copy it.');
    }
  });
  // What is saved shows at once; looking for new posts can take a while.
  refresh('/api/feed').then(() => {
    readPush();
    if (data) refresh();
  });
}

init();
