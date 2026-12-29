/* Tipster records.
 *
 * Picks come from three places:
 *   - public Telegram channels, read from their t.me/s/<channel> preview, with
 *     Telegram's own post times;
 *   - X posts added by link, read through X's public oEmbed endpoint, with the
 *     post time taken from the post id itself;
 *   - people posting their own SportyBet codes here, timed on arrival.
 *
 * A pick only counts if it was posted before its first leg kicked off, and it
 * settles from SportyBet's own result fields. Records are level-stakes: one
 * unit per slip, so a 50-odds winner and a 2-odds winner are not weighted by
 * whatever the tipster claims to have staked.
 */

import { addKinds, countPicks, kindRows, slipScore } from './slip-results.js';

const KEY_PREFIX = 'sport-analyst:tipsters';
const MAX_PICKS = 400;
const SCAN_VALIDATIONS = 8;
const SETTLE_BUDGET = 12;
// A lost slip still has games to come; its other picks are read when they end.
const SCORE_EVERY_MS = 3 * 3_600_000;
const SCORE_FOR_MS = 14 * 86_400_000;
const TWITTER_EPOCH = 1288834974657n;

export const HANDLE_SHAPE = /^[a-z0-9_]{3,32}$/;
const TELEGRAM_SHAPE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

/* ------------------------------------------------------------------ store */

/** Upstash Redis over its REST API: works from any serverless runtime. */
export function createRedisStore({ url, token, fetchImpl = globalThis.fetch }) {
  const endpoint = String(url || '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(endpoint) || !token) throw new Error('Upstash Redis URL and token are required');
  const command = async (...args) => {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(5000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.error) throw new Error(`Redis ${args[0]} failed`);
    return payload.result;
  };
  return {
    async getJson(key) {
      const raw = await command('GET', key);
      return raw ? JSON.parse(raw) : null;
    },
    async setJson(key, value) {
      await command('SET', key, JSON.stringify(value));
    },
    async addMember(key, member) {
      await command('SADD', key, member);
    },
    async members(key) {
      return (await command('SMEMBERS', key)) || [];
    },
    async append(key, value) {
      await command('RPUSH', key, JSON.stringify(value));
    },
    async list(key) {
      return ((await command('LRANGE', key, 0, -1)) || []).map((raw) => JSON.parse(raw));
    },
    async setJsonEx(key, value, seconds) {
      await command('SET', key, JSON.stringify(value), 'EX', String(Math.max(1, Math.round(seconds))));
    },
    /** Counts a call in a fixed window. The expiry is set on the first count so
     * a daily budget resets by itself. */
    async incr(key, ttlSeconds = null) {
      const count = Number(await command('INCR', key));
      if (count === 1 && ttlSeconds) await command('EXPIRE', key, String(Math.max(1, Math.round(ttlSeconds))));
      return count;
    },
    async removeMember(key, member) {
      await command('SREM', key, member);
    },
    async remove(key) {
      await command('DEL', key);
    },
  };
}

/** For tests and local runs without Redis. */
export function createMemoryStore() {
  const values = new Map();
  const sets = new Map();
  const lists = new Map();
  return {
    async getJson(key) {
      return values.has(key) ? structuredClone(values.get(key)) : null;
    },
    async setJson(key, value) {
      values.set(key, structuredClone(value));
    },
    async addMember(key, member) {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key).add(member);
    },
    async members(key) {
      return [...(sets.get(key) || [])];
    },
    async append(key, value) {
      if (!lists.has(key)) lists.set(key, []);
      lists.get(key).push(structuredClone(value));
    },
    async list(key) {
      return structuredClone(lists.get(key) || []);
    },
    async setJsonEx(key, value) {
      values.set(key, structuredClone(value));
    },
    async incr(key) {
      const next = (values.get(`incr:${key}`) || 0) + 1;
      values.set(`incr:${key}`, next);
      return next;
    },
    async removeMember(key, member) {
      sets.get(key)?.delete(member);
    },
    async remove(key) {
      values.delete(key);
      lists.delete(key);
      sets.delete(key);
    },
  };
}

export function storeFromEnv(env) {
  if (env?.TIPSTER_STORE) return env.TIPSTER_STORE;
  if (env?.UPSTASH_REDIS_REST_URL && env?.UPSTASH_REDIS_REST_TOKEN) {
    return createRedisStore({ url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN });
  }
  return null;
}

/* ---------------------------------------------------------------- parsing */

export function normaliseHandle(value) {
  return String(value || '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();
}

/** Post time from an X/Twitter status id (a snowflake since late 2010). */
export function xPostTime(statusId) {
  try {
    const id = BigInt(statusId);
    if (id < 30_000_000_000_000_000n) return null;
    return new Date(Number((id >> 22n) + TWITTER_EPOCH)).toISOString();
  } catch {
    return null;
  }
}

export function parseXUrl(value) {
  const match = String(value || '').match(
    /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{6,25})/i,
  );
  return match ? { user: match[1], statusId: match[2] } : null;
}

const decodeEntities = (text) =>
  String(text || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&mdash;/g, '—')
    .replace(/&nbsp;/g, ' ');

/** Booking-code candidates in free text: shareCode links first, then short
 * upper-case tokens with both a letter and a digit. They are only candidates
 * until SportyBet resolves them. */
export function codeCandidates(text) {
  const raw = String(text || '');
  const found = [];
  const add = (match, code = match[1]) => found.push({ at: match.index + match[0].lastIndexOf(match[1]), code });
  for (const match of raw.matchAll(/shareCode=([A-Za-z0-9]{4,12})/gi)) add(match, match[1].toUpperCase());
  const links = found.length;
  for (const match of raw.matchAll(/(?<![A-Za-z0-9])([A-Z0-9]{5,10})(?![A-Za-z0-9])/g)) {
    const token = match[1];
    if (/[A-Z]/.test(token) && /\d/.test(token) && !/^\d+[KM]$/.test(token)) add(match);
  }
  // Some codes are letters only, so those count only where a post labels them:
  // "105 odds - SZJYLE", "Code: SZJYLE".
  for (const match of raw.matchAll(/\b(?:odds|code)\s*[-–:]\s*([A-Z0-9]{6,8})(?![A-Za-z0-9])/gi)) {
    if (/^[A-Z0-9]*[A-Z][A-Z0-9]*$/.test(match[1])) add(match);
  }
  const inOrder = [...found.slice(0, links), ...found.slice(links).sort((a, b) => a.at - b.at)];
  return [...new Set(inOrder.map((row) => row.code))];
}

/** Messages from a t.me/s/<channel> preview page, oldest first. */
export function parseTelegramPreview(html, channel) {
  const messages = [];
  const blocks = String(html || '')
    .split('class="tgme_widget_message_wrap')
    .slice(1);
  for (const block of blocks) {
    const post = block.match(/data-post="([^"]+)"/)?.[1];
    const time = block.match(/<time datetime="([^"]+)"/)?.[1];
    const textHtml = block.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/)?.[1] || '';
    const links = [...block.matchAll(/href="([^"]*shareCode=[^"]*)"/gi)].map((m) => m[1]).join(' ');
    if (!post || !time) continue;
    const id = Number(post.split('/').pop());
    if (!Number.isFinite(id)) continue;
    const photos = [...block.matchAll(/tgme_widget_message_photo_wrap[^>]*background-image:url\('([^']+)'\)/g)].map(
      (match) => match[1],
    );
    messages.push({
      id,
      url: `https://t.me/${channel}/${id}`,
      postedAt: new Date(time).toISOString(),
      text: `${decodeEntities(textHtml)} ${links}`.trim(),
      photos,
    });
  }
  return messages.sort((a, b) => a.id - b.id);
}

/* ---------------------------------------------------------------- records */

const tipsterKey = (handle) => `${KEY_PREFIX}:t:${handle}`;
const indexKey = `${KEY_PREFIX}:index`;

/** Level-stakes record over picks that were posted before kickoff. */
export function tipsterStats(picks, { since = null } = {}) {
  const counted = picks.filter((pick) => pick.valid && (!since || pick.postedAt >= since));
  const settled = counted.filter((pick) => ['won', 'lost', 'push'].includes(pick.status));
  const won = settled.filter((pick) => pick.status === 'won');
  const staked = settled.filter((pick) => pick.status !== 'push').length;
  // ROI needs the price as posted. A pick first read after its matches began
  // (a channel post seen late) still counts for win rate, not for ROI.
  const priced = settled.filter((pick) => pick.priced !== false && pick.status !== 'push');
  const profit = priced.reduce((sum, pick) => {
    if (pick.status === 'won') return sum + ((pick.settledOdds || pick.odds || 1) - 1);
    return sum - 1;
  }, 0);
  return {
    picks: counted.length,
    settled: settled.length,
    won: won.length,
    lost: settled.filter((pick) => pick.status === 'lost').length,
    open: counted.filter((pick) => pick.status === 'open').length,
    winRate: staked ? Number(((won.length / staked) * 100).toFixed(1)) : null,
    profitUnits: Number(profit.toFixed(2)),
    roi: priced.length ? Number(((profit / priced.length) * 100).toFixed(1)) : null,
    roiSlips: priced.length,
    averageOdds: (() => {
      const rows = counted.filter((pick) => pick.priced !== false);
      return rows.length
        ? Number((rows.reduce((sum, pick) => sum + (pick.odds || 0), 0) / rows.length).toFixed(2))
        : null;
    })(),
    late: picks.filter((pick) => !pick.valid && (!since || pick.postedAt >= since)).length,
  };
}

const BANDS = [
  ['Under 10', 10],
  ['10 to 100', 100],
  ['100 to 1,000', 1000],
  ['Over 1,000', Infinity],
];

/** What a punter's page says beyond won and lost. */
export function tipsterInsights({ picks, book }) {
  const counted = picks.filter((pick) => pick.valid && ['won', 'lost'].includes(pick.status));
  const priced = counted.filter((pick) => pick.priced !== false && pick.odds > 1);
  const bands = BANDS.map(([label, top], index) => {
    const from = index ? BANDS[index - 1][1] : 0;
    const { settled, won, roi } = tipsterStats(priced.filter((pick) => pick.odds >= from && pick.odds < top));
    return { label, slips: settled, won, roi };
  }).filter((band) => band.slips);
  const scored = counted.filter((pick) => pick.scored);
  const lost = scored.filter((pick) => pick.status === 'lost');
  // Counted once each: punters often put one pick on several codes.
  const kinds = kindRows(book?.kinds || {});
  return {
    bands,
    kinds,
    right: kinds.reduce((sum, row) => sum + row.won, 0),
    played: kinds.reduce((sum, row) => sum + row.picks, 0),
    lost: lost.length,
    lostByOne: lost.filter((pick) => pick.score.wrong === 1).length,
  };
}

/** Start of the current month in Lagos time (UTC+1), as an ISO string. */
export function monthStart(now = Date.now()) {
  const lagos = new Date(now + 3_600_000);
  return new Date(Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), 1) - 3_600_000).toISOString();
}

function summary(tipster, now = Date.now()) {
  return {
    handle: tipster.handle,
    name: tipster.name,
    source: tipster.source,
    url: tipster.url || null,
    lastScan: tipster.lastScan || null,
    allTime: tipsterStats(tipster.picks),
    thisMonth: tipsterStats(tipster.picks, { since: monthStart(now) }),
  };
}

/* ---------------------------------------------------------------- service */

/**
 * deps.fetchShare(code) → raw SportyBet share payload `data` or null
 * deps.settle(events, selections) → settleShareEvents result
 * deps.fetchText(url) → response text or throws
 * deps.fetchJson(url) → parsed JSON or throws
 */
export function createTipsterService({ store, fetchShare, settle, fetchText, fetchJson, now = () => Date.now() }) {
  const load = (handle) => store.getJson(tipsterKey(handle));
  const save = async (tipster) => {
    tipster.picks = tipster.picks.slice(-MAX_PICKS);
    await store.setJson(tipsterKey(tipster.handle), tipster);
    await store.addMember(indexKey, tipster.handle);
  };

  /** Reads a code from SportyBet and dates its first kickoff. */
  async function readPick(code, postedAt, sourceUrl) {
    const data = await fetchShare(code).catch(() => null);
    const events = (Array.isArray(data?.outcomes) ? data.outcomes : []).filter(Boolean);
    if (!events.length) return null;
    const kickoffs = events.map((event) => Number(event.estimateStartTime)).filter(Number.isFinite);
    const firstKickoff = kickoffs.length ? new Date(Math.min(...kickoffs)).toISOString() : null;
    const selections = data.ticket?.selections || data.ticket?.bets || [];
    const settled = settle(events, selections);
    const odds = Number(settled.legs.reduce((total, leg) => total * (leg.odds || 1), 1).toFixed(2));
    const valid = Boolean(firstKickoff) && Date.parse(postedAt) < Date.parse(firstKickoff);
    // Read before kickoff, the share prices are the real pre-match prices.
    const priced = Boolean(firstKickoff) && now() < Date.parse(firstKickoff);
    return {
      code,
      postedAt,
      sourceUrl: sourceUrl || null,
      firstKickoff,
      legs: settled.legs.length,
      // Prices as posted: once a market settles, SportyBet's share data no
      // longer carries the pre-match price.
      legOdds: settled.legs.map((leg) => leg.odds || 1),
      odds: priced ? odds : null,
      priced,
      valid,
      reason: valid ? null : 'Posted after the first leg kicked off, so it is not counted.',
      status: settled.status,
      settledOdds: priced ? postedOdds({ legOdds: settled.legs.map((leg) => leg.odds || 1), odds }, settled) : null,
      settledAt: ['won', 'lost', 'push'].includes(settled.status) ? new Date(now()).toISOString() : null,
    };
  }

  /** Lost slips are read on until every game is over, to learn from each pick. */
  const wantsScore = (pick) =>
    ['won', 'lost'].includes(pick.status) &&
    !pick.scored &&
    now() - Date.parse(pick.firstKickoff || '') < SCORE_FOR_MS &&
    !(now() - Date.parse(pick.checkedAt || '') < SCORE_EVERY_MS);

  function keepScore(tipster, pick, result) {
    pick.score = slipScore(result);
    if (pick.score.left || pick.scored) return;
    pick.scored = true;
    // Prices are known only for a slip read before its games, leg for leg.
    const known = pick.priced !== false && pick.legOdds?.length === result.legs.length;
    tipster.book = countPicks(tipster.book, result.legs, known ? pick.legOdds : []);
  }

  /** Settles a few open picks per call, the longest unchecked first, so a slip
   * that never settles does not hold up the others. */
  async function settleOpen(tipster, budget = SETTLE_BUDGET) {
    let used = 0;
    const open = tipster.picks
      .filter((pick) => pick.status === 'open' || pick.status === 'manual')
      .filter((pick) => !(pick.firstKickoff && Date.parse(pick.firstKickoff) > now()))
      .sort((a, b) => (a.checkedAt || '').localeCompare(b.checkedAt || ''));
    for (const pick of [...open, ...tipster.picks.filter(wantsScore)]) {
      if (used >= budget) break;
      used += 1;
      pick.checkedAt = new Date(now()).toISOString();
      const data = await fetchShare(pick.code).catch(() => null);
      const events = (Array.isArray(data?.outcomes) ? data.outcomes : []).filter(Boolean);
      if (!events.length) continue;
      const result = settle(events, data.ticket?.selections || data.ticket?.bets || []);
      keepScore(tipster, pick, result);
      if (pick.status === 'won' || pick.status === 'lost') continue;
      if (['won', 'lost', 'push'].includes(result.status)) {
        pick.status = result.status;
        pick.settledOdds = postedOdds(pick, result);
        pick.settledAt = new Date(now()).toISOString();
      } else if (result.status === 'manual') {
        pick.status = 'manual';
      }
    }
    return used;
  }

  async function scanTelegram(tipster) {
    const html = await fetchText(`https://t.me/s/${tipster.channel}`);
    const messages = parseTelegramPreview(html, tipster.channel).filter((m) => m.id > (tipster.lastMessageId || 0));
    const known = new Set(tipster.picks.map((pick) => pick.code));
    let validations = 0;
    for (const message of messages) {
      const candidates = codeCandidates(message.text).filter((code) => !known.has(code));
      if (validations + candidates.length > SCAN_VALIDATIONS && validations > 0) break;
      for (const code of candidates) {
        validations += 1;
        const pick = await readPick(code, message.postedAt, message.url);
        if (pick) {
          tipster.picks.push(pick);
          known.add(code);
        }
      }
      tipster.lastMessageId = message.id;
    }
    tipster.lastScan = new Date(now()).toISOString();
    return validations;
  }

  const sortedSummaries = (rows) =>
    rows.map((tipster) => summary(tipster, now())).sort((a, b) => (b.allTime.settled || 0) - (a.allTime.settled || 0));

  const newChannel = (handle, channel, name) => ({
    handle,
    name,
    source: 'telegram',
    channel,
    url: `https://t.me/${channel}`,
    createdAt: new Date(now()).toISOString(),
    lastMessageId: 0,
    picks: [],
  });

  return {
    /**
     * Keeps the record of a punter whose posts the feed already reads. codes are
     * { code, postedAt, url } the feed found, some of them inside pictures, which
     * a channel's text alone would miss.
     */
    async track({ channel, name, codes = [] }) {
      const handle = normaliseHandle(channel);
      const tipster = (await load(handle)) || newChannel(handle, channel, name);
      tipster.name = name;
      let used = await scanTelegram(tipster).catch(() => 0);
      const known = new Set(tipster.picks.map((pick) => pick.code));
      for (const row of codes) {
        if (used >= SCAN_VALIDATIONS) break;
        if (known.has(row.code)) continue;
        used += 1;
        const pick = await readPick(row.code, row.postedAt, row.url);
        if (pick) tipster.picks.push(pick);
      }
      tipster.picks.sort((a, b) => (a.postedAt < b.postedAt ? -1 : 1));
      await settleOpen(tipster);
      await save(tipster);
      const results = Object.fromEntries(
        tipster.picks.map((pick) => [
          pick.code,
          {
            status: pick.status,
            settledAt: pick.settledAt || null,
            odds: pick.settledOdds || null,
            score: pick.score || null,
          },
        ]),
      );
      return { stats: summary(tipster, now()).allTime, results };
    },

    async list() {
      const handles = await store.members(indexKey);
      const rows = (await Promise.all(handles.map((handle) => load(handle)))).filter(Boolean);
      return sortedSummaries(rows);
    },

    /** Every kind of bet the punters used, counted pick by pick. */
    async kinds() {
      const handles = await store.members(indexKey);
      const rows = (await Promise.all(handles.map((handle) => load(handle)))).filter(Boolean);
      return addKinds(rows.filter((tipster) => tipster.source !== 'site').map((tipster) => tipster.book));
    },

    /** The list, with what their settled picks have in common. */
    async overview() {
      const handles = await store.members(indexKey);
      const rows = (await Promise.all(handles.map((handle) => load(handle)))).filter(Boolean);
      const punters = rows.filter((tipster) => tipster.source !== 'site');
      const finished = punters.flatMap((tipster) => tipster.picks.filter((pick) => pick.valid && pick.scored));
      return {
        tipsters: sortedSummaries(rows),
        kinds: kindRows(addKinds(punters.map((tipster) => tipster.book))),
        finished: finished.length,
        lostByOne: finished.filter((pick) => pick.score?.wrong === 1).length,
      };
    },

    async get(handle, { refresh = false } = {}) {
      const tipster = await load(normaliseHandle(handle));
      if (!tipster) return null;
      if (refresh) {
        const stale = !tipster.lastScan || now() - Date.parse(tipster.lastScan) > 15 * 60 * 1000;
        if (tipster.source === 'telegram' && stale) await scanTelegram(tipster).catch(() => null);
        await settleOpen(tipster);
        if (tipster.source !== 'telegram') tipster.lastScan = new Date(now()).toISOString();
        await save(tipster);
      }
      return {
        ...summary(tipster, now()),
        insights: tipsterInsights(tipster),
        picks: tipster.picks.slice().reverse(),
      };
    },

    /** Finds a tipster by handle or display name, for Ask. */
    async find(name) {
      const wanted = normaliseHandle(name);
      const direct = (await load(wanted)) || (await load(`x_${wanted}`));
      if (direct) return this.get(direct.handle, { refresh: true });
      const all = await this.list();
      const hit = all.find((row) => normaliseHandle(row.name) === wanted);
      return hit ? this.get(hit.handle, { refresh: true }) : null;
    },

    async followTelegram(channelInput) {
      const channel = String(channelInput || '')
        .trim()
        .replace(/^https?:\/\/t\.me\/(?:s\/)?/i, '')
        .replace(/^@/, '')
        .split(/[/?#]/)[0];
      if (!TELEGRAM_SHAPE.test(channel)) throw new Error('That is not a public Telegram channel name.');
      const handle = normaliseHandle(channel);
      const existing = await load(handle);
      if (existing) return this.get(handle, { refresh: true });
      const tipster = newChannel(handle, channel, channel);
      await scanTelegram(tipster);
      await save(tipster);
      return this.get(handle);
    },

    async addXPost(postUrl) {
      const parsed = parseXUrl(postUrl);
      if (!parsed) throw new Error('Paste the link to a single X post, like https://x.com/name/status/123….');
      const postedAt = xPostTime(parsed.statusId);
      if (!postedAt) throw new Error('That post is too old to date reliably.');
      const embed = await fetchJson(
        `https://publish.twitter.com/oembed?omit_script=1&url=${encodeURIComponent(`https://x.com/${parsed.user}/status/${parsed.statusId}`)}`,
      );
      const author = String(embed?.author_url || '')
        .split('/')
        .pop();
      if (!author) throw new Error('X did not return that post. It may be private or deleted.');
      const codes = codeCandidates(decodeEntities(embed.html)).slice(0, 4);
      if (!codes.length) throw new Error('No booking code was found in that post.');
      const handle = `x_${normaliseHandle(author)}`.slice(0, 32);
      const tipster = (await load(handle)) || {
        handle,
        name: `@${author}`,
        source: 'x',
        url: `https://x.com/${author}`,
        createdAt: new Date(now()).toISOString(),
        picks: [],
      };
      const sourceUrl = `https://x.com/${author}/status/${parsed.statusId}`;
      const added = [];
      for (const code of codes) {
        if (tipster.picks.some((pick) => pick.code === code)) continue;
        const pick = await readPick(code, postedAt, sourceUrl);
        if (pick) {
          tipster.picks.push(pick);
          added.push(pick);
        }
      }
      if (!added.length && !tipster.picks.length) throw new Error('None of the codes in that post open on SportyBet.');
      tipster.picks.sort((a, b) => (a.postedAt < b.postedAt ? -1 : 1));
      await save(tipster);
      return { tipster: await this.get(handle), added };
    },

    /** A site user posts a code. The first post on a handle returns a key that
     * must accompany later posts, so nobody else can post under it. */
    async postOwn({ handle: rawHandle, code, key }) {
      const handle = normaliseHandle(rawHandle);
      if (!HANDLE_SHAPE.test(handle) || handle.startsWith('x_')) {
        throw new Error('Handles are 3–32 letters, numbers or underscores.');
      }
      let tipster = await load(handle);
      let newKey = null;
      if (tipster && tipster.source !== 'site') throw new Error('That handle belongs to a followed channel.');
      if (tipster) {
        if (!key || (await sha256(key)) !== tipster.keyHash)
          throw new Error('That handle is taken. Use its posting key.');
      } else {
        newKey = randomKey();
        tipster = {
          handle,
          name: rawHandle.trim().replace(/^@/, ''),
          source: 'site',
          keyHash: await sha256(newKey),
          createdAt: new Date(now()).toISOString(),
          picks: [],
        };
      }
      if (tipster.picks.some((pick) => pick.code === code)) throw new Error('That code is already on this record.');
      const pick = await readPick(code, new Date(now()).toISOString(), null);
      if (!pick) throw new Error('SportyBet could not open that code.');
      if (!pick.valid) throw new Error('A match on that code has already kicked off. Post codes before kickoff.');
      tipster.picks.push(pick);
      await save(tipster);
      return { tipster: await this.get(handle), pick, key: newKey };
    },

    /** Scheduled sweep: rescans channels and settles picks across tipsters. */
    async refreshAll({ budget = 40 } = {}) {
      const handles = await store.members(indexKey);
      let used = 0;
      for (const handle of handles) {
        if (used >= budget) break;
        const tipster = await load(handle);
        if (!tipster) continue;
        if (tipster.source === 'telegram') used += 1 + (await scanTelegram(tipster).catch(() => 0));
        used += await settleOpen(tipster, Math.max(0, Math.min(SETTLE_BUDGET, budget - used)));
        await save(tipster);
      }
      return { tipsters: handles.length, requests: used };
    },
  };
}

/** Winning-slip odds from the prices recorded at posting: void legs pay at
 * 1.00, so they drop out of the product. */
export function postedOdds(pick, result) {
  if (result.status !== 'won') return null;
  const legOdds = Array.isArray(pick.legOdds) ? pick.legOdds : null;
  if (!legOdds || legOdds.length !== result.legs.length) return pick.odds || null;
  const product = result.legs.reduce((total, leg, index) => total * (leg.result === 'won' ? legOdds[index] : 1), 1);
  return Number(product.toFixed(2));
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
