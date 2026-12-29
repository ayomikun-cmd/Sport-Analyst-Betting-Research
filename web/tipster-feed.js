/* Tipster feed.
 *
 * Watches a few tipsters on Telegram and turns each new post into something
 * playable here:
 *   - Moore Tips posts Bet9ja codes, shown next to a SportyBet copy;
 *   - Sammy Odims posts pictures of SportyBet slips, read by an image model,
 *     then edited to about 1,000 and 10,000 odds;
 *   - 39billion posts one huge slip cut into codes of about 100 odds. They are
 *     put back together, then edited to about 1,000 and 10,000 odds.
 *
 * Nothing calls this on a fast timer of its own. Open pages and a scheduled
 * GitHub workflow call tick(), and a lock keeps one tick running at a time, so
 * more visitors never mean more requests to Telegram or to SportyBet.
 */

import { codeCandidates, parseTelegramPreview } from './tipsters.js';

const PREFIX = 'sport-analyst:feed';
const STATE_KEY = `${PREFIX}:v1`;
const LOCK_KEY = `${PREFIX}:lock`;
const SUBS_KEY = `${PREFIX}:subs`;
const subKey = (id) => `${PREFIX}:sub:${id}`;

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
  posts: 40,
  codesPerPost: 8,
  picturesPerPost: 3,
};

export const FEED_SOURCES = [
  {
    id: 'mooretips',
    name: 'Moore Tips',
    channel: 'mooretips',
    url: 'https://t.me/mooretips',
    book: 'bet9ja',
    targets: [],
  },
  {
    id: 'sammy_odims',
    name: 'Sammy Odims',
    channel: 'sammy_odims',
    url: 'https://t.me/sammy_odims',
    book: 'sportybet',
    targets: [1000, 10_000],
  },
  {
    id: '39billion',
    name: '39billion',
    channel: 'thirty9bilns',
    url: 'https://t.me/thirty9bilns',
    book: 'sportybet',
    targets: [1000, 10_000],
  },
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
 * readSlip    (code) → { ok, odds, legs, left, events, error, retry }; odds cover the
 *             games that have not started, and left counts them
 * convert     (code) → { ok, code, url, odds, legs, total, sourceOdds, missing, error, retry }
 * merge       (codes) → { ok, code, url, odds, legs, error, retry }, one slip from several codes
 * edit        (code, target) → { ok, code, url, odds, legs, chance, swaps, reached, warnings, error, retry }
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
  send = null,
  announce = null,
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
    state.posts = state.posts
      .filter((post) => now() - Date.parse(post.postedAt) < limits.keepMs)
      .sort((a, b) => (a.postedAt < b.postedAt ? 1 : -1))
      .slice(0, limits.posts);
    await store.setJson(STATE_KEY, state);
  }

  /** Adds a post when it carries a code or picture not seen before. */
  function addPost(state, source, { id, url, postedAt, text, photos = [] }) {
    const postId = `${source.id}:${id}`;
    if (state.posts.some((post) => post.id === postId)) return null;
    if (now() - Date.parse(postedAt) > limits.freshMs) return null;
    const known = new Set(state.posts.flatMap((post) => post.codes.map((row) => row.code)));
    const bet9ja = source.book === 'bet9ja' || /bet9ja/i.test(text);
    const codes = [
      ...codeCandidates(text).map((code) => ({ code, state: 'waiting', ...(bet9ja && { book: 'Bet9ja' }) })),
      ...gokabetCodes(text).map((code) => ({
        code,
        book: 'GOKAbet',
        state: 'failed',
        error: 'GOKAbet codes cannot be read or converted here.',
      })),
    ]
      .filter((row) => !known.has(row.code))
      .slice(0, limits.codesPerPost);
    // Moore Tips' pictures are adverts and winning tickets; his codes are text.
    const pictures =
      source.book === 'sportybet' && !codes.length && !ADVERT.test(text)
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
    if (!messages.length) throw new Error('Telegram returned no posts');
    for (const message of messages) {
      if (message.id <= (memory.lastId || 0)) continue;
      addPost(state, source, message);
      memory.lastId = message.id;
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
      if (!slip) return;
      row.state = 'done';
      row.error = null;
      Object.assign(row, { book: 'SportyBet', legs: slip.legs, left: slip.left, odds: slip.odds });
      return;
    }
    const moved = await attempt(row, () => convert(row.code));
    if (!moved) return;
    row.error = null;
    // A second read can find games that SportyBet was too busy to return.
    if (!row.sporty || moved.legs >= row.sporty.legs) takeConversion(row, moved);
    if (moved.missing.length && row.tries < 2) row.nextTry = now() + limits.retryMs;
    else row.state = 'done';
  }

  function takeConversion(row, moved) {
    row.legs = moved.total;
    row.odds = moved.sourceOdds;
    row.sporty = { code: moved.code, url: moved.url, legs: moved.legs, odds: moved.odds };
    row.missing = moved.missing.slice(0, 20);
  }

  async function makeVersion(from, version) {
    const made = await attempt(version, () => edit(from.code, version.target));
    if (!made) return;
    version.state = 'done';
    version.error = null;
    for (const key of ['code', 'url', 'odds', 'legs', 'chance', 'swaps', 'reached', 'newsChecked', 'warnings'])
      version[key] = made[key];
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
    if (sporty.length > 1 && !sporty.some((row) => row.versions.length)) {
      post.whole = { from: sporty.map((row) => row.code), state: 'waiting' };
    }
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
    });
    whole.versions = targets
      .filter((target) => made.odds > target * 1.05)
      .map((target) => ({ target, state: 'waiting' }));
  }

  /** The next thing to do, newest post first. */
  function nextJob(state) {
    const due = (row) => !settled(row) && !(row.nextTry > now());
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
    return null;
  }

  const parts = (post) => {
    const slips = [...post.codes, post.whole].filter(Boolean);
    return [...post.pictures, ...slips, ...slips.flatMap((row) => row.versions || [])];
  };

  function expire(state) {
    for (const post of state.posts) {
      if (now() - Date.parse(post.postedAt) < limits.freshMs) {
        // Given up on while SportyBet was busy: it still has tries left.
        for (const row of parts(post)) {
          if (row.state === 'failed' && /limiting requests/.test(row.error) && row.tries < limits.busyTries) {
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

  const finished = (post) => parts(post).every((row) => settled(row) || row.sporty);

  async function alertPosts(state) {
    let sent = 0;
    for (const post of state.posts) {
      if (post.alerted) continue;
      if (!finished(post) && now() - Date.parse(post.seenAt) < limits.alertWaitMs) continue;
      post.alerted = true;
      const alert = postAlert(post, sources);
      if (alert && announce) {
        sent += await announce(alert).catch((error) => {
          onError('Telegram alerts failed:', error);
          return 0;
        });
      }
      if (!alert || !send) continue;
      for (const id of await store.members(SUBS_KEY)) {
        const record = await store.getJson(subKey(id));
        if (!record?.subscription) {
          await store.removeMember(SUBS_KEY, id);
          continue;
        }
        try {
          await send(record.subscription, JSON.stringify({ ...alert, tag: post.id, url: '/#tipster-feed' }));
          sent += 1;
        } catch (error) {
          // The browser dropped the subscription, so it will never work again.
          if ([404, 410].includes(error?.statusCode)) {
            await store.removeMember(SUBS_KEY, id);
            await store.remove(subKey(id));
          } else onError('Tipster alert failed:', error);
        }
      }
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
          targets: source.targets,
          checkedAt: memory.checkedAt || null,
          problem: memory.problem || null,
        };
      }),
      // Posts that turned out to hold no slip are kept only to skip them next time.
      posts: state.posts
        .filter((post) => post.codes.length || post.pictures.some((row) => row.state !== 'skipped'))
        .map((post) => ({
          id: post.id,
          source: post.source,
          url: post.url,
          postedAt: post.postedAt,
          text: post.text,
          codes: post.codes,
          whole: post.whole || null,
          ready: post.alerted || finished(post),
          working: !finished(post),
          pictureError: post.pictures.find((row) => row.state === 'failed')?.error || null,
          alert: postAlert(post, sources),
        })),
      pictures: Boolean(readPicture),
      push: Boolean(send),
    };
  }

  return {
    async list() {
      return view(await load());
    },

    /** One round: look for new posts, then work through what is waiting. */
    async tick() {
      // Most calls find nothing to do, and those cost one read.
      const seen = await load();
      const scanDue = sources.some(
        ({ id }) => !(now() - Date.parse(seen.sources[id]?.triedAt || '') < limits.scanEveryMs),
      );
      if (!scanDue && !nextJob(seen) && seen.posts.every((post) => post.alerted || !finished(post))) return view(seen);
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
        const sent = await alertPosts(state);
        await save(state);
        return { ...view(state), jobs, sent };
      } finally {
        await release();
      }
    },

    async subscribe(id, subscription) {
      await store.setJson(subKey(id), { subscription, createdAt: iso() });
      await store.addMember(SUBS_KEY, id);
    },

    async unsubscribe(id) {
      await store.removeMember(SUBS_KEY, id);
      await store.remove(subKey(id));
    },

    async subscribed(id) {
      return Boolean(await store.getJson(subKey(id)));
    },
  };
}

/** What a notification says about a post, or null when there is nothing to say. */
export function postAlert(post, sources = FEED_SOURCES) {
  const source = sources.find((row) => row.id === post.source);
  if (!source || (!post.codes.length && !post.pictures.some((row) => row.state === 'failed'))) return null;
  if (!post.codes.length) return { title: `${source.name} posted a slip`, body: 'Its code could not be read.' };
  const lines = post.codes.map((row) => {
    if (row.sporty) {
      return `${row.code} → SportyBet ${row.sporty.code} (${row.sporty.legs} of ${games(row.legs)}, ${odds(row.sporty.odds)} odds)`;
    }
    if (row.state !== 'done') return `${row.book || 'Code'} ${row.code}`;
    if (!row.left) return `${row.code} (its games have started)`;
    return `${row.code} (${games(row.legs)}, ${odds(row.odds)} odds)`;
  });
  const versions = [...post.codes, post.whole]
    .filter(Boolean)
    .flatMap((row) =>
      (row.versions || [])
        .filter((version) => version.state === 'done')
        .map((version) => `${short(version.target)} odds: ${version.code}`),
    );
  return {
    title: `${source.name} posted ${post.codes.length === 1 ? 'a code' : `${post.codes.length} codes`}`,
    body: [...versions, ...lines].join('\n').slice(0, 400),
  };
}
