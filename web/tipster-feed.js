/* Tipster feed.
 *
 * Watches a few tipsters on Telegram and turns each new post into something
 * playable here:
 *   - Moore Tips posts Bet9ja codes, shown next to a SportyBet copy;
 *   - Sammy Odims posts pictures of SportyBet slips, read by an image model,
 *     then edited to about 1,000 and 10,000 odds;
 *   - 39billion posts one huge slip cut into codes of about 100 odds. They are
 *     put back together, then edited to about 1,000 and 10,000 odds;
 *   - six more punters post SportyBet and Bet9ja codes as text.
 *
 * Every slip is kept next to its edits, so a page can show what was posted and
 * then what each edit changed. Results come from the tipster records.
 *
 * Nothing calls this on a fast timer of its own. Open pages and a scheduled
 * GitHub workflow call tick(), and a lock keeps one tick running at a time, so
 * more visitors never mean more requests to Telegram or to SportyBet.
 */

import { isDue, slipAlert } from './kickoff-check.js';
import { sharedGames } from './slip-results.js';
import { codeCandidates, parseTelegramPreview } from './tipsters.js';

const PREFIX = 'sport-analyst:feed';
const STATE_KEY = `${PREFIX}:v1`;
const LOCK_KEY = `${PREFIX}:lock`;
const SUBS_KEY = `${PREFIX}:subs`;
const subKey = (id) => `${PREFIX}:sub:${id}`;
const slipKey = (code) => `${PREFIX}:slip:${code}`;

const MINUTE = 60_000;
export const FEED_LIMITS = {
  scanEveryMs: 2 * MINUTE,
  lockMs: 2 * MINUTE,
  // Stop starting new work after this long; one job can still take a while.
  workMs: 20_000,
  retryMs: 1.5 * MINUTE,
  tries: 3,
  // A busy bookmaker is worth more tries: what it already sent is saved.
  busyTries: 8,
  // A code is worth reading only while its games can still be played.
  freshMs: 24 * 60 * MINUTE,
  // An alert about a post older than this is not news.
  alertMs: 3 * 60 * MINUTE,
  // Alert anyway when the work on a post is taking this long.
  alertWaitMs: 5 * MINUTE,
  keepMs: 4 * 24 * 60 * MINUTE,
  posts: 90,
  // A punter who posts all day must not push the quiet ones off the page.
  postsPerSource: 15,
  codesPerPost: 8,
  picturesPerPost: 3,
  // How often one punter's results are read.
  // Results of our edits are read once their first game could be over.
  resultAfterMs: 110 * MINUTE,
  resultsPerRound: 8,
  recordEveryMs: 30 * MINUTE,
};

/**
 * book      what the codes are when a post does not say
 * targets   total odds a long slip is cut to
 * pictures  slips are posted as pictures; the free picture reader is too small
 *           to read every channel's adverts
 * main      alerts go out for these unless a person chose others
 */
const punter = (channel, name, extra = {}) => ({
  id: channel,
  name,
  channel,
  url: `https://t.me/${channel}`,
  book: 'sportybet',
  targets: [1000, 10_000],
  ...extra,
});

export const FEED_SOURCES = [
  punter('mooretips', 'Moore Tips', { book: 'bet9ja', targets: [], main: true }),
  punter('sammy_odims', 'Sammy Odims', { pictures: true, main: true }),
  punter('thirty9bilns', '39billion', { id: '39billion', pictures: true, main: true }),
  punter('sportsxanalytics', 'SportsX Analytics'),
  punter('opoji1stson', 'Opoji1stson'),
  punter('mightychadox', 'Mighty Chadox'),
  punter('mrlanterntips', 'Mr Lantern'),
  punter('lordshipszn', 'Lordship'),
  punter('billionaireeze', 'Billionaire Eze'),
];

const odds = (value) =>
  Number(value).toLocaleString('en', value >= 100 ? { maximumFractionDigits: 0 } : { maximumFractionDigits: 2 });
const games = (count) => `${count} ${count === 1 ? 'game' : 'games'}`;
const short = (target) => (target >= 1000 ? `${target / 1000}k` : String(target));

/** GOKAbet codes are eight digits, and nothing here can open them. */
function gokabetCodes(text) {
  if (!/goka/i.test(text)) return [];
  return [...new Set([...text.matchAll(/(?<!\d)(\d{8})(?!\d)/g)].map((match) => match[1]))];
}

/**
 * SportyBet codes made of letters only, such as RCGPRH. A word in capitals looks
 * the same, so one counts only when the post holds nothing but codes, or when it
 * stands next to a code that has a digit. SportyBet then has to open it.
 */
export function letterCodes(text, codes = []) {
  const words = String(text || '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const isCode = (word) => /^[A-Z0-9]{6}$/.test(word);
  const onlyCodes = words.length <= 8 && words.every(isCode);
  return [
    ...new Set(
      words.filter(
        (word, index) =>
          /^[A-Z]{6}$/.test(word) &&
          !codes.includes(word) &&
          (onlyCodes || codes.includes(words[index - 1]) || codes.includes(words[index + 1])),
      ),
    ),
  ];
}

/** Which bookmaker a code is from, going by its shape, or null for the ones
 * that cannot be opened here (Stake, 1xBet, Champbet and so on). */
export function bookOf(code) {
  if (/^[A-Z0-9]{6}$/.test(code)) return 'SportyBet';
  return /^\d[A-Z0-9]{6}$/.test(code) && /[A-Z]/.test(code) ? 'Bet9ja' : null;
}

/** Pictures come from Telegram's own servers; nothing else is fetched. */
export function pictureAllowed(value) {
  try {
    const { protocol, hostname } = new URL(value);
    return protocol === 'https:' && /(^|\.)telesco\.pe$/.test(hostname);
  } catch {
    return false;
  }
}

/** Letters and digits an image model mixes up on a booking code. */
const LOOKALIKES = { 0: 'O', O: '0', 1: 'I', I: '1', 5: 'S', S: '5', 8: 'B', B: '8', 2: 'Z', Z: '2' };

export function codeSpellings(code) {
  const found = [code];
  [...code].forEach((letter, index) => {
    if (LOOKALIKES[letter]) found.push(code.slice(0, index) + LOOKALIKES[letter] + code.slice(index + 1));
  });
  return found.slice(0, 6);
}

const ADVERT = /\b(register|sign ?up|welcome (code|bonus)|promo ?code)\b/i;

const nameKey = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * Whether a code opens the slip in the picture. A misread letter can open some
 * stranger's slip, so the total odds must be close, and a match visible in the
 * picture must be on the slip.
 */
export function sameSlip(seen, slip) {
  const teams = (seen?.teams || []).map(nameKey).filter((name) => name.length > 2);
  const onSlip = (slip?.events || []).map(nameKey);
  const sharesMatch = teams.some((team) => onSlip.some((event) => event.includes(team)));
  // Once a game has started its price is gone, so only the matches can tell.
  if (slip?.left < slip?.legs) return sharesMatch;
  const ratio = slip?.odds / Number(seen?.odds);
  if (!(ratio >= 0.65 && ratio <= 1.55)) return false;
  return !teams.length || sharesMatch;
}

const emptyState = () => ({ sources: {}, posts: [] });
const settled = (row) => ['done', 'failed', 'skipped'].includes(row.state);

/**
 * store       tipsters-style store (getJson, setJson, incr, members, …)
 * fetchText   (url) → text, or throws
 * readPicture (url) → { code, odds, teams } or null when no slip is in it; null
 *             instead of the function when no image model is set up
 * readSlip    (code) → { ok, odds, legs, left, starts, events, picks, error, retry }; odds
 *             cover the games that have not started, and left counts them
 * convert     (code) → { ok, code, url, odds, legs, total, sourceOdds, starts, picks, missing, error, retry }
 * merge       (codes) → { ok, code, url, odds, legs, starts, picks, error, retry }, one slip from several codes
 * edit        (code, target) → { ok, code, url, odds, legs, chance, swaps, reached, warnings, picks, out, error, retry }
 *             a pick is { id, event, kickoff, market, pick, odds }, with { from, why } when it was swapped
 * recheck     (code, { from, target, firstTry }) → { ok, problems, repaired, error, retry }, an hour before kickoff
 * record      ({ channel, name, codes }) → { stats, results }, results by code; null without records
 * results     (code) → what slipScore says about a code, or null when it cannot be read
 * send        (subscription, payload) or null when phone alerts are off
 * announce    (alert) for the Telegram bot, or null when there is none
 */
export function createTipsterFeed({
  store,
  fetchText,
  readPicture = null,
  readSlip,
  convert,
  merge,
  edit,
  recheck = null,
  send = null,
  announce = null,
  record = null,
  results = null,
  onError = () => null,
  sources = FEED_SOURCES,
  limits = FEED_LIMITS,
  now = () => Date.now(),
}) {
  const iso = (time = now()) => new Date(time).toISOString();
  const load = async () => ({ ...emptyState(), ...(await store.getJson(STATE_KEY)) });

  /** One worker at a time: whoever counts a ticket first holds the lock. */
  async function acquire() {
    const held = (await store.getJson(LOCK_KEY)) || { ticket: 0, until: 0 };
    if (held.until > now()) return null;
    if ((await store.incr(`${LOCK_KEY}:${held.ticket}`, 600)) !== 1) return null;
    const ticket = held.ticket + 1;
    await store.setJson(LOCK_KEY, { ticket, until: now() + limits.lockMs });
    return () => store.setJson(LOCK_KEY, { ticket, until: 0 });
  }

  async function save(state) {
    const perSource = {};
    state.posts = state.posts
      .filter((post) => now() - Date.parse(post.postedAt) < limits.keepMs)
      .sort((a, b) => (a.postedAt < b.postedAt ? 1 : -1))
      .filter((post) => (perSource[post.source] = (perSource[post.source] || 0) + 1) <= limits.postsPerSource)
      .slice(0, limits.posts);
    await store.setJson(STATE_KEY, state);
  }

  /** The games on a slip, kept apart from the posts because they are long. */
  async function keepSlip(code, slip) {
    if (!slip.picks?.length) return;
    const saved = { picks: slip.picks, out: slip.out || [] };
    await (store.setJsonEx
      ? store.setJsonEx(slipKey(code), saved, limits.keepMs / 1000)
      : store.setJson(slipKey(code), saved));
  }

  /** Adds a post when it carries a code or picture not seen before. */
  function addPost(state, source, { id, url, postedAt, text, photos = [] }) {
    const postId = `${source.id}:${id}`;
    if (state.posts.some((post) => post.id === postId)) return null;
    if (now() - Date.parse(postedAt) > limits.freshMs) return null;
    const known = new Set(state.posts.flatMap((post) => post.codes.map((row) => row.code)));
    const bet9ja = source.book === 'bet9ja' || /bet9ja/i.test(text);
    const found = codeCandidates(text);
    const guesses = bet9ja ? [] : letterCodes(text, found);
    const codes = [
      ...[...found, ...guesses]
        .filter((code) => bet9ja || bookOf(code))
        .map((code) => ({
          code,
          state: 'waiting',
          ...((bet9ja || bookOf(code) === 'Bet9ja') && { book: 'Bet9ja' }),
          ...(guesses.includes(code) && { guess: true }),
        })),
      ...gokabetCodes(text).map((code) => ({
        code,
        book: 'GOKAbet',
        state: 'failed',
        error: 'GOKAbet codes cannot be read or converted here.',
      })),
    ]
      .filter((row) => !known.has(row.code))
      .slice(0, limits.codesPerPost);
    const pictures =
      source.pictures && !codes.length && !ADVERT.test(text)
        ? photos
            .filter(pictureAllowed)
            .slice(0, limits.picturesPerPost)
            .map((picture) => ({ url: picture, state: 'waiting' }))
        : [];
    if (!codes.length && !pictures.length) return null;
    const post = {
      id: postId,
      source: source.id,
      url,
      postedAt,
      seenAt: iso(),
      text: String(text || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120),
      codes,
      pictures,
      alerted: now() - Date.parse(postedAt) > limits.alertMs,
    };
    state.posts.push(post);
    return post;
  }

  async function scanTelegram(state, source, memory) {
    const html = await fetchText(`https://t.me/s/${source.channel}`);
    const messages = parseTelegramPreview(html, source.channel);
    memory.followers = channelFollowers(html) || memory.followers || null;
    if (!messages.length) throw new Error('Telegram returned no posts');
    for (const [index, message] of messages.entries()) {
      if (message.id > (memory.lastId || 0)) {
        addPost(state, source, message);
        memory.lastId = message.id;
      }
      const post = state.posts.find((row) => row.id === `${source.id}:${message.id}`);
      const editOf = post && !post.editOf && editNote(message, messages[index - 1]);
      if (editOf) {
        post.editOf = editOf;
        if (post.planned) addSameOdds(post);
      }
    }
  }

  async function scan(state) {
    await Promise.all(
      sources.map(async (source) => {
        const memory = (state.sources[source.id] ||= {});
        if (memory.triedAt && now() - Date.parse(memory.triedAt) < limits.scanEveryMs) return;
        memory.triedAt = iso();
        try {
          await scanTelegram(state, source, memory);
          memory.checkedAt = iso();
          memory.problem = null;
        } catch (error) {
          onError(`Tipster feed: ${source.id} could not be read:`, error);
          memory.problem = 'Telegram could not be read.';
        }
      }),
    );
  }

  /** Runs one job, and says when it may run again if it did not finish. */
  async function attempt(row, work) {
    row.tries = (row.tries || 0) + 1;
    let result;
    try {
      result = await work();
    } catch (error) {
      onError('Tipster feed job failed:', error);
      result = { ok: false, retry: true, error: 'This could not be read just now.' };
    }
    if (!result.ok) row.error = result.error;
    if (!result.ok && result.retry && row.tries < (result.busy ? limits.busyTries : limits.tries)) {
      row.nextTry = now() + limits.retryMs;
      return null;
    }
    row.nextTry = null;
    if (!result.ok) row.state = 'failed';
    return result.ok ? result : null;
  }

  async function readPost(post, picture) {
    if (!readPicture) {
      picture.state = 'failed';
      picture.error = 'Reading pictures needs an AI key.';
      return;
    }
    await attempt(picture, async () => {
      const seen = await readPicture(picture.url);
      if (!seen?.code) {
        picture.state = 'skipped';
        return { ok: true };
      }
      let retry = false;
      for (const code of codeSpellings(seen.code)) {
        const slip = await readSlip(code);
        if (slip.retry) retry = true;
        if (!slip.ok || !sameSlip(seen, slip)) continue;
        picture.state = 'done';
        if (!post.codes.some((row) => row.code === code)) post.codes.push({ code, state: 'waiting', picture: true });
        return { ok: true };
      }
      return {
        ok: false,
        retry,
        error: `The code in the picture looks like ${seen.code}, but that did not open the same slip, so it is not used.`,
      };
    });
  }

  async function readCode(row) {
    if (row.book !== 'Bet9ja') {
      const slip = await attempt(row, () => readSlip(row.code));
      if (!slip) {
        // It was a word in capitals after all.
        if (row.guess && row.state === 'failed') row.state = 'skipped';
        return;
      }
      row.state = 'done';
      row.error = null;
      Object.assign(row, {
        book: 'SportyBet',
        legs: slip.legs,
        left: slip.left,
        odds: slip.odds,
        starts: slip.starts || null,
        chance: slip.chance || null,
        worth: slip.worth || null,
      });
      await keepSlip(row.code, slip);
      return;
    }
    const moved = await attempt(row, () => convert(row.code));
    if (!moved) return;
    row.error = null;
    // A second read can find games that SportyBet was too busy to return.
    if (!row.sporty || moved.legs >= row.sporty.legs) {
      takeConversion(row, moved);
      await keepSlip(moved.code, moved);
    }
    if (moved.missing.length && row.tries < 2) row.nextTry = now() + limits.retryMs;
    else row.state = 'done';
  }

  function takeConversion(row, moved) {
    row.legs = moved.total;
    row.odds = moved.sourceOdds;
    row.starts = moved.starts || null;
    row.chance = moved.chance || null;
    row.worth = moved.worth || null;
    row.sporty = { code: moved.code, url: moved.url, legs: moved.legs, odds: moved.odds };
    row.missing = moved.missing.slice(0, 20);
  }

  async function makeVersion(from, version) {
    const made = await attempt(version, () => edit(from.code, version.target));
    if (!made) return;
    version.state = 'done';
    version.error = null;
    for (const key of [
      'code',
      'url',
      'starts',
      'odds',
      'legs',
      'chance',
      'worth',
      'swaps',
      'reached',
      'newsChecked',
      'warnings',
    ])
      version[key] = made[key];
    version.out = made.out?.length || 0;
    await keepSlip(made.code, made);
  }

  /** For a punter's own edits: one of ours at the odds of the longest of them. */
  function addSameOdds(post) {
    if (!post.editOf) return;
    const read = post.codes.filter((row) => row.state === 'done' && row.left !== 0);
    const from = post.whole?.state === 'done' ? post.whole : read.length === 1 ? read[0] : null;
    const target = Math.round(Math.max(0, ...read.map((row) => (row.sporty || row).odds || 0)));
    if (!from || target < 2 || from.versions?.some((version) => version.same)) return;
    from.versions = [{ target, same: true, state: 'waiting' }, ...(from.versions || [])];
  }

  /** What to cut down: each code that is long enough by itself, or else the
   * whole slip, when a post spreads it over several smaller codes. */
  function plan(post, targets) {
    post.planned = true;
    if (!targets.length) return;
    const read = post.codes.filter((row) => row.state === 'done' && row.left !== 0);
    const versionsFor = (total) =>
      targets.filter((target) => total > target * 1.05).map((target) => ({ target, state: 'waiting' }));
    for (const row of read) row.versions = versionsFor((row.sporty || row).odds);
    const sporty = read.filter((row) => row.book === 'SportyBet');
    if (sporty.length > 1 && (post.editOf || !sporty.some((row) => row.versions.length))) {
      post.whole = { from: sporty.map((row) => row.code), state: 'waiting' };
    }
    addSameOdds(post);
  }

  async function putTogether(post, targets) {
    const { whole } = post;
    const made = await attempt(whole, () => merge(whole.from));
    if (!made) return;
    Object.assign(whole, {
      state: 'done',
      error: null,
      code: made.code,
      url: made.url,
      odds: made.odds,
      legs: made.legs,
      starts: made.starts || null,
      chance: made.chance || null,
      worth: made.worth || null,
      missing: made.missing || [],
    });
    await keepSlip(made.code, made);
    whole.versions = targets
      .filter((target) => made.odds > target * 1.05)
      .map((target) => ({ target, state: 'waiting' }));
    addSameOdds(post);
  }

  /** Slips read before start times and chances were kept get theirs from a second read. */
  async function addStart(row) {
    const slip = await readSlip(row.code).catch(() => null);
    if (!slip || slip.retry) {
      row.nextTry = now() + limits.retryMs;
      return;
    }
    row.nextTry = null;
    row.starts = slip.starts || null;
    row.chance = slip.chance || null;
    row.worth = slip.worth || null;
    if (slip.ok) await keepSlip(row.code, slip);
  }

  /** One of our edits whose first game is about an hour away. */
  function nextRecheck(state, due) {
    for (const post of state.posts) {
      for (const row of [...post.codes, post.whole].filter(Boolean)) {
        const version = (row.versions || []).find(
          (one) => one.state === 'done' && isDue(one.starts, now()) && (!one.recheck || due(one.recheck)),
        );
        if (version) return () => lastLook(post, row.sporty || row, version);
      }
    }
    return null;
  }

  async function lastLook(post, from, version) {
    version.recheck ||= { state: 'waiting' };
    const look = version.recheck;
    const picks = (await store.getJson(slipKey(version.code)).catch(() => null))?.picks || [];
    const was = Object.fromEntries(picks.filter((pick) => pick.id).map((pick) => [pick.id, pick.odds]));
    const options = { from: from.code, target: version.target, firstTry: !look.tries, was };
    const found = await attempt(look, () => recheck(version.code, options));
    if (!found) return;
    Object.assign(look, {
      state: 'done',
      error: null,
      at: iso(),
      games: found.games,
      newsChecked: found.newsChecked,
      problems: found.problems,
      repaired: found.repaired,
    });
    if (found.problems.length) post.fixes = [...(post.fixes || []), version.code];
  }

  /** The next thing to do, newest post first. */
  function nextJob(state) {
    const due = (row) => !settled(row) && !(row.nextTry > now());
    // These cannot wait: the games are about to start.
    const early = recheck && nextRecheck(state, due);
    if (early) return early;
    for (const post of state.posts) {
      const source = sources.find((row) => row.id === post.source);
      if (!source) continue;
      const picture = post.pictures.find(due);
      if (picture) return () => readPost(post, picture);
      const code = post.codes.find(due);
      if (code) return () => readCode(code);
      if (![...post.pictures, ...post.codes].every(settled)) continue;
      if (!post.planned) plan(post, source.targets);
      if (post.whole && due(post.whole)) return () => putTogether(post, source.targets);
      for (const row of [...post.codes, post.whole].filter(Boolean)) {
        const version = (row.versions || []).find(due);
        if (version) return () => makeVersion(row.sporty || row, version);
      }
    }
    const undated = state.posts
      .flatMap((post) => post.codes)
      .find(
        (row) =>
          row.state === 'done' &&
          row.book === 'SportyBet' &&
          (row.starts === undefined || row.chance === undefined || row.worth === undefined) &&
          !(row.nextTry > now()),
      );
    return undated ? () => addStart(undated) : null;
  }

  const parts = (post) => {
    const slips = [...post.codes, post.whole].filter(Boolean);
    return [...post.pictures, ...slips, ...slips.flatMap((row) => row.versions || [])];
  };

  function expire(state) {
    for (const post of state.posts) {
      if (now() - Date.parse(post.postedAt) < limits.freshMs) {
        // Given up on over something that passes: it still has tries left.
        for (const row of parts(post)) {
          if (row.state === 'failed' && /limiting requests|just now/.test(row.error) && row.tries < limits.busyTries) {
            row.state = 'waiting';
          }
        }
        continue;
      }
      for (const row of parts(post)) {
        if (!settled(row)) Object.assign(row, { state: 'failed', error: row.error || 'Not read in time.' });
      }
    }
  }

  /** The code whose result is the result of this slip. A Bet9ja slip has one
   * only when SportyBet took every game on it. */
  const resultCode = (row) => {
    if (row.state !== 'done') return null;
    if (row.book === 'SportyBet') return row.code;
    return row.sporty && !row.missing?.length ? row.sporty.code : null;
  };

  const recordDue = (state) =>
    record &&
    sources
      .map((source) => ({ source, at: Date.parse(state.sources[source.id]?.recordAt || '') || 0 }))
      .filter(({ at }) => now() - at >= limits.recordEveryMs)
      .sort((a, b) => a.at - b.at)[0]?.source;

  /** Reads one punter's results and puts them on the slips shown here. */
  async function readRecord(state, source) {
    const memory = (state.sources[source.id] ||= {});
    memory.recordAt = iso();
    const posts = state.posts.filter((post) => post.source === source.id);
    try {
      const { stats, results } = await record({
        channel: source.channel,
        name: source.name,
        codes: posts.flatMap((post) =>
          post.codes.map(resultCode).flatMap((code) => (code ? { code, postedAt: post.postedAt, url: post.url } : [])),
        ),
      });
      memory.stats = stats;
      for (const post of posts) {
        for (const row of post.codes) {
          const result = results[resultCode(row)];
          if (!result) continue;
          // Only a win seen here for the first time is news.
          if (result.status === 'won' && row.result?.status === 'open') post.won = [...(post.won || []), row.code];
          row.result = result;
          oneLeft(post, row, row.code);
        }
      }
    } catch (error) {
      onError(`Tipster feed: results of ${source.id} could not be read:`, error);
    }
  }

  /** Notes, once, that a slip needs only its last game. */
  function oneLeft(post, row, code) {
    const last = row.result?.score?.last;
    if (!last || row.lastTold) return;
    row.lastTold = true;
    post.last = [...(post.last || []), { code, ...last }];
  }

  const ended = (row) => row.result && row.result.score.left === 0;

  /** Results of our own edits and of joined slips, the longest unread first. */
  async function readOurs(state, deadline) {
    const waiting = state.posts
      .flatMap((post) =>
        [...post.codes, post.whole].filter(Boolean).flatMap((row) => {
          const ours = (row.versions || []).map((version) => ({ post, row: version, ours: true }));
          return row === post.whole ? [{ post, row }, ...ours] : ours;
        }),
      )
      .filter(
        ({ row }) =>
          row.state === 'done' &&
          now() - Date.parse(row.starts || '') > limits.resultAfterMs &&
          !(now() - Date.parse(row.scoredAt || '') < limits.recordEveryMs) &&
          !ended(row),
      )
      .sort((a, b) => (a.row.scoredAt || '').localeCompare(b.row.scoredAt || ''))
      .slice(0, limits.resultsPerRound);
    for (const { post, row, ours } of waiting) {
      if (now() >= deadline) break;
      row.scoredAt = iso();
      const score = await results(row.code).catch((error) => onError('Slip results could not be read:', error));
      if (!score) continue;
      const before = row.result?.status;
      row.result = { status: score.status, score };
      if (ours && score.status === 'won' && before !== 'won') post.ourWins = [...(post.ourWins || []), row.code];
      oneLeft(post, row, row.code);
    }
    return waiting.length;
  }

  /** Games that several punters' open slips have in common. */
  async function readShared(state) {
    const open = state.posts.flatMap((post) =>
      post.codes
        .filter((row) => (row.state === 'done' || row.sporty) && row.left !== 0)
        .map((row) => ({ source: post.source, code: (row.sporty || row).code })),
    );
    const slips = await Promise.all(
      open.map(async (slip) => ({ ...slip, picks: (await store.getJson(slipKey(slip.code)))?.picks || [] })),
    );
    state.shared = { at: iso(), games: sharedGames(slips, now()) };
  }
  const sharedDue = (state) => !(now() - Date.parse(state.shared?.at || '') < limits.recordEveryMs);

  // A Bet9ja code that has its SportyBet copy can be used while we look again
  // for the games that copy is missing.
  const isRead = (row) => row.state === 'done' || Boolean(row.sporty);
  const finished = (post) => parts(post).every((row) => settled(row) || row.sporty);

  const follows = (saved, source) => (saved.sources ? saved.sources.includes(source.id) : source.main);

  async function push(source, alert) {
    let sent = 0;
    if (!send) return sent;
    for (const id of await store.members(SUBS_KEY)) {
      const saved = await store.getJson(subKey(id));
      if (!saved?.subscription) {
        await store.removeMember(SUBS_KEY, id);
        continue;
      }
      if (!follows(saved, source)) continue;
      try {
        await send(saved.subscription, JSON.stringify({ ...alert, url: '/#alerts' }));
        sent += 1;
      } catch (error) {
        // The browser dropped the subscription, so it will never work again.
        if ([404, 410].includes(error?.statusCode)) {
          await store.removeMember(SUBS_KEY, id);
          await store.remove(subKey(id));
        } else onError('Tipster alert failed:', error);
      }
    }
    return sent;
  }

  async function alertPosts(state) {
    let sent = 0;
    for (const post of state.posts) {
      const source = sources.find((row) => row.id === post.source);
      if (!source) continue;
      for (const code of post.won || []) {
        sent += await push(source, { title: `${source.name}'s slip won`, body: code, tag: `won:${code}` });
      }
      delete post.won;
      const say = async (alert) => {
        if (announce && source.main) {
          sent += await announce(alert).catch((error) => {
            onError('Telegram alerts failed:', error);
            return 0;
          });
        }
        sent += await push(source, alert);
      };
      for (const code of post.ourWins || []) {
        await say({ title: `Our edit of ${source.name}'s slip won`, body: code, tag: `won:${code}` });
      }
      delete post.ourWins;
      for (const last of post.last || []) {
        const at = last.kickoff && Date.parse(last.kickoff) > now() ? ', still to start' : '';
        await say({
          title: `One game left on ${last.code}`,
          body: `${last.event}${at}: ${last.pick}. Everything else on ${source.name}'s slip has won.`,
          tag: `last:${last.code}`,
        });
      }
      delete post.last;
      const looks = [...post.codes, post.whole].flatMap((row) => row?.versions || []);
      for (const code of post.fixes || []) {
        const look = looks.find((version) => version.code === code)?.recheck;
        if (!look) continue;
        const alert = slipAlert(code, look);
        alert.body = `Our edit of ${source.name}'s slip.\n${alert.body}`;
        await say(alert);
      }
      delete post.fixes;
      if (post.alerted) continue;
      if (!finished(post) && now() - Date.parse(post.seenAt) < limits.alertWaitMs) continue;
      post.alerted = true;
      const alert = postAlert(post, sources);
      if (!alert) continue;
      if (announce && source.main) {
        sent += await announce(alert).catch((error) => {
          onError('Telegram alerts failed:', error);
          return 0;
        });
      }
      sent += await push(source, { ...alert, tag: post.id });
    }
    return sent;
  }

  function view(state) {
    return {
      sources: sources.map((source) => {
        const memory = state.sources[source.id] || {};
        return {
          id: source.id,
          name: source.name,
          url: source.url,
          handle: source.channel.toLowerCase(),
          main: Boolean(source.main),
          targets: source.targets,
          followers: memory.followers || null,
          stats: memory.stats || null,
          checkedAt: memory.checkedAt || null,
          problem: memory.problem || null,
        };
      }),
      // Posts that turned out to hold no slip are kept only to skip them next time.
      posts: state.posts
        .filter((post) => shown(post.codes).length || shown(post.pictures).length)
        .map((post) => ({
          id: post.id,
          source: post.source,
          url: post.url,
          postedAt: post.postedAt,
          text: post.text,
          editOf: post.editOf || null,
          codes: shown(post.codes),
          whole: post.whole ? { ...post.whole, result: wholeResult(post) || post.whole.result || null } : null,
          ready: post.alerted || finished(post),
          working: !finished(post),
          pictureError: post.pictures.find((row) => row.state === 'failed')?.error || null,
          alert: postAlert(post, sources),
        })),
      shared: (state.shared?.games || []).filter((game) => Date.parse(game.kickoff) > now()),
      pictures: Boolean(readPicture),
      push: Boolean(send),
    };
  }

  /** Several codes are one slip: it wins when all of them do. */
  function wholeResult(post) {
    const results = post.codes.map((row) => row.result);
    const lost = results.find((result) => result?.status === 'lost');
    // The count of right picks has to be of the whole slip, not of one part.
    const score = post.whole?.result?.score || null;
    if (lost) return { ...lost, score };
    if (!results.every((result) => result?.status === 'won')) return null;
    return {
      status: 'won',
      score,
      settledAt: results
        .map((result) => result.settledAt)
        .sort()
        .at(-1),
    };
  }

  /** The games on a code: as saved when it was read, or else read again. */
  async function gamesOn(code) {
    const saved = await store.getJson(slipKey(code));
    const started = saved?.picks.some((pick) => Date.parse(pick.kickoff) < now());
    if (saved && !started) return saved;
    const slip = await readSlip(code).catch(() => null);
    if (!slip?.ok) return saved;
    if (!saved) return { picks: slip.picks || [], out: [], guessed: true };
    // The saved prices are the ones from before kickoff; only results are new.
    const fresh = new Map((slip.picks || []).map((pick) => [pick.id, pick]));
    return {
      ...saved,
      picks: saved.picks.map((pick) => ({
        ...pick,
        result: fresh.get(pick.id)?.result || null,
        score: fresh.get(pick.id)?.score || null,
      })),
    };
  }

  return {
    async list() {
      return view(await load());
    },

    /** One slip as it was posted, then each edit of it, game by game. */
    async slip(postId, code) {
      const post = (await load()).posts.find((row) => row.id === postId);
      const row = post && [post.whole, ...post.codes].find((one) => one && isRead(one) && one.code === code);
      if (!row) return null;
      const source = sources.find((one) => one.id === post.source);
      const versions = (row.versions || []).filter((version) => version.state === 'done');
      const [original, ...edits] = await Promise.all(
        [(row.sporty || row).code, ...versions.map((version) => version.code)].map(gamesOn),
      );
      return {
        name: source?.name || post.source,
        postedAt: post.postedAt,
        url: post.url,
        editOf: post.editOf || null,
        original: {
          code: row.code,
          book: row.book || 'SportyBet',
          copy: row.sporty || null,
          from: row.from || null,
          odds: row.odds,
          legs: row.legs,
          left: row.left ?? null,
          worth: row.worth || null,
          result: (row === post.whole && wholeResult(post)) || row.result || null,
          missing: row.missing || [],
          picks: original?.picks || [],
        },
        versions: versions.map((version, index) => ({
          ...version,
          ...changes(original?.picks || [], edits[index]),
        })),
      };
    },

    /** One round: look for new posts, then work through what is waiting. */
    async tick() {
      // Most calls find nothing to do, and those cost one read.
      const seen = await load();
      const scanDue = sources.some(
        ({ id }) => !(now() - Date.parse(seen.sources[id]?.triedAt || '') < limits.scanEveryMs),
      );
      if (
        !scanDue &&
        !nextJob(seen) &&
        !recordDue(seen) &&
        seen.posts.every((post) => !post.fixes && (post.alerted || !finished(post)))
      )
        return view(seen);
      const release = await acquire();
      if (!release) return { ...view(seen), busy: true };
      const state = await load();
      const deadline = now() + limits.workMs;
      let jobs = 0;
      try {
        expire(state);
        await scan(state);
        await save(state);
        while (now() < deadline) {
          const job = nextJob(state);
          if (!job) break;
          await job();
          jobs += 1;
          await save(state);
        }
        const source = now() < deadline && recordDue(state);
        if (source) await readRecord(state, source);
        if (source && results) await readOurs(state, deadline);
        if (jobs || sharedDue(state)) await readShared(state);
        const sent = await alertPosts(state);
        await save(state);
        return { ...view(state), jobs, sent };
      } finally {
        await release();
      }
    },

    /** chosen: the ids of the punters to hear about, or null for the main ones. */
    async subscribe(id, subscription, chosen = null) {
      const known = Array.isArray(chosen) ? sources.map((row) => row.id).filter((row) => chosen.includes(row)) : null;
      await store.setJson(subKey(id), { subscription, sources: known, createdAt: iso() });
      await store.addMember(SUBS_KEY, id);
    },

    async unsubscribe(id) {
      await store.removeMember(SUBS_KEY, id);
      await store.remove(subKey(id));
    },

    /** Sends one alert to phones by id, whoever they follow. */
    async tell(ids, alert) {
      if (!send) return;
      for (const id of ids) {
        const saved = await store.getJson(subKey(id));
        if (!saved?.subscription) continue;
        await send(saved.subscription, JSON.stringify({ ...alert, url: '/#slips' })).catch((error) =>
          onError('Slip alert failed:', error),
        );
      }
    },

    async subscribed(id) {
      return Boolean(await store.getJson(subKey(id)));
    },
  };
}

/** "Edits on 200 million", said in the post itself or in the one just above it. */
function editNote(message, before) {
  const note = (text) =>
    String(text || '')
      .match(/\bedits?\s+(?:on|of|from)\s+([\p{L}\p{N}][\p{L}\p{N}., ]{0,30})/iu)?.[1]
      .trim() || null;
  const near = before && Date.parse(message.postedAt) - Date.parse(before.postedAt) < 30 * MINUTE;
  return note(message.text) || (near && !codeCandidates(before.text).length ? note(before.text) : null);
}

const shown = (rows) => rows.filter((row) => row.state !== 'skipped');

/** "42.3K subscribers" on a channel's page, as a number. */
export function channelFollowers(html) {
  const found = String(html || '').match(
    /counter_value">\s*([\d.,]+)\s*([KM]?)\s*<\/span>\s*<span class="counter_type">\s*subscriber/i,
  );
  if (!found) return null;
  const count = Number(found[1].replace(/,/g, '')) * { '': 1, K: 1000, M: 1_000_000 }[found[2].toUpperCase()];
  return count > 0 ? Math.round(count) : null;
}

/**
 * What an edit did to a slip: the picks it kept, the ones it swapped (with the
 * old pick), and the games it took out. Edits made before their games were
 * saved are compared by match instead.
 */
export function changes(before, edit) {
  if (!edit) return { picks: [], removed: [] };
  const old = new Map(before.map((pick) => [pick.id, pick]));
  const same = (a, b) => a.market === b.market && a.pick === b.pick;
  const picks = edit.picks.map((pick) => {
    const was = old.get(pick.id);
    if (pick.from || !edit.guessed || !was || same(was, pick)) return pick;
    return { ...pick, from: { market: was.market, pick: was.pick, odds: was.odds } };
  });
  const kept = new Set(picks.map((pick) => pick.id));
  const reasons = new Map((edit.out || []).map((row) => [row.id, row.reason]));
  return {
    picks,
    removed: before
      .filter((pick) => !kept.has(pick.id))
      .map((pick) => ({ ...pick, reason: reasons.get(pick.id) || null })),
  };
}

/** What a notification says about a post, or null when there is nothing to say. */
export function postAlert(post, sources = FEED_SOURCES) {
  const source = sources.find((row) => row.id === post.source);
  const codes = shown(post.codes);
  if (!source || (!codes.length && !post.pictures.some((row) => row.state === 'failed'))) return null;
  if (!codes.length) return { title: `${source.name} posted a slip`, body: 'Its code could not be read.' };
  const lines = codes.map((row) => {
    if (row.sporty) {
      return `${row.code} → SportyBet ${row.sporty.code} (${row.sporty.legs} of ${games(row.legs)}, ${odds(row.sporty.odds)} odds)`;
    }
    if (row.state !== 'done') return `${row.book || 'Code'} ${row.code}`;
    if (!row.left) return `${row.code} (its games have started)`;
    return `${row.code} (${games(row.legs)}, ${odds(row.odds)} odds)`;
  });
  const versions = [...codes, post.whole]
    .filter(Boolean)
    .flatMap((row) =>
      (row.versions || [])
        .filter((version) => version.state === 'done')
        .map((version) => `${short(version.target)} odds: ${version.code}`),
    );
  return {
    title: post.editOf
      ? `${source.name} posted ${codes.length === 1 ? 'an edit' : `${codes.length} edits`} on ${post.editOf}`
      : `${source.name} posted ${codes.length === 1 ? 'a code' : `${codes.length} codes`}`,
    body: [...versions, ...lines].join('\n').slice(0, 400),
  };
}
