/**
 * Sport Analyst — request router (runs on Vercel via vercel-proxy.js)
 *
 * Football-first research. Prices come from SportyBet's Nigerian 1X2 feed;
 * The Odds API and ESPN are fallbacks / extra books.
 *
 * Routes
 *   GET  /api/health                 capability probe
 *   GET  /api/odds?sport=epl         upcoming events + real bookmaker prices
 *   POST /api/research               grounded event research (+ optional AI narrative)
 *   POST /api/convert                slip translation / combined-odds rebuild
 *   POST /api/slip                   resolve a booking code into legs, with per-leg research
 *   POST /api/edit                   swap a code's picks for better value and aim it at a target price
 *   GET  /api/edit/score             settled record of old picks against the picks that replaced them
 *   POST /api/plan                   slips for a stake and the amount wanted, or for a code's payout
 *   POST /api/plan/code              book one planned slip
 *   POST /api/sync                   { action: save|load|remove, id }: a person's things, locked by their own code
 *   POST /api/slips/check            open slips side by side: worth, shared matches, prices, team news
 *   GET  /api/games-open             NBA games in the next days, and whether SportyBet sells them yet
 *   POST /api/settle                 settle a logged bet from its SportyBet code's results
 *   *                                static assets from ./public
 *
 * Design rule: every number returned to the client is computed here from a
 * fetched feed. The language model only narrates; it never supplies
 * probabilities, prices or edges. That is what keeps the research honest.
 */

import { Buffer } from 'node:buffer';
import { createTipsterService, monthStart, storeFromEnv } from './tipsters.js';
import {
  EDIT_ID,
  EDIT_LIMITS,
  EDIT_MARKETS,
  FAMILY_LABELS,
  choosePicks,
  createEditScorecard,
  currentPick,
  isLikely,
  legsForTarget,
  slipNumbers,
  swapOptions,
} from './edit.js';
import {
  createLedger,
  ledgerCsv,
  ledgerDay,
  marketRecord,
  resultAdjustments,
  selectionKey as ledgerSelectionKey,
  settleFromCards,
  settleFromScore,
} from './ledger.js';
import { fitStreakModel, streakModelChance } from './streak-model.js';
import { lessonPoints, signPoints, signReport } from './lessons.js';
import {
  bookChance,
  fitGoalRates,
  liveStateFromSporty,
  matchApiFixture,
  modelChance,
  normaliseApiFixture,
  normaliseApiResults,
  normaliseInjuries,
  normaliseSportyMarkets,
  pickStatus,
  slipStatus,
  streakWarning,
} from './live.js';
import { marketKey } from './public/market-name.js';
import { cleanSubscription, createPushHub, subscriptionId } from './push.js';
import { createTipsterFeed } from './tipster-feed.js';
import { checkSlip, createKickoffWatch } from './kickoff-check.js';
import { MAX_SYNC_DATA, createSync } from './sync.js';
import { createSchedule } from './schedule.js';
import { kindLessons, slipScore } from './slip-results.js';
import { createTelegramBot } from './telegram-bot.js';
import { joinPieces, readingCheck } from './public/slip-picture.js';
import { PICKS_PROMPT, PICK_MARKETS, matchPick, pictureLegs, pricesAgree, readPicksReply } from './pick-match.js';
import { readBonusPlan } from './bonus.js';
import { CARD_LIMITS, CARD_MARKETS, cardOption, cardReasons, sellsBothCarded } from './cards.js';
import { DRAW_LIMITS, drawOption, drawReasons, formBook, parseDrawAsk, rankDraws, resultRows } from './draws.js';
import { NBA_LIMITS, findNbaGame, nbaOptions, readNbaGames, readNbaInjuries } from './nba.js';
import { createTeamNews, newsForPick, newsLeague } from './team-news.js';
import {
  PLAN_LIMITS,
  PLAN_MARKETS,
  fewestGames,
  planOptions,
  slipOverlaps,
  slipWorth,
  slipsForPayout,
} from './value.js';
import {
  STREAK_LIMITS,
  formSide,
  goalOrderFromEspn,
  isOpenBigMatch,
  isStreakMarket,
  streakRead,
  streakRulePoints,
} from './streak.js';

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports';
const ODDS_BASE = 'https://api.the-odds-api.com/v4';

/**
 * League registry, football first.
 * `sporty` is the SportyBet (Betradar) tournament id on its Nigerian feed;
 * `odds` is the matching The Odds API sport key.
 */
const LEAGUES = {
  epl: { label: 'Premier League', sport: 'soccer', espn: 'eng.1', odds: 'soccer_epl', sporty: 17 },
  laliga: { label: 'La Liga', sport: 'soccer', espn: 'esp.1', odds: 'soccer_spain_la_liga', sporty: 8 },
  seriea: { label: 'Serie A', sport: 'soccer', espn: 'ita.1', odds: 'soccer_italy_serie_a', sporty: 23 },
  bundesliga: { label: 'Bundesliga', sport: 'soccer', espn: 'ger.1', odds: 'soccer_germany_bundesliga', sporty: 35 },
  ligue1: { label: 'Ligue 1', sport: 'soccer', espn: 'fra.1', odds: 'soccer_france_ligue_one', sporty: 34 },
  ucl: {
    label: 'Champions League',
    sport: 'soccer',
    espn: 'uefa.champions',
    odds: 'soccer_uefa_champs_league',
    sporty: 7,
  },
  uel: { label: 'Europa League', sport: 'soccer', espn: 'uefa.europa', odds: 'soccer_uefa_europa_league', sporty: 679 },
  norway: { label: 'Eliteserien', sport: 'soccer', espn: 'nor.1', odds: null, sporty: 20 },
  eredivisie: { label: 'Eredivisie', sport: 'soccer', espn: 'ned.1', odds: null, sporty: 37 },
  belgium: { label: 'Belgian Pro League', sport: 'soccer', espn: 'bel.1', odds: null, sporty: 38 },
  mls: { label: 'MLS', sport: 'soccer', espn: 'usa.1', odds: null, sporty: 242 },
  saudi: { label: 'Saudi Pro League', sport: 'soccer', espn: 'ksa.1', odds: null, sporty: 955 },
  championship: { label: 'Championship', sport: 'soccer', espn: 'eng.2', odds: null, sporty: 18 },
  greece: { label: 'Greek Super League', sport: 'soccer', espn: 'gre.1', odds: null, sporty: 185 },
  ukraine: { label: 'Ukrainian Premier League', sport: 'soccer', espn: 'ukr.1', odds: null, sporty: 218 },
  portugal: { label: 'Portuguese Primeira Liga', sport: 'soccer', espn: 'por.1', odds: null, sporty: 238 },
  turkey: { label: 'Turkish Super Lig', sport: 'soccer', espn: 'tur.1', odds: null, sporty: 52 },
  scotland: { label: 'Scottish Premiership', sport: 'soccer', espn: 'sco.1', odds: null, sporty: 36 },
  austria: { label: 'Austrian Bundesliga', sport: 'soccer', espn: 'aut.1', odds: null, sporty: 45 },
  switzerland: { label: 'Swiss Super League', sport: 'soccer', espn: 'sui.1', odds: null, sporty: 215 },
  denmark: { label: 'Danish Superliga', sport: 'soccer', espn: 'den.1', odds: null, sporty: 39 },
  sweden: { label: 'Swedish Allsvenskan', sport: 'soccer', espn: 'swe.1', odds: null, sporty: 40 },
  poland: { label: 'Polish Ekstraklasa', sport: 'soccer', espn: 'pol.1', odds: null, sporty: 202 },
  nba: { label: 'NBA', sport: 'basketball', espn: 'nba', odds: 'basketball_nba', sporty: null },
  nfl: { label: 'NFL', sport: 'football', espn: 'nfl', odds: 'americanfootball_nfl', sporty: null },
  mlb: { label: 'MLB', sport: 'baseball', espn: 'mlb', odds: 'baseball_mlb', sporty: null },
  nhl: { label: 'NHL', sport: 'hockey', espn: 'nhl', odds: 'icehockey_nhl', sporty: null },
};

const FOOTBALL_LEAGUES = [
  'epl',
  'laliga',
  'seriea',
  'bundesliga',
  'ligue1',
  'ucl',
  'uel',
  'norway',
  'eredivisie',
  'belgium',
  'mls',
  'saudi',
  'championship',
  'greece',
  'ukraine',
];
const RESEARCH_ONLY_LEAGUES = [
  'portugal',
  'turkey',
  'scotland',
  'austria',
  'switzerland',
  'denmark',
  'sweden',
  'poland',
];
const SLIP_RESEARCH_LEAGUES = [...FOOTBALL_LEAGUES, ...RESEARCH_ONLY_LEAGUES];
const SPORTYBET_BASE = 'https://www.sportybet.com/api/ng/factsCenter';
const SPORTYBET_HEADERS = {
  accept: 'application/json',
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  referer: 'https://www.sportybet.com/ng/',
  origin: 'https://www.sportybet.com',
};

const MAX_RESEARCH_BODY = 4096;
/** Room for a whole 50-game slip with its match names and picks. */
const MAX_SLIP_BODY = 48 * 1024;
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
};

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://a.espncdn.com https://site.api.espn.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'cross-origin-opener-policy': 'same-origin',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

/* ------------------------------------------------------------------ cache */

const memo = new Map();
function logError(message, error) {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? 'Unknown error');
  const safeDetail = detail
    .replace(/\b(api[_-]?key|key|token|access[_-]?token|secret)=([^\s&"'<>]*)/gi, '$1=[redacted]')
    .replace(/\bbot\d+:[\w-]+/gi, 'bot[redacted]')
    .replace(/(authorization:\s*bearer\s+|bearer\s+)[^\s,;]+/gi, '$1[redacted]');
  console.error(message, safeDetail.slice(0, 600));
}

function memoGet(key) {
  const hit = memo.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    memo.delete(key);
    return null;
  }
  return hit.value;
}
function memoTimestamp(key) {
  const hit = memo.get(key);
  return hit && hit.expires >= Date.now() ? new Date(hit.storedAt).toISOString() : null;
}
function memoSet(key, value, ttlMs) {
  if (memo.size > 600) {
    let drop = memo.size - 500;
    for (const existing of memo.keys()) {
      if (drop <= 0) break;
      memo.delete(existing);
      drop -= 1;
    }
  }
  const storedAt = Date.now();
  memo.set(key, { value, expires: storedAt + ttlMs, storedAt });
}

/* ------------------------------------------------------------------- odds */

/** American ("-180") or decimal ("2.10") string -> decimal number. */
function toDecimal(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const value = Number(text.replace(/[^0-9.+-]/g, ''));
  if (!Number.isFinite(value) || value === 0) return null;
  const american = /^[+-]/.test(text) || Math.abs(value) >= 100;
  if (!american) return value > 1 ? value : null;
  return value > 0 ? 1 + value / 100 : 1 + 100 / Math.abs(value);
}

function decimalToAmerican(price) {
  if (!Number.isFinite(price) || price <= 1) return null;
  const value = price >= 2 ? Math.round((price - 1) * 100) : Math.round(-100 / (price - 1));
  return value > 0 ? `+${value}` : String(value);
}

/** No-vig fair probabilities for one bookmaker's prices. */
function fairFromPrices(prices) {
  const keys = Object.keys(prices).filter((k) => Number.isFinite(prices[k]) && prices[k] > 1);
  if (keys.length < 2) return null;
  const implied = {};
  let total = 0;
  for (const key of keys) {
    implied[key] = 1 / prices[key];
    total += implied[key];
  }
  if (!Number.isFinite(total) || total <= 0) return null;
  const fair = {};
  for (const key of keys) fair[key] = implied[key] / total;
  return { fair, implied, margin: total - 1 };
}

/**
 * Consensus + best-price analysis across every collected bookmaker.
 * Consensus is the average vig-free probability, so it is an estimate of the
 * market's true opinion rather than one book's opinion.
 */
export function analyseBooks(books, hasDraw) {
  const outcomes = hasDraw ? ['home', 'draw', 'away'] : ['home', 'away'];
  const usable = books.filter((b) => outcomes.every((k) => Number.isFinite(b[k]) && b[k] > 1));
  if (!usable.length) return null;

  const consensus = {};
  const implied = {};
  const best = {};

  for (const key of outcomes) {
    let fairTotal = 0;
    let impliedTotal = 0;
    let bestPrice = null;
    let bestBook = null;
    for (const book of usable) {
      const calc = fairFromPrices(Object.fromEntries(outcomes.map((k) => [k, book[k]])));
      if (!calc) continue;
      fairTotal += calc.fair[key];
      impliedTotal += calc.implied[key];
      if (bestPrice === null || book[key] > bestPrice) {
        bestPrice = book[key];
        bestBook = book.book;
      }
    }
    consensus[key] = fairTotal / usable.length;
    implied[key] = impliedTotal / usable.length;
    best[key] = { price: bestPrice, book: bestBook };
  }

  const edge = {};
  for (const key of outcomes) {
    edge[key] = consensus[key] * best[key].price - 1;
  }

  // A genuine arbitrage needs the reciprocals of the best prices to sum < 1.
  const bestSum = outcomes.reduce((sum, key) => sum + 1 / best[key].price, 0);
  const arb = { isArb: bestSum < 1, profitPct: (1 / bestSum - 1) * 100, bestSum };

  return {
    outcomes,
    consensus,
    implied,
    best,
    edge,
    arb,
    occurrence: usable.length,
    lineShop: usable.length > 1,
    // One margin per book, averaged. Summing inside the outcome loop counted
    // the first book's margin once per outcome (3x on a 1X2 market).
    averageMargin:
      usable.reduce((sum, book) => {
        const calc = fairFromPrices(Object.fromEntries(outcomes.map((k) => [k, book[k]])));
        return sum + (calc ? calc.margin : 0);
      }, 0) / usable.length,
  };
}

/** Normalise one ESPN scoreboard event into the app's event shape. */
function normaliseEspnEvent(event, key) {
  const league = LEAGUES[key];
  const comp = event.competitions?.[0] || {};
  const competitors = comp.competitors || [];
  const side = (homeAway) => {
    const found = competitors.find((c) => c.homeAway === homeAway);
    if (!found) return null;
    return {
      name: found.team?.displayName || found.team?.name || 'TBD',
      short: found.team?.abbreviation || '',
      logo: found.team?.logo || null,
      score: found.score ?? null,
    };
  };
  const home = side('home');
  const away = side('away');
  if (!home || !away) return null;

  const books = [];
  for (const raw of comp.odds || []) {
    if (!raw || typeof raw !== 'object') continue;
    const ml = raw.moneyline || {};
    const pick = (node) => toDecimal(node?.close?.odds ?? node?.open?.odds ?? node);
    const book = {
      book: raw.provider?.displayName || raw.provider?.name || 'Bookmaker',
      home: pick(ml.home),
      away: pick(ml.away),
      draw: pick(ml.draw),
      spread: raw.details || null,
      total: Number.isFinite(raw.overUnder) ? raw.overUnder : null,
    };
    if (book.home && book.away) books.push(book);
  }

  const hasDraw = books.some((b) => Number.isFinite(b.draw)) || league.sport === 'soccer';
  const market = analyseBooks(books, hasDraw);

  return {
    id: `espn:${key}:${event.id}`,
    source: 'espn',
    league: key,
    leagueLabel: league.label,
    name: event.name || `${away.name} at ${home.name}`,
    start: event.date || comp.date || null,
    status: event.status?.type?.name || null,
    live: Boolean(event.status?.type?.state === 'in'),
    completed: Boolean(event.status?.type?.completed),
    detail: event.status?.type?.shortDetail || event.status?.type?.detail || null,
    home,
    away,
    hasDraw,
    books,
    market,
  };
}

/** Optional multi-bookmaker feed. Requires ODDS_API_KEY. */
async function fetchOddsApi(env, key) {
  const league = LEAGUES[key];
  if (!env.ODDS_API_KEY || !league) return null;
  const cacheKey = `oddsapi:${key}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;

  const url = new URL(`${ODDS_BASE}/sports/${league.odds}/odds`);
  url.searchParams.set('apiKey', env.ODDS_API_KEY);
  url.searchParams.set('regions', env.ODDS_REGIONS || 'uk,eu');
  url.searchParams.set('markets', 'h2h');
  url.searchParams.set('oddsFormat', 'decimal');
  url.searchParams.set('dateFormat', 'iso');

  const res = await fetchWithTimeout(url.toString());
  if (!res.ok) return null;
  const rows = await res.json();
  if (!Array.isArray(rows)) return null;

  const events = rows.map((row) => {
    const books = [];
    for (const book of row.bookmakers || []) {
      const market = (book.markets || []).find((m) => m.key === 'h2h');
      if (!market) continue;
      const prices = { home: null, away: null, draw: null };
      for (const outcome of market.outcomes || []) {
        const price = toDecimal(outcome.price);
        if (outcome.name === row.home_team) prices.home = price;
        else if (outcome.name === row.away_team) prices.away = price;
        else if (String(outcome.name).toLowerCase() === 'draw') prices.draw = price;
      }
      if (prices.home && prices.away) {
        books.push({ book: book.title || book.key, ...prices });
      }
    }
    const hasDraw = books.some((b) => Number.isFinite(b.draw));
    return {
      id: `oddsapi:${key}:${row.id}`,
      source: 'oddsapi',
      league: key,
      leagueLabel: league.label,
      name: `${row.away_team} at ${row.home_team}`,
      start: row.commence_time,
      status: null,
      live: row.commence_time ? new Date(row.commence_time) <= new Date() : false,
      completed: false,
      detail: null,
      home: { name: row.home_team, short: '', logo: null, score: null },
      away: { name: row.away_team, short: '', logo: null, score: null },
      hasDraw,
      books,
      market: analyseBooks(books, hasDraw),
    };
  });

  memoSet(cacheKey, events, 5 * 60 * 1000);
  return events;
}

/**
 * SportyBet Nigeria 1X2 feed. Keyless, one bookmaker, real decimal prices.
 * SportyBet publishes `probability` per outcome, but we de-vig from the prices
 * ourselves so every book is treated identically.
 */
function normaliseSportyEvent(raw, key, label = null) {
  const league = LEAGUES[key];
  const market1 = (raw.markets || []).find((m) => String(m.id) === '1');
  if (!market1) return null;
  const price = (name) => {
    const hit = (market1.outcomes || []).find((o) => String(o.desc || '').toLowerCase() === name);
    return hit ? toDecimal(hit.odds) : null;
  };
  const home = price('home');
  const draw = price('draw');
  const away = price('away');
  if (!home || !away) return null;

  const books = [{ book: 'SportyBet', home, draw, away }];
  const start = Number(raw.estimateStartTime);
  return {
    id: `sporty:${raw.eventId}`,
    source: 'sportybet',
    league: key || 'football',
    leagueLabel: league?.label || label || 'Football',
    tournamentId: raw.sport?.category?.tournament?.id || (league?.sporty ? `sr:tournament:${league.sporty}` : null),
    name: `${raw.homeTeamName} vs ${raw.awayTeamName}`,
    start: Number.isFinite(start) ? new Date(start).toISOString() : null,
    status: raw.matchStatus || null,
    live: Number(raw.status) === 1,
    completed: false,
    detail: raw.matchStatus || null,
    home: { name: raw.homeTeamName || 'Home', short: '', logo: null, score: null },
    away: { name: raw.awayTeamName || 'Away', short: '', logo: null, score: null },
    hasDraw: true,
    books,
    market: analyseBooks(books, true),
  };
}

/** SportyBet's Simulated Reality League and virtual feeds list computer-played
 * matches beside real fixtures. The builder leaves them out: they are not real
 * games and their prices do not follow real team form. */
const VIRTUAL_GAME = /\b(simulated reality|srl|virtual|esports?|e-sports?|cyber)\b/i;
export const isVirtualGame = (event) => VIRTUAL_GAME.test(`${event?.leagueLabel || ''} ${event?.name || ''}`);

const isVirtualRow = (raw, league) =>
  isVirtualGame({ leagueLabel: league, name: `${raw.homeTeamName} vs ${raw.awayTeamName}` });

/** Wait before asking SportyBet once more for a list that came back empty. */
export const LIST_RETRY = { waits: [1200] };
/** Gaps left between requests to SportyBet that follow each other. Tests drop them. */
export const PAUSES = { reprice: 250, resultDays: 3000 };
const RATE_LIMITED = 19411;
const RATE_PAUSE_MS = 30_000;
let pausedUntil = 0;
/** Match pages are counted apart from lists, so they pause on their own. */
let treesPausedUntil = 0;

const isRateLimited = (payload) =>
  Number(payload?.bizCode) === RATE_LIMITED || /rate limit/i.test(String(payload?.message || ''));

/** SportyBet has asked for fewer requests. Every list waits it out. */
class SportyLimitError extends Error {
  constructor() {
    super('SportyBet is limiting requests');
    this.limited = true;
  }
}

/** What to tell someone when a SportyBet list could not be read. */
const listErrorText = (error) =>
  error?.limited
    ? 'SportyBet is limiting requests right now. Try again in a minute.'
    : 'SportyBet could not be reached. Try again shortly.';

/**
 * Reads one SportyBet list. Success with no list on it is not "no games": a
 * limit is reported as one and never retried, and an empty list is asked for
 * once more, then fails when `expect` says there must be something on it.
 */
export async function readSportyList(request, { expect = false } = {}) {
  let empty = null;
  for (let attempt = 0; attempt <= LIST_RETRY.waits.length; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, LIST_RETRY.waits[attempt - 1]));
    if (Date.now() < pausedUntil) throw new SportyLimitError();
    const res = await request();
    if (!res.ok) throw new Error(`SportyBet ${res.status}`);
    const payload = await res.json().catch(() => null);
    const code = payload?.bizCode;
    if (Number(code) === RATE_LIMITED) {
      pausedUntil = Date.now() + RATE_PAUSE_MS;
      throw new SportyLimitError();
    }
    if (!payload?.data || (code !== undefined && Number(code) !== 10000)) {
      throw new Error(
        `SportyBet sent no list (code ${code ?? 'none'}, ${String(payload?.message || '').slice(0, 60)})`,
      );
    }
    const { data } = payload;
    if (Array.isArray(data) ? data.length : data.tournaments?.length) return data;
    empty = data;
  }
  if (expect) throw new Error(`SportyBet sent an empty list (total ${empty.totalNum ?? 'none'})`);
  return empty;
}

/** Lets tests start without a pause or a saved list from the one before. */
export function forgetSportyLists() {
  pausedUntil = 0;
  treesPausedUntil = 0;
  sharedLists.clear();
}

const UPCOMING_PAGE = 100;
const UPCOMING_MAX_PAGES = 8;
const COMPETITIONS_PER_REQUEST = 20;

/** Every match on SportyBet's upcoming football list for a query.
 *
 * The list drops matches without saying so: a page holds at most ten from one
 * competition, and paging can skip a few. Its total is right, though, so when
 * matches are missing every competition on it is read again from the
 * per-competition list, which is complete. That list ignores the time window,
 * so callers filter by kickoff. The first page must load; a later request that
 * fails is logged and skipped. `expect` marks a query that always has games,
 * so an empty answer is an error and not "no games". `onSkip` is called when part
 * of the list could not be read. */
export async function fetchSportyUpcoming(params, { expect = false, onSkip = null } = {}) {
  const read = (url, init = {}, options = {}) =>
    readSportyList(
      () => fetchWithTimeout(url, { ...init, headers: { ...SPORTYBET_HEADERS, ...init.headers } }),
      options,
    );
  const optional = (request) =>
    request.catch((error) => {
      logError('SportyBet match list request failed:', error);
      onSkip?.();
      return null;
    });
  const readPage = (pageNum) => {
    const url = new URL(`${SPORTYBET_BASE}/pcUpcomingEvents`);
    const query = { sportId: 'sr:sport:1', option: '1', ...params, pageSize: UPCOMING_PAGE, pageNum };
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
    return read(url.toString(), {}, { expect: pageNum === 1 && expect });
  };
  const readCompetitions = (ids) =>
    read(`${SPORTYBET_BASE}/pcEvents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([{ sportId: 'sr:sport:1', marketId: params.marketId, tournamentId: [ids] }]),
    });

  const matches = new Map();
  const competitions = new Set();
  const collect = (tournaments) => {
    for (const tournament of tournaments || []) {
      if (tournament.id) competitions.add(tournament.id);
      for (const raw of tournament.events || []) {
        if (raw?.eventId && !matches.has(raw.eventId)) matches.set(raw.eventId, raw);
      }
    }
  };

  const first = await readPage(1);
  const total = Number(first?.totalNum) || 0;
  collect(first?.tournaments);
  // A single competition is completed below in one request, so it needs no paging.
  const pages = params.tournamentId ? 1 : Math.min(UPCOMING_MAX_PAGES, Math.ceil(total / UPCOMING_PAGE));
  const laterPages = Array.from({ length: Math.max(0, pages - 1) }, (_, index) => index + 2);
  for (const page of await mapLimit(laterPages, 4, (pageNum) => optional(readPage(pageNum))))
    collect(page?.tournaments);

  if (matches.size < total) {
    const ids = [...competitions];
    const groups = Array.from({ length: Math.ceil(ids.length / COMPETITIONS_PER_REQUEST) }, (_, index) =>
      ids.slice(index * COMPETITIONS_PER_REQUEST, (index + 1) * COMPETITIONS_PER_REQUEST),
    );
    for (const list of await mapLimit(groups, 4, (group) => optional(readCompetitions(group)))) collect(list);
  }
  return [...matches.values()];
}

/* One saved list serves the planner, the draw finder and the NBA pages on every
 * server, so a busy minute costs SportyBet one read and not one per visitor. */
const SHARED_LISTS = {
  football: { params: { marketId: PLAN_MARKETS.join(','), timeline: '168' }, keep: () => true },
  nba: {
    params: { sportId: 'sr:sport:2', marketId: '219,223', timeline: '168' },
    keep: (raw) => raw.sport?.category?.tournament?.name === 'NBA',
  },
  cards: {
    params: { marketId: Object.values(CARD_MARKETS).join(','), timeline: '168' },
    keep: (raw) => raw.markets?.length > 0,
  },
};
const LIST_FRESH_MS = 5 * 60_000;
/** An older list still beats none: codes are checked by SportyBet when made. */
const LIST_USABLE_MS = 45 * 60_000;
const sharedLists = new Map();
/** Added to an answer made from a list SportyBet did not send in full. */
const PARTIAL_NOTE =
  'SportyBet sent only part of its match list this time, so ask again in a minute to include the rest.';

const slimMatch = (raw) => {
  const category = raw.sport?.category;
  return {
    eventId: raw.eventId,
    estimateStartTime: raw.estimateStartTime,
    homeTeamName: raw.homeTeamName,
    awayTeamName: raw.awayTeamName,
    status: raw.status,
    matchStatus: raw.matchStatus,
    sport: {
      id: raw.sport?.id,
      category: {
        name: category?.name,
        tournament: { id: category?.tournament?.id, name: category?.tournament?.name },
      },
    },
    markets: (raw.markets || []).map((market) => ({
      id: market.id,
      status: market.status,
      specifier: market.specifier,
      desc: market.desc,
      outcomes: (market.outcomes || []).map(({ id, odds, probability, isActive, desc }) => ({
        id,
        odds,
        probability,
        isActive,
        desc,
      })),
    })),
  };
};

const squeeze = async (value, Stream) =>
  new Response(new Blob([value]).stream().pipeThrough(new Stream('gzip'))).arrayBuffer();
const packList = async (raws) => Buffer.from(await squeeze(JSON.stringify(raws), CompressionStream)).toString('base64');
const unpackList = async (packed) =>
  JSON.parse(Buffer.from(await squeeze(Buffer.from(packed, 'base64'), DecompressionStream)).toString('utf8'));

/** { at, raws } for the next seven days. Throws when there is nothing usable. */
async function sportyList(env, name) {
  const age = (list) => (list ? Date.now() - list.at : Infinity);
  const held = sharedLists.get(name);
  if (held?.loading) return held.loading;
  if (age(held) < LIST_FRESH_MS) return held;
  const loading = (async () => {
    const store = storeFromEnv(env);
    const storeKey = `sport-analyst:cache:list:v1:${name}`;
    let best = held?.raws ? held : null;
    const saved = store?.getJson ? await store.getJson(storeKey).catch(() => null) : null;
    if (saved?.packed && age(saved) < age(best)) {
      const raws = await unpackList(saved.packed).catch(() => null);
      if (raws) best = { at: saved.at, raws };
    }
    if (age(best) < LIST_FRESH_MS) return best;
    const { params, keep } = SHARED_LISTS[name];
    let partial = false;
    try {
      const raws = (await fetchSportyUpcoming(params, { expect: true, onSkip: () => (partial = true) }))
        .filter(keep)
        .map(slimMatch);
      const list = { at: Date.now(), raws };
      if (partial) {
        // Part of the list is worse than a slightly older whole one, and is
        // never passed on to other servers.
        if (age(best) < LIST_USABLE_MS) return best;
        return { ...list, partial: true, at: list.at - LIST_FRESH_MS + 30_000 };
      }
      if (store?.setJsonEx) {
        await store
          .setJsonEx(storeKey, { at: list.at, packed: await packList(raws) }, LIST_USABLE_MS / 1000)
          .catch((error) => logError('Match list cache write failed:', error));
      }
      return list;
    } catch (error) {
      if (age(best) < LIST_USABLE_MS) return best;
      throw error;
    }
  })();
  sharedLists.set(name, { ...held, loading });
  try {
    const list = await loading;
    sharedLists.set(name, list);
    return list;
  } catch (error) {
    sharedLists.delete(name);
    throw error;
  }
}

async function fetchSportyBet(env, key) {
  const league = LEAGUES[key];
  if (!league || !league.sporty) return null;
  const cacheKey = `sporty:${key}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;

  const raws = await fetchSportyUpcoming({ tournamentId: `sr:tournament:${league.sporty}`, marketId: '1' });
  const events = raws.map((raw) => normaliseSportyEvent(raw, key)).filter(Boolean);
  memoSet(cacheKey, events, 60 * 1000);
  return events;
}

// Nigerian punters mean Lagos time (UTC+1, no daylight saving) by "today".
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
/** SportyBet has never had a window this long with no football in it. */
const SURE_HOURS = 6;
export function lagosDay(ms = Date.now()) {
  return new Date(ms + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

/** Every priced football match SportyBet lists for one Lagos day, across all
 * competitions, not just the tracked leagues. A Tuesday can have one fixture
 * in the tracked leagues and well over a hundred on SportyBet. */
async function fetchSportyFootballRange(env, startDay, endDay = startDay) {
  const today = lagosDay();
  const start = startDay || today;
  const end = endDay || start;
  const cacheKey = start === end ? `sporty-day:${start}` : `sporty-range:${start}:${end}`;
  const cached = memoGet(cacheKey);
  if (cached) {
    const updated = memoTimestamp(cacheKey);
    return cached.map((event) => ({ ...event, oddsUpdated: updated }));
  }

  const dayEnd = Date.parse(`${end}T00:00:00Z`) - LAGOS_OFFSET_MS + 86_400_000;
  const hours = Math.ceil((dayEnd - Date.now()) / 3_600_000);
  if (!(hours > 0)) return [];

  const window =
    start === today && end === today ? { todayGames: 'true' } : { timeline: String(Math.min(hours, 24 * 7)) };
  const events = [];
  const raws = await fetchSportyUpcoming({ marketId: '1', ...window }, { expect: hours >= SURE_HOURS }).catch(
    async (error) => {
      // The list the planner saved minutes ago still has these games.
      const saved = await sportyList(env, 'football').catch(() => null);
      if (!saved) throw error;
      return saved.raws;
    },
  );
  for (const raw of raws) {
    const category = raw.sport?.category;
    const label = [category?.name, category?.tournament?.name].filter(Boolean).join(' · ') || null;
    const event = normaliseSportyEvent(raw, null, label);
    const eventDay = event?.start ? lagosDay(Date.parse(event.start)) : null;
    if (eventDay && eventDay >= start && eventDay <= end) events.push(event);
  }
  memoSet(cacheKey, events, 120 * 1000);
  const updated = memoTimestamp(cacheKey);
  return events.map((event) => ({ ...event, oddsUpdated: updated }));
}

const CARD_MARKET_ID = '800508';
const SHOTS_MARKET_ID = '900394';
const SHOTS_ON_TARGET_MARKET_ID = '900393';
/** One counted-market build can name any SportyBet market that the upcoming
 * feed carries per fixture, so a slip is built from that exact option only. */
const COUNTED_MARKETS = {
  'both-teams-card': {
    id: CARD_MARKET_ID,
    family: 'cards',
    side: 'yes',
    label: 'Both Teams to Receive a Card',
    note: 'Whether both teams receive at least one card.',
  },
  'each-keeper-save': {
    id: '800829',
    family: 'goalkeeper-saves',
    side: 'yes',
    label: 'Each Goalkeeper 1+ Save in Each Half',
    note: 'Whether each goalkeeper makes at least one save in each half. Line-ups decide if the first-choice keeper starts, so treat it as a price-only read.',
  },
  'shots-over': {
    id: SHOTS_MARKET_ID,
    family: 'shots',
    side: 'over',
    label: 'Shots Over/Under · Over',
    note: 'Over on total match shots (regular time only). Each leg takes the safest Over line that still pays at least 1.20; the chance is the book de-vig for that line.',
  },
  'shots-on-target-over': {
    id: SHOTS_ON_TARGET_MARKET_ID,
    family: 'shots-on-target',
    side: 'over',
    label: 'Shots on Target Over/Under · Over',
    note: 'Over on total shots on target (regular time only). Each leg takes the safest Over line that still pays at least 1.20; the chance is the book de-vig for that line.',
  },
};

/** Football fixtures SportyBet prices for one market, carrying that market's own
 * odds. The feed already returns the market per event, so a card slip needs no
 * per-fixture market lookup. Over/Under counted markets return every Over line
 * the feed carries; the builder picks one line per game. The streak market's
 * No side is read here too, de-vigged from its two prices. */
async function fetchSportyMarketRange(startDay, endDay = startDay, marketId = CARD_MARKET_ID, side = 'yes') {
  const start = startDay || lagosDay();
  const end = endDay || start;
  const cacheKey = `sporty-market:${marketId}:${side}:${start}:${end}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;
  const dayEnd = Date.parse(`${end}T00:00:00Z`) - LAGOS_OFFSET_MS + 86_400_000;
  const hours = Math.ceil((dayEnd - Date.now()) / 3_600_000);
  if (!(hours > 0)) return [];

  const rows = [];
  const raws = await fetchSportyUpcoming({
    marketId,
    productId: '3',
    timeline: String(Math.min(hours, 24 * 7)),
  });
  for (const raw of raws) {
    const kickoff = Number(raw.estimateStartTime);
    if (!Number.isFinite(kickoff)) continue;
    const day = lagosDay(kickoff);
    if (day < start || day > end) continue;
    const category = raw.sport?.category;
    const label = [category?.name, category?.tournament?.name].filter(Boolean).join(' · ') || 'Football';
    const markets = (raw.markets || []).filter((row) => String(row.id) === String(marketId));
    for (const market of markets) {
      const outs = market.outcomes || [];
      const wanted = outs.find((row) => {
        const key = outcomeKey(row.desc);
        return side === 'over' ? /^over\b/.test(key) : key === side;
      });
      if (!wanted) continue;
      const odds = toDecimal(wanted.odds);
      if (!(odds > 1)) continue;
      const implied = outs.reduce((sum, row) => sum + 1 / (toDecimal(row.odds) || Infinity), 0);
      const probability = Number(wanted.probability);
      // SportyBet's own probabilities for the counted markets sum to about 1,
      // so they are the de-vigged chance; fall back to de-vigging the odds if
      // missing. The streak market is ranked on its two-way price instead.
      const twoWay = side === 'no' && outs.filter((row) => toDecimal(row.odds) > 1).length >= 2;
      const fair = twoWay
        ? implied > 0
          ? 1 / odds / implied
          : null
        : probability > 0 && probability < 1
          ? probability
          : implied > 0
            ? 1 / odds / implied
            : null;
      rows.push({
        id: `sporty:${raw.eventId}`,
        name: `${raw.homeTeamName || 'Home'} vs ${raw.awayTeamName || 'Away'}`,
        start: new Date(kickoff).toISOString(),
        leagueLabel: label,
        price: odds,
        fair: fair ? Number((fair * 100).toFixed(1)) : null,
        outcomeId: String(wanted.id),
        outcomeName: String(wanted.desc || (side === 'over' ? '' : side === 'no' ? 'No' : 'Yes')),
        specifier: market.specifier ?? null,
        marketId: String(market.id),
        marketLabel: String(market.desc || 'Both Teams to Receive a Card'),
      });
    }
  }
  memoSet(cacheKey, rows, 120 * 1000);
  return rows;
}

// SportyBet's any-team, home-only and away-only "3 in a row" markets.
const STREAK_MARKETS = ['60020', '60021', '60022'];

/** Streak legs from SportyBet's market feed: the any-team market first, then
 * the one-team markets only when the any-team list cannot fill the ask. A
 * single feed pass covers every game, so the live host makes a handful of
 * requests instead of one market-tree fetch per fixture. */
async function fetchSportyStreakRows(startDay, endDay, legs) {
  const wants = Math.max(Number(legs) || 0, 1);
  const rows = [];
  const seen = new Set();
  const add = (list) => {
    for (const row of list) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
  };
  add(
    await fetchSportyMarketRange(startDay, endDay, STREAK_MARKETS[0], 'no').catch((error) => {
      logError('SportyBet any-team streak feed failed:', error);
      return [];
    }),
  );
  if (rows.length < wants) {
    for (const marketId of STREAK_MARKETS.slice(1)) {
      if (rows.length >= wants) break;
      add(
        await fetchSportyMarketRange(startDay, endDay, marketId, 'no').catch((error) => {
          logError('SportyBet one-team streak feed failed:', error);
          return [];
        }),
      );
    }
  }
  return rows;
}

async function fetchEspn(env, key) {
  const league = LEAGUES[key];
  const cacheKey = `espn:${key}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;

  const res = await fetchWithTimeout(`${ESPN_BASE}/${league.sport}/${league.espn}/scoreboard`, {
    headers: { accept: 'application/json', 'user-agent': 'PunterAI-Pro/1.0' },
  });
  if (!res.ok) throw new Error(`ESPN ${res.status}`);
  const data = await res.json();
  const events = (data.events || []).map((event) => normaliseEspnEvent(event, key)).filter(Boolean);

  memoSet(cacheKey, events, 60 * 1000);
  return events;
}

/**
 * Feed priority: SportyBet for football, then the multi-book feed, then ESPN.
 * Each step degrades rather than failing the request.
 */
async function loadEvents(env, key) {
  let events = null;
  let source = 'espn';

  if (LEAGUES[key].sporty) {
    try {
      events = await fetchSportyBet(env, key);
      if (events && events.length) source = 'sportybet';
    } catch {
      /* fall through */
    }
  }
  if (!events || !events.length) {
    try {
      events = await fetchOddsApi(env, key);
      if (events && events.length) source = 'oddsapi';
    } catch {
      /* fall through */
    }
  }
  if (!events || !events.length) {
    events = await fetchEspn(env, key);
    source = 'espn';
  }
  const cacheKey = {
    sportybet: `sporty:${key}`,
    oddsapi: `oddsapi:${key}`,
    espn: `espn:${key}`,
  }[source];
  const updated = memoTimestamp(cacheKey);
  return {
    events: events.map((event) => ({ ...event, oddsUpdated: updated })),
    source,
    updated,
  };
}

async function loadEventsCached(env, key) {
  const cacheKey = `events:${key}`;
  const hit = memoGet(cacheKey);
  if (hit) return hit;
  const data = await loadEvents(env, key);
  memoSet(cacheKey, data, 90_000);
  return data;
}

/** Runs async work over a list with a fixed number of runners, keeping the
 * output in input order so results do not depend on completion timing. */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/* ------------------------------------------------------------------ search */

const STOP = new Set(['vs', 'v', 'the', 'fc', 'at', 'and', 'de', 'cf']);

function tokens(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 2 && !STOP.has(token));
}

function scoreEvent(event, query) {
  const wanted = tokens(query);
  if (!wanted.length) return 0;
  const haystack = tokens(
    `${event.name} ${event.home.name} ${event.away.name} ${event.home.short} ${event.away.short}`,
  );
  const set = new Set(haystack);
  let hits = 0;
  for (const token of wanted) {
    if (set.has(token)) hits += 2;
    else if (haystack.some((word) => word.startsWith(token) || token.startsWith(word))) hits += 1;
  }
  return hits / (wanted.length * 2);
}

/* ------------------------------------------------------------- match context */

/** Bookmaker-facing platforms this app knows about. Only SportyBet publishes
 * an open price feed today; the rest are conversion targets. */
const PLATFORMS = [
  { id: 'sportybet', label: 'SportyBet', priced: true },
  { id: 'bet9ja', label: 'Bet9ja', priced: false },
  { id: 'betking', label: 'BetKing', priced: false },
  { id: 'gokabet', label: 'GokaBet', priced: false },
  { id: 'onexbet', label: '1xBet', priced: false },
];

const ALIASES = {
  'man utd': 'manchester united',
  'man united': 'manchester united',
  'man city': 'manchester city',
  wolves: 'wolverhampton',
  spurs: 'tottenham',
  forest: 'nottingham forest',
  psg: 'paris saint germain',
  inter: 'inter milan',
  milan: 'ac milan',
  barca: 'barcelona',
  juve: 'juventus',
  dortmund: 'borussia dortmund',
  bayern: 'bayern munich',
  atletico: 'atletico madrid',
  sociedad: 'real sociedad',
  lillestroem: 'lillestrom',
};

function nameKeys(name) {
  let text = String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const [alias, full] of Object.entries(ALIASES)) {
    if (text.includes(alias)) text += ` ${full}`;
  }
  return text.split(' ').filter((t) => t.length > 2);
}

function teamScore(candidate, target) {
  const a = new Set(nameKeys(candidate));
  let hits = 0;
  for (const token of nameKeys(target)) {
    if (a.has(token)) hits += 2;
    else if ([...a].some((x) => x.startsWith(token) || token.startsWith(x))) hits += 1;
  }
  return hits;
}

function scoreValue(node) {
  if (node === null || node === undefined) return '-';
  if (typeof node === 'object') return node.displayValue ?? node.value ?? '-';
  return String(node);
}

function numericScore(node) {
  if (node === null || node === undefined) return null;
  const raw = typeof node === 'object' ? (node.value ?? node.displayValue) : node;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/* Research beyond the tracked leagues. A key is either a LEAGUES key or
 * "espn:<slug>" for any ESPN soccer competition. SportyBet labels a match
 * "Country · Tournament"; the country picks which ESPN competitions to look
 * in, and each team is found in whichever of them knows it (cup ties often
 * pair clubs from different divisions). Only competitions ESPN returns a team
 * list for are listed. */
export function espnSlug(key) {
  if (typeof key === 'string' && key.startsWith('espn:')) return key.slice(5);
  const league = LEAGUES[key];
  return league && league.sport === 'soccer' ? league.espn : null;
}

const ESPN_BY_COUNTRY = {
  england: ['eng.1', 'eng.2', 'eng.3', 'eng.4', 'eng.fa', 'eng.league_cup'],
  spain: ['esp.1', 'esp.2', 'esp.copa_del_rey'],
  italy: ['ita.1', 'ita.2', 'ita.coppa_italia'],
  germany: ['ger.1', 'ger.2', 'ger.dfb_pokal'],
  france: ['fra.1', 'fra.2', 'fra.coupe_de_france'],
  netherlands: ['ned.1', 'ned.2', 'ned.cup'],
  portugal: ['por.1', 'por.taca.portugal'],
  turkiye: ['tur.1'],
  turkey: ['tur.1'],
  scotland: ['sco.1', 'sco.2'],
  belgium: ['bel.1'],
  austria: ['aut.1'],
  switzerland: ['sui.1'],
  denmark: ['den.1'],
  sweden: ['swe.1'],
  norway: ['nor.1'],
  greece: ['gre.1'],
  romania: ['rou.1'],
  israel: ['isr.1'],
  cyprus: ['cyp.1'],
  russia: ['rus.1'],
  usa: ['usa.1'],
  mexico: ['mex.1'],
  brazil: ['bra.1'],
  argentina: ['arg.1'],
  colombia: ['col.1'],
  chile: ['chi.1'],
  japan: ['jpn.1'],
  china: ['chn.1'],
  'saudi arabia': ['ksa.1'],
  australia: ['aus.1'],
  'south africa': ['rsa.1'],
  nigeria: ['nga.1'],
  'international clubs': [
    'uefa.champions',
    'uefa.europa',
    'uefa.europa.conf',
    'conmebol.libertadores',
    'conmebol.sudamericana',
    'caf.champions',
    'caf.confed',
    'afc.champions',
  ],
};

/** The research keys to try for a fixture, most specific first. */
export function contextKeysFor(event) {
  if (espnSlug(event?.league)) return [event.league];
  const label = String(event?.leagueLabel || event?.country || '');
  const country = label.split('·')[0].trim().toLowerCase();
  return (ESPN_BY_COUNTRY[country] || []).map((slug) => `espn:${slug}`);
}

async function espnTeamList(key) {
  const slug = espnSlug(key);
  if (!slug) return null;
  const cacheKey = `espnteams:${key}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;
  const res = await fetchWithTimeout(`${ESPN_BASE}/soccer/${slug}/teams`, {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) return null;
  const data = await res.json();
  const teams = data?.sports?.[0]?.leagues?.[0]?.teams?.map((row) => row.team).filter(Boolean) || [];
  if (teams.length) memoSet(cacheKey, teams, 30 * 60 * 1000);
  return teams;
}

/* ESPN throttles bursts: one shared slot pool keeps corner summaries from
 * flooding the host when many legs are enriched at once. */
let cornerActive = 0;
const cornerQueue = [];
async function withCornerSlot(task) {
  if (cornerActive >= 6) await new Promise((resolve) => cornerQueue.push(resolve));
  cornerActive += 1;
  try {
    return await task();
  } finally {
    cornerActive -= 1;
    const next = cornerQueue.shift();
    if (next) next();
  }
}

async function cornersForEvent(key, eventId) {
  const slug = espnSlug(key);
  if (!slug || !eventId) return null;
  const cacheKey = `corners:${eventId}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;
  const res = await fetchWithTimeout(`${ESPN_BASE}/soccer/${slug}/summary?event=${eventId}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const teams = data?.boxscore?.teams || [];
  if (!teams.length) return null;
  const read = (side) => {
    const row = teams.find((team) => team.homeAway === side);
    const stat = (row?.statistics || []).find((entry) => /corner/i.test(entry.name || ''));
    const value = stat ? Number(stat.displayValue ?? stat.value) : null;
    return Number.isFinite(value) ? value : null;
  };
  const result = { home: read('home'), away: read('away') };
  memoSet(cacheKey, result, 30 * 60 * 1000);
  return result;
}

async function espnSchedule(key, teamId, season) {
  const slug = espnSlug(key);
  if (!slug || !teamId) return null;
  const cacheKey = `espnsched:${key}:${teamId}:${season || 'current'}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;
  const suffix = season ? `?season=${season}` : '';
  const res = await fetchWithTimeout(`${ESPN_BASE}/soccer/${slug}/teams/${teamId}/schedule${suffix}`, {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) return null;
  const data = await res.json();
  memoSet(cacheKey, data, 10 * 60 * 1000);
  return data;
}

function recentResults(schedule, teamId) {
  return (schedule?.events || [])
    .map((event) => ({ event, comp: event.competitions?.[0] }))
    .filter(({ comp }) => comp?.status?.type?.completed)
    .map(({ event, comp }) => {
      const own = (comp.competitors || []).find((c) => String(c.team?.id) === String(teamId));
      const opp = (comp.competitors || []).find((c) => String(c.team?.id) !== String(teamId));
      if (!own || !opp) return null;
      return {
        id: event.id || comp.id || comp.uid || null,
        date: (comp.date || '').slice(0, 10),
        opponent: opp.team?.displayName || 'Opponent',
        score: `${scoreValue(own.score)}-${scoreValue(opp.score)}`,
        result: own.winner ? 'W' : opp.winner ? 'L' : 'D',
        side: own.homeAway || 'home',
      };
    })
    .filter(Boolean)
    .slice(0, 5);
}

export function h2hRecordForTeam(meetings, teamId) {
  const record = { wins: 0, draws: 0, losses: 0 };
  const matched = (meetings || []).filter((meeting) => {
    const atHome = String(meeting.homeId) === String(teamId);
    const atAway = String(meeting.awayId) === String(teamId);
    if (!atHome && !atAway) return false;
    const own = atHome ? meeting.homeScore : meeting.awayScore;
    const other = atHome ? meeting.awayScore : meeting.homeScore;
    if (!Number.isFinite(own) || !Number.isFinite(other)) return false;
    if (own > other) record.wins += 1;
    else if (own < other) record.losses += 1;
    else record.draws += 1;
    return true;
  });
  return { ...record, meetings: matched.length };
}

/**
 * Real football context for a fixture: recent form and head-to-head history
 * from ESPN's team feeds. Returns null rather than guessing when a team cannot
 * be resolved, because a wrong form line is worse than none.
 */
async function fetchMatchContext(event, { corners = true } = {}) {
  const keys = contextKeysFor(event);
  if (!keys.length) return null;
  const lists = await Promise.all(keys.map((key) => espnTeamList(key).catch(() => null)));

  // Best match for a team name across the candidate competitions; the first
  // (league) list wins ties, so form comes from league games where possible.
  const resolve = (name) => {
    let best = null;
    lists.forEach((teams, index) => {
      for (const team of teams || []) {
        const score = teamScore(team.displayName, name);
        if (!best || score > best.score) best = { team, score, key: keys[index] };
      }
    });
    return best;
  };

  const home = resolve(event.home.name);
  const away = resolve(event.away.name);
  if (!home || !away || home.score < 2 || away.score < 2) return null;
  if (String(home.team.id) === String(away.team.id)) return null;

  const lastSeason = new Date().getUTCFullYear() - 1;
  const [homeSchedule, awaySchedule, homeLastSeason] = await Promise.all([
    espnSchedule(home.key, home.team.id),
    espnSchedule(away.key, away.team.id),
    espnSchedule(home.key, home.team.id, lastSeason).catch(() => null),
  ]);

  const homeResults = recentResults(homeSchedule, home.team.id);
  const awayResults = recentResults(awaySchedule, away.team.id);

  const seenMeetings = new Set();
  const meetings = [homeSchedule, homeLastSeason]
    .flatMap((feed) => feed?.events || [])
    .map((row) => ({ row, comp: row.competitions?.[0] }))
    .filter(
      ({ comp }) =>
        comp?.status?.type?.completed &&
        (comp.competitors || []).some((c) => String(c.team?.id) === String(away.team.id)),
    )
    .map(({ row, comp }) => {
      const competitors = comp.competitors || [];
      const homeSide = competitors.find((c) => c.homeAway === 'home') || competitors[0];
      const awaySide = competitors.find((c) => c.homeAway === 'away') || competitors[1];
      return {
        id: row.id || comp.id || null,
        date: (comp.date || '').slice(0, 10),
        homeId: homeSide?.team?.id ?? null,
        awayId: awaySide?.team?.id ?? null,
        homeScore: numericScore(homeSide?.score),
        awayScore: numericScore(awaySide?.score),
        line: competitors.map((c) => `${c.team?.abbreviation || ''} ${scoreValue(c.score)}`).join(' — '),
      };
    })
    .filter((row) => {
      if (!row.date || seenMeetings.has(row.date)) return false;
      seenMeetings.add(row.date);
      return true;
    })
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, 5);

  if (!homeResults.length && !awayResults.length && !meetings.length) return null;

  const ids = [
    ...new Set(
      [
        ...meetings.map((row) => row.id),
        ...homeResults.map((row) => row.id),
        ...awayResults.map((row) => row.id),
      ].filter(Boolean),
    ),
  ].slice(0, 14);

  const cornerRows = new Map();
  if (corners) {
    await mapLimit(ids, 6, async (id) => {
      const row = await withCornerSlot(() => cornersForEvent(home.key, id)).catch(() => null);
      if (row && (row.home !== null || row.away !== null)) cornerRows.set(id, row);
    });
  }

  const average = (values) =>
    values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1)) : null;

  const teamCorners = (results) => {
    const values = results
      .map((row) => {
        const corners = cornerRows.get(row.id);
        if (!corners) return null;
        return row.side === 'away' ? corners.away : corners.home;
      })
      .filter((value) => Number.isFinite(value));
    return { average: average(values), matches: values.length, values };
  };

  const h2hCorners = (() => {
    const totals = [];
    const homeValues = [];
    const awayValues = [];
    for (const meeting of meetings) {
      const corners = cornerRows.get(meeting.id);
      if (!corners || !Number.isFinite(corners.home) || !Number.isFinite(corners.away)) continue;
      totals.push(corners.home + corners.away);
      homeValues.push(corners.home);
      awayValues.push(corners.away);
    }
    return {
      matches: totals.length,
      averageTotal: average(totals),
      averageHome: average(homeValues),
      averageAway: average(awayValues),
    };
  })();

  return {
    teams: { home: home.team.displayName, away: away.team.displayName },
    ids: { home: home.team.id, away: away.team.id },
    sources: { home: espnSlug(home.key), away: espnSlug(away.key) },
    form: {
      home: { team: home.team.displayName, sequence: homeResults.map((r) => r.result).join(''), results: homeResults },
      away: { team: away.team.displayName, sequence: awayResults.map((r) => r.result).join(''), results: awayResults },
    },
    h2h: {
      meetings,
      home: h2hRecordForTeam(meetings, home.team.id),
      away: h2hRecordForTeam(meetings, away.team.id),
    },
    corners: corners
      ? {
          home: teamCorners(homeResults),
          away: teamCorners(awayResults),
          h2h: h2hCorners,
        }
      : null,
    missing: [
      'Referee appointment and card average (not published by these feeds before kick-off)',
      'Confirmed line-ups and late fitness news',
      'Manager head-to-head record',
      'European campaign history (the team feed only carries domestic league fixtures)',
    ],
  };
}

/* --------------------------------------------------------------- ai layer */

const AI_SYSTEM = `You are Sport Analyst, a football market research assistant for Nigerian bettors.

You receive a DATA block computed from live feeds. Prices come from SportyBet's Nigerian 1X2 feed; form and head-to-head come from ESPN team feeds. Those numbers are authoritative.
Rules:
- Football first. Work through what DATA supports in this order: price and margin, current form, head-to-head, then the gaps.
- Referee, card averages, line-ups and manager records are usually missing from DATA. Never invent them: list them in dataGaps and say plainly that bookings cannot be leaned on without a referee appointment.
- When DATA says lineShop is false, say the fixture is a single-book market with no line-shopping, so no positive edge exists; do not describe a book-to-book edge.
- Never change or recalculate a probability, price or edge. Quote them exactly.
- If DATA is thin, say so in dataGaps instead of guessing.
- You give research, not betting advice. Never promise profit.
Reply with ONE JSON object and nothing else:
{"headline":string,"lean":string,"confidence":number,"reasoning":string[],"risks":string[],"dataGaps":string[]}
"confidence" is 0-100 and refers to your confidence in the market read, not a win guarantee.`;

async function aiNarrate(env, event, context) {
  if (!aiConfigured(env)) return { ai: null, aiError: 'GROQ_API_KEY is not configured' };

  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  const money = (value) => `${(value * 100).toFixed(1)}%`;
  const data = {
    match: event.name,
    league: event.leagueLabel,
    kickoff: event.start,
    status: event.status,
    lineShop: event.market ? event.market.lineShop : false,
    context: context || null,
    bookmakers: event.books.map((book) => ({
      book: book.book,
      home: book.home,
      draw: book.draw ?? null,
      away: book.away,
    })),
    consensusFairProbability: Object.fromEntries(Object.entries(event.market.consensus).map(([k, v]) => [k, pct(v)])),
    bestPrices: Object.fromEntries(
      Object.entries(event.market.best).map(([k, v]) => [k, { price: v.price, book: v.book }]),
    ),
    bestPriceEdge: Object.fromEntries(Object.entries(event.market.edge).map(([k, v]) => [k, money(v)])),
    marketMargin: pct(event.market.averageMargin),
    arbitrage: event.market.arb,
    lineMovement:
      event.books.length > 1
        ? 'Multiple books compared; see bestPrices against consensus.'
        : 'Only one bookmaker available, so no line-shopping signal.',
  };

  const ask = () =>
    aiText(env, {
      system: AI_SYSTEM,
      messages: [{ role: 'user', content: `DATA:\n${JSON.stringify(data, null, 2)}` }],
    });

  const parse = (text) => {
    const cleaned = String(text)
      .replace(/^```(?:json)?/i, '')
      .replace(/```$/, '')
      .trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end === -1) throw new Error('AI returned no JSON object');
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string').slice(0, 6) : []);
    return {
      headline: typeof parsed.headline === 'string' ? parsed.headline.slice(0, 240) : 'Market read',
      lean: typeof parsed.lean === 'string' ? parsed.lean.slice(0, 160) : '',
      confidence: Number.isFinite(Number(parsed.confidence))
        ? Math.max(0, Math.min(100, Math.round(Number(parsed.confidence))))
        : null,
      reasoning: strings(parsed.reasoning),
      risks: strings(parsed.risks),
      dataGaps: strings(parsed.dataGaps),
    };
  };

  try {
    return { ai: parse(await ask()), aiError: null };
  } catch (first) {
    try {
      const retry = await ask();
      return { ai: parse(retry), aiError: null };
    } catch (error) {
      return { ai: null, aiError: String(first.message || error.message || error).slice(0, 200) };
    }
  }
}

/* ------------------------------------------------------------------- ask */

/**
 * What each market actually asks the punter to back, and when it is the right
 * tool. One source of truth: the builder filters on `role`, and the assistant
 * reads the same text, so a market is never described one way in the UI and
 * another way in chat. Names differ per book (Bet9ja's "Both teams to score or
 * over 2.5" is not a SportyBet coupon market; SportyBet's streak market has no
 * Bet9ja twin), so `aliases` records where each one lives.
 */
const MARKET_CATALOGUE = [
  {
    key: 'one-up',
    label: '1UP market',
    role: 'situational',
    pattern: /1up/,
    meaning:
      'A bookmaker early-payout promotion layered on a result or double-chance selection; it is not the ordinary 1X2 or double-chance settlement.',
    when: 'The exact 1UP trigger depends on the book rule and requires goal-by-goal scoring data; do not price it from the final score alone.',
  },
  {
    key: 'second-half',
    label: 'Second-half market',
    role: 'situational',
    pattern: /2nd half|second half/,
    meaning: 'The condition applies only to play after half-time, not to the full match.',
    when: 'Needs a half-time score or second-half event data; full-time scores alone cannot price it.',
  },
  {
    key: 'excluded-goals',
    label: 'Excluded number of goals',
    role: 'situational',
    pattern: /excluded number of goals/,
    meaning: 'A bookmaker-defined goal-count exclusion scoped to the full match, a half, or one team.',
    when: 'Confirm exactly which count is excluded from the settlement guide; this market is not a standard exact-total pick.',
  },
  {
    key: 'shots-total',
    label: 'Shots over/under',
    role: 'situational',
    pattern: /shots? over\/under/,
    meaning: 'The selected shots statistic must finish above or below the bookmaker line.',
    when: 'Requires the book’s shots definition and a reliable shots feed; the current research feed does not supply one.',
  },
  {
    key: 'early-goals',
    label: 'Early goals (time-window total)',
    role: 'situational',
    pattern: /early goals|\bminsnr=/,
    meaning:
      'A threshold of goals must be reached by a specified minute; if it is not, the selection falls back to the normal full-time total.',
    when: 'Requires goal timing, not just the final score. Do not price it as an ordinary full-time total without minute-level data.',
  },
  {
    key: 'double-chance-total',
    label: 'Double chance + total goals',
    role: 'situational',
    pattern: /double chance.*(?:over\/under|total goals)|(?:over\/under|total goals).*double chance/,
    meaning:
      'Both the selected double-chance result and the selected total-goals condition must happen in the same match.',
    when: 'Read the exact outcome and bookmaker settlement guide; this is a combined condition, not an either/or market.',
  },
  {
    key: 'goal-bounds',
    label: 'Goal bounds',
    role: 'situational',
    pattern: /goal bounds/,
    meaning: 'The total goals are classified by the bookmaker-defined range.',
    when: 'Range labels such as “3-5+” need the exact settlement guide before they can be modelled.',
  },
  {
    key: 'win-either-half',
    label: 'Team to win either half',
    role: 'situational',
    pattern: /win (?:either|at least one of the) hal(?:f|ves)/,
    meaning: 'The named team must outscore its opponent in at least one half; it does not have to win the full match.',
    when: 'Needs half-by-half scores. Full-time results alone cannot verify it.',
  },
  {
    key: 'both-halves-total',
    label: 'Goals in both halves',
    role: 'situational',
    pattern: /both halves (?:under|over)|both half/,
    meaning:
      'Applies a goal condition separately to each half. “No” on Both Halves Under means at least one half fails that under condition.',
    when: 'Needs half-by-half scores; a full-time total is not enough to price it.',
  },
  {
    key: 'result',
    label: 'Match result (1X2)',
    role: 'core',
    pattern: /match result|1x2|^result$|match winner|moneyline|to win$/,
    meaning: 'Backs the home win, the draw or the away win after 90 minutes.',
    when: 'The default read on any fixture and the only market every book prices the same way.',
  },
  {
    key: 'corners',
    label: 'Total corners',
    role: 'situational',
    pattern: /corner/,
    meaning: 'The combined corner count of both sides must finish above or below the bookmaker line.',
    when: 'Only when the fixture prices a corner line and recent corner counts back it; the line must be near the teams\u2019 own averages, never inferred from goals.',
  },
  {
    key: 'double-chance',
    label: 'Double chance',
    role: 'core',
    pattern: /double chance/,
    meaning: 'Covers two of the three 1X2 outcomes in a single leg, e.g. home or draw.',
    when: 'When one side only has to avoid defeat and the draw is the live danger; it pays less than the outright win.',
  },
  {
    key: 'draw-no-bet',
    label: 'Draw no bet / Home (Draw no bet)',
    role: 'core',
    pattern: /draw no bet|\bdnb\b/,
    meaning:
      'The pick must win, but a draw refunds the stake. It is 1X2 with the draw removed, so it always prices shorter than the straight win.',
    when: 'When you expect a win and the draw is the risk you want insurance against. Around 1.25-1.60 is normal for a favourite.',
  },
  {
    key: 'handicap',
    label: 'Handicap (whole and half lines)',
    role: 'core',
    pattern: /handicap|\bhcp\b/,
    meaning:
      'A goal start or deficit is applied to one side. Whole-number lines can push and void the leg; half-point lines cannot.',
    when: 'When the favourite is too short on 1X2 or the underdog is worth backing with a start. Prefer half-point lines because a push removes the leg.',
  },
  {
    key: 'asian-handicap',
    label: 'Asian handicap',
    role: 'core',
    pattern: /asian handicap|\bah\b|quarter line|\d\.25|\d\.75/,
    meaning:
      'Same idea as a handicap but quarter lines split the stake across two lines, so half the leg can win and half can push.',
    when: 'When you want a price between two handicap lines. SportyBet exposes these as half and quarter point handicaps; not every book lists them as a separate market.',
  },
  {
    key: 'total-goals',
    label: 'Total goals (over/under)',
    role: 'core',
    pattern: /total goals|over\/under|goals over|goals under|^total$/,
    meaning: 'Both teams combined above or below a goal line, usually in half steps so it cannot push.',
    when: 'Choose lines 0.5 to 3.5. Lines of 4.5 and above are near-certainties that pay almost nothing and are not worth a leg.',
  },
  {
    key: 'team-total',
    label: 'Team total goals',
    role: 'core',
    pattern: /team total|team goals|home total|away total|total goals - (home|away)/,
    meaning: 'One named team above or below a goal line, independent of the other side.',
    when: 'When one attack is the story of the match, e.g. a strong home side against a weak defence, and the combined total is already priced short.',
  },
  {
    key: 'btts',
    label: 'Both teams to score (GG/NG)',
    role: 'core',
    pattern: /both teams to score|\bbtts\b|\bgg\b|\bng\b/,
    meaning: 'Both sides must score at least once. Yes pays when neither defence keeps a clean sheet.',
    when: 'Two attacking sides, or one side that always concedes away. It is not the same bet as over 1.5 goals, which one team can cover alone.',
  },
  {
    key: 'chance-mix',
    label: 'Chance mix / combo (e.g. Bet9ja "Both teams to score or over 2.5")',
    role: 'situational',
    pattern: /chance mix|combo|\bor\b.*(over|btts|both teams)/,
    meaning:
      'Two outcomes joined by OR inside one leg, so the leg pays if either lands. Bet9ja lists this as a chance mix; SportyBet prices the equivalent as a special.',
    when: 'When you want the coverage of two legs without the second leg shortening the slip, or when it prices better than stacking the two separately.',
  },
  {
    key: 'corners',
    label: 'Total corners',
    role: 'situational',
    pattern: /corner/,
    meaning: 'Total corners in the match above or below a line.',
    when: 'Only where the fixture profile supports it: a dominant wide-playing side, a low block opponent, or a referee and league with high corner counts. Without corner data it is a guess, so prefer it only when the price beats the goal markets.',
  },
  {
    key: 'cards',
    label: 'Total cards / bookings',
    role: 'situational',
    pattern: /card|booking/,
    meaning: 'Total yellow and red cards above or below a line.',
    when: 'Derbies, relegation six-pointers and teams that foul heavily. Without card data it is a guess, so treat it as a price-only read.',
  },
  {
    key: 'multigoal',
    label: 'Multigoals (e.g. 1-3 goals)',
    role: 'situational',
    pattern: /multigoal|multi goal/,
    meaning: 'Total goals landing inside a range rather than above or below one line.',
    when: 'When you expect a controlled game in a narrow band; it usually pays more than over 1.5 and less than over 2.5.',
  },
  {
    key: 'three-in-a-row',
    label: 'Any team to score 3 goals in a row (Yes/No)',
    role: 'request-only',
    pattern: /(3|three)(?: or more)? goals? in a row|consecutive|in a row/,
    meaning:
      'A streak market: some team must score three unanswered goals in sequence. No means no side manages the run.',
    when: 'Only when asked for by name. The any-team No pays more than a home-only or away-only No, so it is the default. Leave out games between two big attacking clubs, such as Liverpool v Chelsea or PSG v Bayern. Two smaller clubs meeting in La Liga or Serie A suit it, and so does a big club that is struggling to score. There is no streak model in the feed, so it is never chosen automatically and never described as a safe pick.',
  },
];

/** Compact glossary the assistant can read without inventing market names. */
const MARKET_GLOSSARY = MARKET_CATALOGUE.map(
  (entry) => `- ${entry.label}: ${entry.meaning} Use it when: ${entry.when}`,
).join('\n');

/** The mechanic behind a bookmaker market label, or null when none is known. */
export function marketGuideFor(label, sourceGuide = null) {
  const text = String(label || '').toLowerCase();
  const entry = MARKET_CATALOGUE.find((row) => row.pattern.test(text));
  if (entry) {
    return {
      key: entry.key,
      label: entry.label,
      role: entry.role,
      meaning: entry.meaning,
      when: entry.when,
      settlementGuide: sourceGuide || null,
    };
  }
  if (!sourceGuide) return null;
  return {
    key: 'book-defined',
    label: label || 'Book-defined market',
    role: 'book-defined',
    meaning: sourceGuide,
    when: 'Use the bookmaker settlement text; no probability model is claimed for an unrecognized market.',
    settlementGuide: sourceGuide,
  };
}

const ASK_SYSTEM = `You are Sport Analyst, a conversational sports-market research assistant for Nigerian bettors.

Answer in plain English, at most 180 words, short paragraphs or a compact bullet list. Do not use tables, pipe characters or markdown headings. Use the conversation history to understand follow-up questions.
Rules:
- Use only facts, prices, probabilities and markets in DATA. Never invent them or treat a missing value as evidence.
- Name the sport, fixtures and market clearly. Only call a market available when its exact name and outcomes appear in DATA.
- Explain whether DATA is price-only or includes form, head-to-head or corners. Do not claim corner trends without the supplied corner counts.
- If an asked-for sport, fixture or market is missing, say so plainly and state what the current feed supports instead.
- A bookmaker price is not an independent AI prediction. Never call a pick safe, guaranteed, a banker or a sure thing.
- Never promise profit or present betting as risk-free.
- When explaining, comparing or suggesting a market, use the glossary below and describe what the pick actually needs to happen. Only call a market available when DATA lists it for that fixture.
- DATA.lastSlip is the slip already shown on the card. "that slip", "the slip", "my slip", "these legs" and questions about its risk or count all refer to it. Take its leg count from DATA.lastSlip.legCount and name only its own legs. DATA.currentFixtures is feed coverage, not the slip: never name one of those fixtures as a leg of the slip.
- When asked which leg of DATA.lastSlip is riskiest, find the highest price in DATA.lastSlip.legs and say that leg. Give the exact price of every leg you mention and do not summarise the other legs as a range unless you check each price.

Markets you cover:
${MARKET_GLOSSARY}`;

/* Research narration runs on free OpenAI-compatible chat APIs, tried in order
 * of strength: Gemini, then Groq, then Groq's lighter fallback model, then
 * OpenRouter's free router. A provider only joins the chain once its key is
 * set, and the next one takes over when one is rate-limited or failing.
 * AI_PROVIDERS (e.g. "groq,gemini,openrouter") overrides the order. The model
 * only narrates numbers in the DATA block; it never produces prices or
 * probabilities. */
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = 'openai/gpt-oss-120b';
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const GEMINI_MODEL = 'gemini-flash-latest';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODEL = 'openrouter/free';
const AI_PROVIDER_ORDER = ['gemini', 'groq', 'groq-fallback', 'openrouter'];

export function aiProviders(env) {
  const all = {
    gemini: env?.GEMINI_API_KEY && {
      id: 'gemini',
      label: 'Gemini',
      url: GEMINI_URL,
      key: env.GEMINI_API_KEY,
      model: env.GEMINI_MODEL || GEMINI_MODEL,
    },
    groq: env?.GROQ_API_KEY && {
      id: 'groq',
      label: 'Groq',
      url: GROQ_URL,
      key: env.GROQ_API_KEY,
      model: env.GROQ_MODEL || GROQ_MODEL,
    },
    'groq-fallback': env?.GROQ_API_KEY &&
      env?.GROQ_FALLBACK_MODEL &&
      env.GROQ_FALLBACK_MODEL !== (env.GROQ_MODEL || GROQ_MODEL) && {
        id: 'groq-fallback',
        label: 'Groq',
        url: GROQ_URL,
        key: env.GROQ_API_KEY,
        model: env.GROQ_FALLBACK_MODEL,
      },
    openrouter: env?.OPENROUTER_API_KEY && {
      id: 'openrouter',
      label: 'OpenRouter',
      url: OPENROUTER_URL,
      key: env.OPENROUTER_API_KEY,
      model: env.OPENROUTER_MODEL || OPENROUTER_MODEL,
    },
  };
  const custom = String(env?.AI_PROVIDERS || '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name in all);
  const order = custom.length ? [...new Set(custom)] : AI_PROVIDER_ORDER;
  return order.map((name) => all[name]).filter(Boolean);
}

export function aiConfigured(env) {
  return aiProviders(env).length > 0;
}

function aiModel(env) {
  return aiProviders(env)[0]?.model || null;
}

/** Optional daily ceiling on AI calls (AI_DAILY_CAP). Unset or 0 leaves it off,
 * so nothing changes until the key is added. The counter lives in the same
 * Upstash database as the rate limits and resets with the Lagos day. */
export function aiDailyCap(env) {
  const cap = Number(env?.AI_DAILY_CAP);
  return Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 0;
}

export async function aiBudget(env) {
  const cap = aiDailyCap(env);
  if (!cap) return { allowed: true, cap: 0, used: null };
  const store = storeFromEnv(env);
  if (!store?.incr) return { allowed: true, cap, used: null };
  try {
    const used = await store.incr(`sport-analyst:ai:day:${ledgerDay(Date.now())}`, 2 * 86_400);
    return { allowed: Number(used) <= cap, cap, used: Number(used) };
  } catch (error) {
    // A budget counter outage must not take narration down with it.
    logError('AI budget counter failed:', error);
    return { allowed: true, cap, used: null };
  }
}

/** One chat request: `system` is the fixed instruction block, `messages`
 * alternate user/assistant. Walks the provider chain from the strongest
 * configured model down and returns the first reply, or throws the last error. */
export async function aiText(env, { system, messages, maxTokens = 4000, effort = 'medium' }) {
  const providers = aiProviders(env);
  if (!providers.length) throw new Error('GROQ_API_KEY is not configured');
  const budget = await aiBudget(env);
  if (!budget.allowed) {
    throw new Error(
      `The daily AI budget (${budget.cap} calls) is used up. Narration resumes after midnight Lagos time.`,
    );
  }
  let lastError;
  for (const provider of providers) {
    try {
      return await chatCompletion(provider, {
        system,
        messages,
        maxTokens,
        effort,
        retryWhenLimited: providers.length === 1,
      });
    } catch (error) {
      lastError = error;
      if (provider !== providers[providers.length - 1]) {
        logError(`${provider.label} (${provider.model}) failed, moving to the next AI provider:`, error);
      }
    }
  }
  if (lastError?.status === 429) {
    lastError.message = 'Every AI provider is at its free-tier limit right now. Try again in a minute.';
  }
  throw lastError;
}

async function chatCompletion(provider, { system, messages, maxTokens, effort, retryWhenLimited = false }) {
  const { id, label, url, key, model } = provider;
  const body = {
    model,
    messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages],
    temperature: 0.4,
  };
  // Groq has deprecated max_tokens; the others still document it.
  if (id.startsWith('groq')) body.max_completion_tokens = maxTokens;
  else body.max_tokens = maxTokens;
  const level = ['low', 'medium', 'high'].includes(effort) ? effort : 'medium';
  // gpt-oss and Gemini models think before answering; low/medium/high sets how much.
  if (/gpt-oss|qwen3/.test(model) || id === 'gemini') body.reasoning_effort = level;
  if (effort === 'none' && /qwen3/.test(model)) body.reasoning_effort = 'none';
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  if (id === 'openrouter') headers['x-title'] = 'Sport Analyst';
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let res;
    try {
      res = await fetchWithTimeout(url, { method: 'POST', headers, body: JSON.stringify(body) }, 45_000);
    } catch (error) {
      lastError = new Error(`${label} request failed: ${error?.message || error}`);
      lastError.status = 0;
      break;
    }
    if (res.ok) {
      const data = await res.json().catch(() => null);
      const text = String(data?.choices?.[0]?.message?.content || '').trim();
      if (!text) throw Object.assign(new Error(`${label} returned no content`), { status: 0 });
      return text;
    }
    const detail = await res.text().catch(() => '');
    lastError =
      res.status === 429
        ? new Error(`${label} is at its free-tier limit right now. Try again in a minute.`)
        : new Error(`${label} request failed (${res.status}) ${detail.slice(0, 200)}`);
    lastError.status = res.status;
    if (res.status === 429) {
      // Which limit it was and by how much, without the account's details.
      const [, kind, limit, used, wanted] =
        detail.match(/on ([a-z ]+ \([A-Z]+\)): Limit (\d+), Used (\d+), Requested (\d+)/i) || [];
      lastError.limit = kind
        ? { kind, limit: Number(limit), used: Number(used), wanted: Number(wanted) }
        : detail
            .replace(/\borg_\w+/g, 'account')
            .replace(/https?:\S+/g, '')
            .slice(0, 240);
      lastError.waitSeconds = Number(res.headers.get('retry-after')) || null;
    }
    // Retry server errors once. A rate limit moves straight to the next provider,
    // or gets the same one retry when there is no other provider to move to.
    if (res.status < 500 && !(retryWhenLimited && res.status === 429)) break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw lastError;
}

async function aiCall(env, system, user) {
  return aiText(env, { system, messages: [{ role: 'user', content: user }] });
}

async function aiConversationCall(env, messages, options = {}) {
  const [first, ...rest] = messages;
  if (first?.role === 'system') return aiText(env, { system: first.content, messages: rest, ...options });
  return aiText(env, { system: '', messages: rest, ...options });
}

function askContext(event, context, markets) {
  if (!event) return { note: 'No single fixture selected. Use the listed current fixtures and feed limits only.' };
  const market = event.market;
  return {
    match: event.name,
    league: event.leagueLabel,
    kickoff: event.start,
    bookmakers: event.books.map((b) => ({ book: b.book, home: b.home, draw: b.draw ?? null, away: b.away })),
    fairProbability: market
      ? {
          home: `${(market.consensus.home * 100).toFixed(1)}%`,
          draw:
            market.consensus.draw === null || market.consensus.draw === undefined
              ? null
              : `${(market.consensus.draw * 100).toFixed(1)}%`,
          away: `${(market.consensus.away * 100).toFixed(1)}%`,
        }
      : null,
    margin: market ? `${(market.averageMargin * 100).toFixed(1)}%` : null,
    bookCount: event.books.length,
    lineShop: market ? market.lineShop : false,
    form: context ? context.form : null,
    headToHead: context ? context.h2h : null,
    corners: context ? context.corners : null,
    missing: context ? context.missing : null,
    availableSportyBetMarkets: markets || [],
  };
}

const ASK_NOISE = new Set([
  'today',
  'tomorrow',
  'game',
  'games',
  'fixture',
  'fixtures',
  'match',
  'matches',
  'worth',
  'playing',
  'play',
  'bet',
  'odds',
  'odds',
  'market',
  'markets',
  'option',
  'options',
  'safe',
  'safer',
  'likely',
  'probable',
  'probability',
  'prediction',
  'predict',
  'please',
  'show',
  'find',
  'which',
  'what',
  'about',
  'approximately',
  'around',
  'between',
  'from',
  'through',
  'until',
  'with',
  'for',
  'this',
  'next',
  'have',
  'has',
  'are',
  'the',
  'give',
  'get',
  'make',
  'build',
  'create',
  'generate',
  'me',
  'my',
  'slip',
  'target',
  'football',
  'soccer',
  'basketball',
  'nba',
  'hockey',
  'nhl',
  'baseball',
  'mlb',
  'nfl',
  'american',
  'corner',
  'corners',
  'draw',
  'win',
  'winner',
  'score',
  'scoring',
  'goal',
  'goals',
  'team',
  'teams',
  'over',
  'under',
  'double',
  'chance',
  'handicap',
  'total',
  'tonight',
  'weekend',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'now',
  'some',
  'any',
  'good',
  'solid',
  'sure',
]);

function askTeamQuery(question) {
  return tokens(question)
    .filter(
      (token) =>
        !ASK_NOISE.has(token) && !/^\d+k?$/.test(token) && !/^[o0]dds?$/.test(token) && !/^\d+[o0]dds?$/.test(token),
    )
    .join(' ');
}

// Words that scope a build without naming a fixture: "champions league games
// for a longshot accumulator" is still a general build, not "Arsenal v Chelsea".
const ASK_BUILD_VOCAB = new Set([
  'build',
  'building',
  'make',
  'create',
  'generate',
  'longshot',
  'longshots',
  'accumulator',
  'accumulators',
  'acca',
  'parlay',
  'league',
  'leagues',
  'champions',
  'championship',
  'europa',
  'conference',
  'saudi',
  'premier',
  'liga',
  'serie',
  'bundesliga',
  'ligue',
  'eredivisie',
  'mls',
  'uefa',
  'cup',
  'looking',
  'want',
  'need',
  'include',
  'including',
  'containing',
  'contain',
  'only',
  'accurate',
  'accuracy',
  'possible',
  'safest',
  'safer',
  'pick',
  'picks',
  'leg',
  'legs',
  'different',
  'other',
  'change',
  'reshuffle',
  'lower',
  'raise',
  'higher',
  'reduce',
  'increase',
  'smaller',
  'bigger',
  'push',
  'risk',
  'mode',
  'low',
  'high',
  'big',
  'small',
  'football',
  'soccer',
  'sports',
  'sport',
  'mixed',
]);

export function askBuildFixtureQuery(question) {
  return askTeamQuery(question)
    .split(' ')
    .filter((token) => token && !ASK_BUILD_VOCAB.has(token))
    .join(' ');
}

function addIsoDays(day, offset) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function askBuildDateRange(question, now = Date.now()) {
  const text = String(question || '');
  const isoRange = text.match(/\b(?:from\s+)?(\d{4}-\d{2}-\d{2})\s+(?:to|through|until|and)\s+(\d{4}-\d{2}-\d{2})\b/i);
  if (isoRange) return { startDay: isoRange[1], endDay: isoRange[2] };

  const weekdays = {
    sunday: 0,
    monday: 1,
    tuesday: 2,
    wednesday: 3,
    thursday: 4,
    friday: 5,
    saturday: 6,
  };
  const dayRange = text.match(
    /\b(?:from|between)\s+(today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+(?:to|through|until|and)\s+(today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i,
  );
  if (dayRange) {
    const today = lagosDay(now);
    const currentWeekday = new Date(`${today}T00:00:00Z`).getUTCDay();
    const offsetFor = (value) => {
      const lower = value.toLowerCase();
      if (lower === 'today') return 0;
      if (lower === 'tomorrow') return 1;
      return (weekdays[lower] - currentWeekday + 7) % 7;
    };
    const startOffset = offsetFor(dayRange[1]);
    let endOffset = offsetFor(dayRange[2]);
    if (endOffset < startOffset) endOffset += 7;
    return {
      startDay: addIsoDays(today, startOffset),
      endDay: addIsoDays(today, endOffset),
    };
  }

  if (/\bweekend\b/i.test(text)) {
    const today = lagosDay(now);
    const currentWeekday = new Date(`${today}T00:00:00Z`).getUTCDay();
    // Saturday-Sunday of the week we are in. Sunday is already the weekend
    // that is under way, so it resolves to today rather than six days ahead.
    const offset = currentWeekday === 0 ? 0 : 6 - currentWeekday;
    return {
      startDay: addIsoDays(today, offset),
      endDay: addIsoDays(today, offset + (currentWeekday === 0 ? 0 : 1)),
    };
  }

  if (/\btomorrow\b/i.test(text)) {
    const day = lagosDay(now + 86_400_000);
    return { startDay: day, endDay: day };
  }
  if (/\btoday\b|\btonight\b/i.test(text)) {
    const day = lagosDay(now);
    return { startDay: day, endDay: day };
  }
  return null;
}

/** "65% and up", "at least 70 percent", "minimum 65%". A bare number with no
 * percent sign is an odds target, not a chance, so it is ignored here. */
export function askMinChance(question) {
  const match = String(question || '').match(/\b(\d{1,2}(?:\.\d+)?)\s*(?:%|percent\b)/i);
  if (!match) return null;
  const chance = Number(match[1]);
  return Number.isFinite(chance) && chance >= 1 && chance <= 99 ? chance : null;
}

export function parseAskBuildRequest(question, { now = Date.now() } = {}) {
  const text = String(question || '');
  const hasVerb = /\b(build|make|create|generate|give me)\b/i.test(text);
  // "build a 50 game slip of both teams to receive a card": the leg count is the
  // request, so no odds target is needed.
  const cardAsk =
    /both teams? (to )?(receive|get) a (card|booking)/i.test(text) ||
    /\bcard legs?\b/i.test(text) ||
    /\bbookings? legs?\b/i.test(text);
  const keeperAsk = /(goalkeeper|keeper|goalie).*(save|saves)/i.test(text) && /\bsaves?\b/i.test(text);
  // "over shots", "shots on target over", "a shots on target slip". Under asks
  // stay out of the counted Over preferences until an Under choice exists.
  const shotsTargetAsk = /\bshots?\s+on\s+target\b/i.test(text);
  const wantsUnder = /\bunder\b/i.test(text);
  const shotsAsk = /\bshots?\b/i.test(text) && /\bover\b/i.test(text) && !shotsTargetAsk;
  const shotsMarket = wantsUnder ? null : shotsTargetAsk ? 'shots-on-target-over' : shotsAsk ? 'shots-over' : null;
  const allGamesAsk = /\ball\s+(?:the\s+)?(?:upcoming\s+)?(?:games?|matches?|fixtures?)\b/i.test(text);
  const askedLegs = Number((text.match(/\b(\d{1,2})\s*(?:games?|legs?|matches?|fold)\b/i) || [])[1]);
  const askedChance = askMinChance(text);
  // "today and tomorrow" is one window of two days.
  const bothDays = /\btoday\b/i.test(text) && /\btomorrow\b/i.test(text);
  const cardRange = bothDays
    ? { startDay: lagosDay(now), endDay: lagosDay(now + 86_400_000) }
    : askBuildDateRange(text, now) || {};
  if (
    hasVerb &&
    (cardAsk || keeperAsk || shotsMarket) &&
    ((askedLegs >= 2 && askedLegs <= MAX_COUNTED_LEGS) || allGamesAsk)
  ) {
    return {
      target: 1.2,
      legs: allGamesAsk && !askedLegs ? MAX_COUNTED_LEGS : askedLegs,
      marketPreference: keeperAsk ? 'each-keeper-save' : shotsMarket || 'both-teams-card',
      ...(askedChance ? { minChance: askedChance } : {}),
      ...cardRange,
    };
  }
  // "card legs at 65% and up": the chance floor picks the legs, so no leg count.
  if ((hasVerb || cardRange.startDay) && (cardAsk || shotsMarket) && askedChance && !keeperAsk) {
    return {
      target: 1.2,
      marketPreference: shotsMarket || 'both-teams-card',
      minChance: askedChance,
      ...cardRange,
    };
  }
  const target = askOddsTarget(text);
  const drawAsk = parseDrawAsk(text);
  if (drawAsk) {
    return {
      ...(target >= 1.2 && target <= 5000 && !drawAsk.legs
        ? { target }
        : { target: 1.2, legs: drawAsk.legs || DRAW_LIMITS.legs }),
      marketPreference: 'draw',
      ...(askedChance ? { minChance: askedChance } : {}),
      ...cardRange,
    };
  }
  if (
    (hasVerb || /\b(pick|find|choose|get|safest|best)\b/i.test(text)) &&
    !(target >= 1.2) &&
    /\b(nba|basketball)\b/i.test(text) &&
    !/\b(football|soccer|nfl|mlb|nhl|baseball|hockey|wnba)\b/i.test(text)
  ) {
    const count = Number((text.match(/\b(\d{1,2})\s*(?:\w+\s+){0,2}(?:games?|legs?|matches|picks?)\b/i) || [])[1]);
    return {
      target: 1.2,
      legs: count >= 2 ? Math.min(count, MAX_BUILD_LEGS) : NBA_LIMITS.legs,
      marketPreference: 'any',
      sport: 'nba',
      ...cardRange,
    };
  }
  if (!(target >= 1.2 && target <= 5000)) return null;
  // "safest 60 odds football slip for this weekend" is a build too: it carries
  // its own target and range without a verb. Requiring the range keeps
  // "different picks" (no target, no range) on the follow-up path.
  const range = askBuildDateRange(text, now);
  if (!hasVerb && !range) return null;
  const marketPreference = /\b(draw no bet|dnb)\b/i.test(question)
    ? 'draw-no-bet'
    : /\b(team to score|score a goal|to score a goal|1\+ goal)\b/i.test(question)
      ? 'team-to-score'
      : /\b(3|three) goals? in a row\b/i.test(question) && /\bno\b/i.test(question)
        ? 'three-in-a-row-no'
        : 'any';
  const leagues = parseAskBuildLeagues(text);
  const profile = /\b(accurate|accuracy|as accurate|safest|safe as possible|low risk|surest|bankers?)\b/i.test(text)
    ? 'accuracy'
    : null;
  return {
    target,
    marketPreference,
    ...(leagues.length ? { leagues } : {}),
    ...(profile ? { profile } : {}),
    ...(range || {}),
  };
}

// League scope named in plain words: "champions league and championship only".
const ASK_LEAGUE_ALIASES = [
  { pattern: /\bchampions league\b|\bucl\b/i, label: 'Champions League' },
  { pattern: /\beuropa league\b|\buel\b/i, label: 'Europa League' },
  { pattern: /\bconference league\b/i, label: 'Conference League' },
  { pattern: /\bpremier league\b|\bepl\b/i, label: 'Premier League' },
  { pattern: /\bchampionship\b/i, label: 'Championship' },
  { pattern: /\bsaudi\b/i, label: 'Saudi Pro League' },
  { pattern: /\bla liga\b/i, label: 'La Liga' },
  { pattern: /\bserie a\b/i, label: 'Serie A' },
  { pattern: /\bbundesliga\b/i, label: 'Bundesliga' },
  { pattern: /\bligue 1\b/i, label: 'Ligue 1' },
  { pattern: /\beredivisie\b/i, label: 'Eredivisie' },
  { pattern: /\bmls\b/i, label: 'MLS' },
];

export function parseAskBuildLeagues(question) {
  const text = String(question || '');
  return ASK_LEAGUE_ALIASES.filter((entry) => entry.pattern.test(text))
    .map((entry) => entry.label)
    .slice(0, 8);
}

// A follow-up on the slip already in the thread: "lower to 60 odds",
// "safest picks", "different picks". The client sends the last build's frame.
export function parseAskAdjust(question, lastBuild) {
  if (!lastBuild || typeof lastBuild !== 'object') return null;
  const target = Number(lastBuild.target);
  if (!(target >= 1.2 && target <= 5000)) return null;
  const text = String(question || '');
  const wantsLower = /\b(lower|reduce|bring (?:it )?down|smaller|drop)\b/i.test(text);
  const wantsHigher = /\b(raise|increase|push (?:it )?up|bigger)\b/i.test(text);
  const wantsSafer = /\b(safer|safest|accurate|accuracy|surest|banker)\b/i.test(text);
  const wantsDifferent = /\b(different|other|new|change|reshuffle)\b[^.]{0,20}\b(picks?|legs?|games?|ticket)\b/i.test(
    text,
  );
  if (!wantsLower && !wantsHigher && !wantsSafer && !wantsDifferent) return null;
  const askedTarget = askOddsTarget(text);
  const nextTarget = askedTarget || (wantsLower ? Math.max(1.5, Number((target * 0.6).toFixed(0))) : target);
  const excludeEventIds =
    wantsDifferent && !askedTarget
      ? (Array.isArray(lastBuild.pickedEventIds) ? lastBuild.pickedEventIds : []).map(String).slice(0, 20)
      : [];
  return {
    target: nextTarget,
    profile: wantsSafer ? 'accuracy' : lastBuild.profile === 'accuracy' ? 'accuracy' : 'standard',
    excludeEventIds,
  };
}

const clip = (value, max) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

// The slip the punter is looking at, in the shape the model may quote. Without
// it the model answered follow-ups from the live feed and miscounted the legs.
export function askLastSlip(lastBuild) {
  if (!lastBuild || typeof lastBuild !== 'object') return null;
  const source = Array.isArray(lastBuild.picks) ? lastBuild.picks : [];
  const legs = source
    .slice(0, 15)
    .map((pick) => ({
      event: clip(pick?.event, 120),
      market: clip(pick?.market, 80),
      pick: clip(pick?.pick, 60),
      price: Number.isFinite(Number(pick?.price)) ? Number(pick.price) : null,
    }))
    .filter((leg) => leg.event);
  const legCount = Math.max(Number(lastBuild.legCount) || 0, source.length, legs.length);
  if (!legCount) return null;
  const combined = Number(lastBuild.combined);
  const target = Number(lastBuild.target);
  return {
    legCount,
    legs,
    legsListed: legs.length,
    combinedOdds: Number.isFinite(combined) && combined > 1 ? combined : null,
    target: Number.isFinite(target) && target > 1 ? target : null,
    startDay: clip(lastBuild.startDay, 10) || null,
    endDay: clip(lastBuild.endDay || lastBuild.startDay, 10) || null,
    sport: clip(lastBuild.sport, 20) || null,
  };
}

// "50 odds", "50-odds", "50odds", the common "50-0dds" typo, "1k odds", "20x odds".
const ODDS_TARGET = /(?:^|[^\w.])(\d+(?:\.\d+)?)\s*(k)?[\s-]*(?:x\s*)?(?:combined\s*)?[o0]dds?\b/i;

export function askOddsTarget(question) {
  const match = String(question || '').match(ODDS_TARGET);
  if (!match) return null;
  const target = Number(match[1]) * (match[2] ? 1000 : 1);
  return Number.isFinite(target) ? target : null;
}

const CAP_WORDS =
  /\b(below|under|at most|max(?:imum)?|no more than|not more than|less than|lower than|within|not above|not over)\b/i;
const BOOK_WORDS =
  /^(sporty(?:bet)?|bet9ja|1xbet|22bet|betking|bet365|msport|nairabet|merrybet|betway|gokabet|paripesa|melbet|betano)$/i;

// A code-shaped token in free text. Odds phrases ("50-0dds"), bookmaker names
// and tipster handles written in mixed case ("SureOdds247") are not codes.
export function askCodeIn(question) {
  const text = String(question || '');
  const url = text.match(/https?:\/\/\S+/i)?.[0];
  const fromUrl = url ? extractBookingCode(url) : '';
  if (fromUrl && CODE_SHAPE.test(fromUrl)) return fromUrl.toUpperCase();
  const token = (text.match(/\b[A-Za-z0-9]{4,24}\b/g) || []).find(
    (value) =>
      /[a-z]/i.test(value) &&
      /\d/.test(value) &&
      !/[o0]dds?$/i.test(value) &&
      !BOOK_WORDS.test(value) &&
      !(/[a-z]/.test(value) && /[A-Z]/.test(value)),
  );
  if (token) return token.toUpperCase();
  // Some SportyBet codes have no digit: six capitals inside an ordinary sentence.
  if (!/[a-z]/.test(text)) return '';
  return (text.match(/\b[A-Z]{6}\b/g) || []).find((value) => !BOOK_WORDS.test(value)) || '';
}

function lastCodeFrom(value) {
  const code = extractBookingCode(value || '');
  return code && CODE_SHAPE.test(code) ? code.toUpperCase() : '';
}

// Returns null when the question is not a trim, { needCode: true } when it is
// one but no code was given or remembered, else { code, target, cap }.
export function parseAskTrimRequest(question, { lastCode = '' } = {}) {
  const text = String(question || '');
  if (!/\b(trim|shorten|reduce|cut(?: down)?|bring (?:it )?down)\b/i.test(text)) return null;
  const target = askOddsTarget(text);
  if (!(target >= 1.2 && target <= 100000)) return null;
  const cap = CAP_WORDS.test(text);
  const code = askCodeIn(text) || lastCodeFrom(lastCode);
  if (!code || !CODE_SHAPE.test(code)) return { needCode: true, target, cap };
  return { code, target, cap };
}

// "how has SureOdds247 done this month", "is @tipster any good". Picks are not
// logged before kickoff here, so there is no honest record to quote.
export function parseAskTipster(question) {
  const text = String(question || '');
  const handle =
    text.match(/@([A-Za-z0-9_]{2,30})/)?.[1] ||
    (text.match(/\b[A-Za-z0-9_]{4,30}\b/g) || []).find(
      (token) => /[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token),
    );
  const asksRecord =
    /\b(how (?:has|have|is|did|does)|record|win ?rate|hit ?rate|roi|done|doing|performed|performing|any good|legit|reliable)\b/i.test(
      text,
    );
  if (/\b(tipsters?|cappers?|punters?)\b/i.test(text) && asksRecord) return { handle: handle || null };
  if (handle && asksRecord) return { handle };
  return null;
}

// "convert 23C8KF9F to SportyBet", "convert this to bet9ja".
export function parseAskConvert(question, { lastCode = '' } = {}) {
  const text = String(question || '');
  const verb = text.match(/\b(convert|transfer|move|switch|rebook)\b/i)?.[1]?.toLowerCase();
  if (!verb) return null;
  const to =
    text.match(
      /\b(?:to|into|for|on)\s+(sporty(?:bet)?|bet9ja|1xbet|22bet|betking|bet365|msport|nairabet|merrybet|betway|gokabet|paripesa|melbet|betano)\b/i,
    )?.[1] || '';
  // "move"/"switch" are everyday words ("will the odds move"); only treat them
  // as a conversion when a destination book is named.
  if ((verb === 'move' || verb === 'switch') && !to) return null;
  const code = askCodeIn(text) || lastCodeFrom(lastCode);
  const target = /^sporty/i.test(to) ? 'sportybet' : to.toLowerCase();
  return { code: code || null, target: target || 'sportybet' };
}

// "turn 100 naira into 1m", "I have ₦500 and want to win 50k".
const MONEY =
  /(?<![\w.,])(?:₦|ngn|n)?\s*(\d[\d,]*(?:\.\d+)?)(?![.,]?\d)\s*(k|m|thousand|million)?\b(?!\s*(?:x|odds?|games?|legs?|matches|picks?|days?|%))/gi;
export function parseAskStake(question) {
  const text = String(question || '');
  if (!/₦|\b(?:naira|ngn|n\d)/i.test(text)) return null;
  if (!/\b(?:win|turn|into|gives?|get|make|returns?|pays?|payout)\b/i.test(text)) return null;
  const size = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6 };
  const amounts = [...text.matchAll(MONEY)].map(
    ([, value, unit]) => Number(value.replace(/,/g, '')) * (size[unit?.toLowerCase()] || 1),
  );
  if (amounts.length !== 2) return null;
  const [stake, win] = amounts.sort((a, b) => a - b);
  return stake >= 1 && win > stake ? { stake, win } : null;
}

/** Plans and books a slip that pays a stated win, for the chat. */
async function askStakeSlip(env, { stake, win }, range) {
  const reply = (answer, build = null) => json({ answer, aiError: null, event: null, build });
  const planned = await ownCall(handlePlan, env, { stake, win, ...range });
  const slip = planned.data.slips?.find((row) => row.id !== 'smaller');
  if (!slip) return reply(planned.data.error || 'No slip could be built for that amount.');
  const booked = await ownCall(handlePlanCode, env, {
    stake,
    selections: slip.picks.map((pick) => pick.sportySelection),
  });
  if (!booked.data.bookingCode) return reply(booked.data.error || 'SportyBet could not make the code.');
  const final = { ...slip, ...booked.data.slip };
  const naira = (value) => `₦${Math.round(value).toLocaleString('en')}`;
  const chance = final.chance > 0 ? Math.round(1 / final.chance) : 0;
  const bonus = final.bonusPays ? `, with ${naira(final.bonusPays)} of it from SportyBet's win bonus` : '';
  return reply(
    `${naira(stake)} on this slip pays about ${naira(final.pays)}${bonus}. It has ${final.legs} games${chance > 1 ? ` and wins about 1 time in ${chance.toLocaleString('en')}` : ''}.`,
    {
      sportLabel: 'Football',
      startDay: planned.data.startDay,
      endDay: planned.data.endDay,
      target: Number((win / stake).toFixed(2)),
      combined: final.odds,
      // The win is what was asked for, and the bonus counts towards it.
      reachedTarget: true,
      considered: planned.data.games,
      bookingCode: booked.data.bookingCode,
      picks: slip.picks.map(({ label, ...pick }) => ({ ...pick, market: '', pick: label })),
    },
  );
}

function askLeagueKeys(sport, question) {
  const text = String(question || '').toLowerCase();
  const inferred = /\b(basketball|nba)\b/.test(text)
    ? 'nba'
    : /\b(hockey|nhl)\b/.test(text)
      ? 'nhl'
      : /\b(baseball|mlb)\b/.test(text)
        ? 'mlb'
        : /\b(nfl|american football)\b/.test(text)
          ? 'nfl'
          : /\b(football|soccer|corner|corners|draw)\b/.test(text)
            ? 'football'
            : null;
  const selected = sport === 'all' ? inferred || 'all' : sport;
  if (selected === 'all') return Object.keys(LEAGUES);
  if (selected === 'football') return SLIP_RESEARCH_LEAGUES;
  if (LEAGUES[selected]) return [selected];
  return null;
}

function askBuildAnswer(build, buildSport) {
  const dateRange =
    build.startDay === build.endDay ? `for ${build.startDay}` : `from ${build.startDay} through ${build.endDay}`;
  const result = Number(build.combined).toFixed(2);
  const targetStatus = build.reachedTarget ? 'the target was met' : 'the target was not reached';
  // A build that asked for every sport can still come back as one sport when
  // that is all the feed priced; use the slip's own label then.
  const selectionLabel = build.sportLabel
    ? build.sportLabel
    : buildSport === 'all'
      ? 'mixed-sport'
      : buildSport === 'football'
        ? 'football'
        : buildSport;
  const spread =
    Array.isArray(build.leagueBreakdown) && build.leagueBreakdown.length
      ? ` ${build.leagueBreakdown.map((row) => `${row.legs} ${row.league}`).join(', ')}.`
      : '';
  const requested = Array.isArray(build.requestedLeagues) ? build.requestedLeagues : [];
  const missing = requested.filter(
    (token) => !(build.leagueBreakdown || []).some((row) => String(row.league).toLowerCase().includes(token)),
  );
  const missingText = missing.length ? ` No priced pick made the ticket from ${missing.join(' or ')}.` : '';
  const picks = Array.isArray(build.picks) ? build.picks : [];
  const averageFair = picks.length
    ? Math.round(picks.reduce((sum, pick) => sum + Number(pick.fair || 0), 0) / picks.length)
    : 0;
  const accuracyText =
    build.profile === 'accuracy' && picks.length ? ` Average market probability ${averageFair}%.` : '';
  const riskyText = build.riskyFallback
    ? ` Safer legs could not get there, so it uses riskier prices: ${picks.filter((pick) => pick.risky).length} leg(s) are marked risky, and the slip's chance at the book's prices is about ${build.winChance}%.`
    : '';
  const modelSwaps = picks.filter((pick) => pick.modelSwapped).length;
  const modelText = modelSwaps
    ? ` The goals model strongly disputed ${modelSwaps} picked leg(s); each was swapped for another priced leg on the same fixture.`
    : '';
  const splitCodes = (build.bookingCodes || []).filter((entry) => entry.code).length;
  const codeStatus = build.bookingCode
    ? splitCodes > 1
      ? `The slip was split into ${splitCodes} verified SportyBet booking codes (one code holds ${MAX_SHARE_SELECTIONS} legs); no bet was placed.`
      : 'A verified SportyBet booking code is ready to review; no bet was placed.'
    : build.bookingCodeMessage || 'No verified bookmaker booking code was created.';
  if (build.byHand) {
    const short = build.legsRequested > picks.length ? ` Only ${picks.length} have card prices ${dateRange}.` : '';
    const together =
      picks.length > 1 ? ` All ${picks.length} together land about ${Math.round(build.winChance)}% of the time.` : '';
    return `These are the ${picks.length} games ${dateRange} where both teams are likeliest to get a card, each about ${averageFair}%.${short}${together} ${build.bookingCodeMessage}`;
  }
  if (build.marketPreference === 'draw') {
    const short = build.legsRequested > picks.length ? ` Only ${picks.length} draws were on sale for those days.` : '';
    const missed = build.legsRequested || build.reachedTarget ? '' : ` That is short of your ${build.target} odds.`;
    return `I looked at ${build.considered} matches and took the ${picks.length} likeliest to draw ${dateRange}: ${result} combined odds.${missed}${short} Each one draws about ${averageFair}% of the time, so all ${picks.length} landing together is about 1 in ${Math.round(100 / build.winChance).toLocaleString('en')}. ${codeStatus}`;
  }
  if (build.sport === 'nba' && build.legsRequested) {
    return `I built a ${picks.length}-game NBA slip ${dateRange} at ${result} combined odds, about ${build.winChance}% to win.${build.gamesNotOpen ? ` ${build.gamesNotOpen} more game(s) are not open on SportyBet yet.` : ''} ${codeStatus} Check every leg and current price before placing anything.`;
  }
  if (build.legsRequested) {
    const got = picks.length;
    const marketName = build.marketLabel || 'Both Teams to Receive a Card';
    const pickWord =
      got && picks.every((pick) => /^yes$/i.test(pick.pick || ''))
        ? 'Yes'
        : got && picks.every((pick) => /^no$/i.test(pick.pick || ''))
          ? 'No'
          : 'Over';
    const floor =
      Number(build.minChance) >= 1
        ? ` Each leg has at least a ${build.minChance}% market chance${build.minChanceRequested ? `; I took every game at ${build.minChance}% or higher, with no leg count` : ''}.`
        : '';
    return `I built a ${got}-game football slip of ${marketName} — ${pickWord} ${dateRange} at ${result} combined odds. Each leg is that exact SportyBet market, one game per leg.${floor}${got < build.legsRequested ? ` Only ${got} games priced that market in this window, so the slip is ${got} legs, not ${build.legsRequested}.` : ''}${spread} ${codeStatus} Check every leg and current price before placing anything.`;
  }
  return `I built a ${selectionLabel} shortlist ${dateRange} at ${result} combined odds; your ${build.target} target: ${targetStatus}.${spread}${missingText}${accuracyText}${riskyText}${modelText} ${codeStatus} Check every leg and current price before placing anything.`;
}

async function askBuildShortlist(request, env, params) {
  const targetUrl = new URL(request.url);
  targetUrl.pathname = '/api/build';
  const buildResponse = await handleBuild(
    new Request(targetUrl, {
      method: 'POST',
      headers: {
        origin: request.headers.get('origin') || targetUrl.origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify(params),
    }),
    env,
  );
  const build = await buildResponse.json().catch(() => ({}));
  if (!buildResponse.ok) {
    return { status: buildResponse.status, payload: { error: build.error || 'Could not build a slip' } };
  }
  return {
    status: 200,
    payload: { answer: askBuildAnswer(build, params.sport), aiError: null, event: null, build },
  };
}

const AI_OFF =
  'AI chat is not set up on this copy of the site. I can still build, edit, trim, split and convert slips here.';

async function handleAsk(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }

  const question = String(body.question || '')
    .slice(0, 400)
    .trim();
  if (!question) return json({ error: 'Ask a question first' }, 400);
  const lastCode = lastCodeFrom(String(body.lastCode || '').slice(0, 200));

  const tipsters = tipsterService(env);
  let tipster = parseAskTipster(question);
  // A followed tipster named in plain words ("how has naijatips done").
  if (!tipster && tipsters && /\b(how|record|done|doing|win ?rate|roi|legit|any good)\b/i.test(question)) {
    const known = new Set((await tipsters.list().catch(() => [])).map((row) => row.handle));
    const named = tokens(question).find((token) => known.has(token) || known.has(`x_${token}`));
    if (named) tipster = { handle: named };
  }
  if (tipster?.handle && tipsters) {
    const record = await tipsters.find(tipster.handle).catch(() => null);
    if (record) {
      return json({ answer: tipsterAnswer(record, question), aiError: null, event: null, tipster: record.handle });
    }
  }
  if (tipster) {
    const who = tipster.handle ? `${tipster.handle}'s` : "a tipster's";
    return json({
      answer: `I can't give you ${who} record honestly. Sport Analyst doesn't log tipsters' picks before kickoff, and a record rebuilt from screenshots after the results are known is easy to cherry-pick. If you paste one of their codes, I'll read each leg against the live price, form and head-to-head. ${tipsters ? ' To start a fair record, add their Telegram channel or an X post in Tipsters: only picks posted before kickoff are counted.' : ''} To follow your own codes, add them to My slips.`,
      aiError: null,
      event: null,
    });
  }

  const splitRequest = parseAskSplit(question, { lastCode });
  if (splitRequest?.needCode) {
    return json({
      answer: 'Which slip? Paste the code with the request, e.g. "split MAG1NM by kickoff time".',
      aiError: null,
      event: null,
    });
  }
  if (splitRequest) {
    const targetUrl = new URL(request.url);
    targetUrl.pathname = '/api/split';
    const splitResponse = await handleSplit(
      new Request(targetUrl, {
        method: 'POST',
        headers: { origin: request.headers.get('origin') || targetUrl.origin, 'content-type': 'application/json' },
        body: JSON.stringify(splitRequest),
      }),
    );
    const split = await splitResponse.json().catch(() => ({}));
    if (!splitResponse.ok) {
      return json({ answer: split.error || `I couldn't split ${splitRequest.code}.`, aiError: null, event: null });
    }
    return json({
      answer: splitAnswer(splitRequest.code, splitRequest.windowMinutes, split),
      aiError: null,
      event: null,
      split,
      code: splitRequest.code,
    });
  }

  const convertRequest = parseAskConvert(question, { lastCode });
  if (convertRequest) {
    if (!convertRequest.code) {
      return json({
        answer: 'Paste the booking code in Convert, or add a screenshot of the slip there.',
        aiError: null,
        event: null,
        convert: { code: '', target: 'sportybet', run: false },
      });
    }
    if (convertRequest.target !== 'sportybet') {
      return json({
        answer: `I can't create a ${convertRequest.target === 'bet9ja' ? 'Bet9ja' : convertRequest.target} code. No Nigerian bookmaker apart from SportyBet lets outside apps book a slip, so SportyBet is the only destination here. I can read ${convertRequest.code} if it's a SportyBet or Bet9ja code and rebuild it as a SportyBet code. Ask "convert ${convertRequest.code} to SportyBet", or open it in Convert to copy the legs out by hand.`,
        aiError: null,
        event: null,
        convert: { code: convertRequest.code, target: 'sportybet', run: false },
        code: convertRequest.code,
      });
    }
    return json({
      answer: `Converting ${convertRequest.code} to SportyBet on the Convert page. Any game that can't be matched is listed there with the reason.`,
      aiError: null,
      event: null,
      convert: { code: convertRequest.code, target: 'sportybet', run: true },
      code: convertRequest.code,
    });
  }

  const trimRequest = parseAskTrimRequest(question, { lastCode });
  if (trimRequest?.needCode) {
    return json({
      answer: `Which slip? Paste the code with the request, e.g. "trim MAG1NM ${trimRequest.cap ? 'below' : 'to'} ${trimRequest.target} odds". Once you've opened or trimmed a code here, "this slip" means that code.`,
      aiError: null,
      event: null,
    });
  }
  if (trimRequest) {
    const targetUrl = new URL(request.url);
    targetUrl.pathname = '/api/trim';
    const trimResponse = await handleTrim(
      new Request(targetUrl, {
        method: 'POST',
        headers: {
          origin: request.headers.get('origin') || targetUrl.origin,
          'content-type': 'application/json',
        },
        body: JSON.stringify(trimRequest),
      }),
    );
    const trim = await trimResponse.json().catch(() => ({}));
    if (!trimResponse.ok) return json({ error: trim.error || 'Could not trim the slip' }, trimResponse.status);
    const result = Number(trim.combined).toFixed(2);
    const codeStatus = trim.bookingCode
      ? 'A new SportyBet code is ready to load and review. No bet was placed.'
      : 'No new SportyBet code was created.';
    const answer = !trim.kept.length
      ? `No leg on ${trimRequest.code} fits ${trimRequest.cap ? 'under' : 'toward'} ${trimRequest.target} odds, so there is nothing to keep.`
      : trimRequest.cap
        ? `I trimmed ${trimRequest.code} to ${result} combined odds, at or under your ${trimRequest.target} limit, and kept the ${trim.kept.length} safest leg(s). ${codeStatus}`
        : `I trimmed ${trimRequest.code} to ${result} combined odds, ${trim.reached ? 'met' : 'did not reach'} the ${trimRequest.target} target, and kept ${trim.kept.length} leg(s). ${codeStatus}`;
    return json({ answer, aiError: null, event: null, trim, code: trimRequest.code });
  }
  const sport = String(body.sport || 'all').toLowerCase();
  const stakeRequest = parseAskStake(question);
  if (stakeRequest) return askStakeSlip(env, stakeRequest, askBuildDateRange(question) || {});

  const parsedBuildRequest = parseAskBuildRequest(question);
  // Builder toolbar options: "Both teams to receive a card" and a minimum
  // chance turn the question into a card build even when it names no count.
  const uiMarket = String(body.marketPreference || 'any');
  const uiMarketOk = BUILD_MARKET_PREFERENCES.has(uiMarket) && uiMarket !== 'any';
  const uiChanceRaw = Number(body.minChance);
  const uiChanceOk =
    body.minChance !== undefined &&
    body.minChance !== null &&
    body.minChance !== '' &&
    Number.isFinite(uiChanceRaw) &&
    uiChanceRaw >= 1 &&
    uiChanceRaw <= 99;
  let buildRequest = parsedBuildRequest;
  if (uiMarketOk && uiChanceOk) {
    const range = askBuildDateRange(question) || {};
    buildRequest = {
      target: 1.2,
      marketPreference: uiMarket,
      minChance: uiChanceRaw,
      ...(parsedBuildRequest?.legs ? { legs: parsedBuildRequest.legs } : {}),
      ...range,
    };
  } else if (parsedBuildRequest && uiMarketOk) {
    buildRequest = { ...parsedBuildRequest, marketPreference: uiMarket };
  }
  if (buildRequest && uiChanceOk) buildRequest = { ...buildRequest, minChance: uiChanceRaw };
  if (
    !buildRequest &&
    uiMarketOk &&
    COUNTED_MARKETS[uiMarket] &&
    /\ball\s+(?:the\s+)?(?:games?|matches?|fixtures?)\b/i.test(question)
  ) {
    buildRequest = {
      target: 1.2,
      legs: MAX_COUNTED_LEGS,
      marketPreference: uiMarket,
      ...(askBuildDateRange(question) || {}),
    };
  }
  if (
    !buildRequest &&
    uiMarket === 'draw' &&
    /\b(build|give|find|show|slip|games?|picks?|legs?|teams?|\d+)\b/i.test(question)
  ) {
    const count = Number((question.match(/\b(\d{1,2})\b/) || [])[1]);
    buildRequest = {
      target: 1.2,
      legs: count >= 1 ? count : DRAW_LIMITS.legs,
      marketPreference: 'draw',
      ...(askBuildDateRange(question) || {}),
    };
  }
  if (buildRequest && COUNTED_MARKETS[buildRequest.marketPreference] && buildRequest.minChance && !buildRequest.legs) {
    buildRequest = { ...buildRequest, target: 1.2 };
  }
  const teamQuery = askTeamQuery(question);
  const fixtureQuery = askBuildFixtureQuery(question);
  const mentionedSports = [
    { pattern: /\b(nba|basketball)\b/i, sport: 'nba' },
    { pattern: /\b(nfl|american football)\b/i, sport: 'nfl' },
    { pattern: /\b(mlb|baseball)\b/i, sport: 'mlb' },
    { pattern: /\b(nhl|hockey)\b/i, sport: 'nhl' },
    { pattern: /\b(football|soccer)\b/i, sport: 'football' },
  ]
    .filter((entry) => entry.pattern.test(question))
    .map((entry) => entry.sport);
  const unsupportedBuildSport = /\b(tennis|volleyball|table tennis|darts|rugby|cricket|handball|badminton)\b/i.test(
    question,
  );
  const buildSport =
    sport === 'all'
      ? new Set(mentionedSports).size > 1
        ? 'all'
        : buildRequest?.leagues?.length
          ? 'football'
          : mentionedSports[0] || 'all'
      : sport;
  // A sentence that carries its own build verb, target and date range is a new
  // build, not a follow-up: "build a 60 odds slip for this weekend in accuracy
  // mode" must not inherit the previous slip's single day or its frame.
  const adjustment = !fixtureQuery && !buildRequest ? parseAskAdjust(question, body.lastBuild) : null;
  if (adjustment) {
    const last = body.lastBuild;
    // A follow-up that names its own range or league ("safest picks this
    // weekend") uses that frame, not the stale one from the previous slip.
    const ownRange = askBuildDateRange(question) || {};
    const ownLeagues = parseAskBuildLeagues(question);
    const result = await askBuildShortlist(request, env, {
      target: adjustment.target,
      startDay: String(ownRange.startDay || last.startDay || body.day || '').slice(0, 10),
      endDay: String(ownRange.endDay || last.endDay || last.startDay || body.day || '').slice(0, 10),
      sport: String(mentionedSports[0] || last.sport || buildSport || 'football'),
      leagues: ownLeagues.length ? ownLeagues : Array.isArray(last.leagues) ? last.leagues.slice(0, 8) : undefined,
      profile: adjustment.profile,
      excludeEventIds: adjustment.excludeEventIds,
    });
    return json(result.payload, result.status);
  }
  // A card slip names its market, not a fixture: "both teams to receive a card"
  // must not be read as a team search.
  const namesMarket = buildRequest?.legs || buildRequest?.minChance || buildRequest?.marketPreference === 'draw';
  if (buildRequest && (!fixtureQuery || namesMarket) && !unsupportedBuildSport) {
    const result = await askBuildShortlist(request, env, {
      ...buildRequest,
      // Ask builds lead with the market's own probability: the punter asked for a
      // slip they can live with, not the longest shot the feed will carry.
      profile: buildRequest.profile || 'accuracy',
      // Counted markets are football markets, whatever the search scope says.
      sport:
        COUNTED_MARKETS[buildRequest.marketPreference] || buildRequest.marketPreference === 'draw'
          ? 'football'
          : buildRequest.sport || buildSport,
      day:
        buildRequest.startDay ||
        (/\btomorrow\b/i.test(question)
          ? lagosDay(Date.now() + 86_400_000)
          : /\b(today|tonight)\b/i.test(question)
            ? lagosDay()
            : String(body.day || '').slice(0, 10)),
    });
    return json(result.payload, result.status);
  }
  if (buildRequest && !teamQuery && unsupportedBuildSport) {
    return json({
      answer:
        'I do not have a priced, verified feed for that sport yet. I can build from supported football, NBA, NFL, MLB, or NHL prices; I will not substitute another sport without telling you.',
      aiError: null,
      event: null,
    });
  }
  const leagueKeys = askLeagueKeys(sport, question);
  if (!leagueKeys) return json({ error: `Unknown sport "${sport}"` }, 400);

  const packs = await mapLimit(leagueKeys, 8, async (key) => {
    try {
      const { events } = await loadEventsCached(env, key);
      return events
        .filter((row) => !row.completed)
        .map((row) => ({
          ...row,
          league: key,
          leagueLabel: row.leagueLabel || LEAGUES[key].label,
        }));
    } catch (error) {
      logError(`Ask feed unavailable for ${key}:`, error);
      return [];
    }
  });
  const upcoming = packs.flat().sort((a, b) => new Date(a.start || 0) - new Date(b.start || 0));
  const search = askTeamQuery(question);
  const matching = search
    ? upcoming
        .map((row) => ({ row, score: scoreEvent(row, search) }))
        .filter((hit) => hit.score >= 0.5)
        .sort((a, b) => b.score - a.score || new Date(a.row.start || 0) - new Date(b.row.start || 0))
        .map((hit) => hit.row)
    : [];
  const rankedEvents = matching.length ? matching : upcoming;
  const selected = body.eventId
    ? upcoming.find((row) => row.id === String(body.eventId)) || rankedEvents[0] || null
    : rankedEvents[0] || null;
  const fixtureRows = rankedEvents.slice(0, 12).map((row) => ({
    match: row.name,
    sport: LEAGUES[row.league]?.sport || 'unknown',
    league: row.leagueLabel,
    kickoff: row.start,
    source: row.source,
    prices: row.market
      ? {
          home: row.market.best.home?.price ?? null,
          draw: row.market.best.draw?.price ?? null,
          away: row.market.best.away?.price ?? null,
          fair: Object.fromEntries(
            Object.entries(row.market.consensus).map(([key, value]) => [
              key,
              Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : null,
            ]),
          ),
        }
      : null,
  }));
  const cornersQuestion = /\b(corner|corners)\b/i.test(question);
  const contextEvents = cornersQuestion
    ? rankedEvents.filter((row) => LEAGUES[row.league]?.sport === 'soccer').slice(0, 3)
    : selected && LEAGUES[selected.league]?.sport === 'soccer' && body.eventId
      ? [selected]
      : [];
  const contexts = await mapLimit(contextEvents, 3, async (row) => ({
    eventId: row.id,
    context: await fetchMatchContext(row).catch(() => null),
  }));
  const selectedContext = selected ? contexts.find((row) => row.eventId === selected.id)?.context || null : null;
  let availableMarkets = [];
  if (selected && selected.source === 'sportybet' && /^sporty:sr:match:\d+$/.test(selected.id)) {
    try {
      const tree = await sportyEventTree(selected.id.slice('sporty:'.length));
      availableMarkets = tree.slice(0, 40).map((market) => ({
        id: market.id,
        name: market.desc,
        specifier: market.specifier,
        outcomes: market.outcomes.map((outcome) => ({ name: outcome.desc, price: outcome.odds })),
      }));
    } catch (error) {
      logError('Ask market lookup failed:', error);
    }
  }

  const fixture = selected ? { id: selected.id, name: selected.name, start: selected.start } : null;
  if (!aiConfigured(env)) {
    // Nothing to narrate this with, but a target in the message is a build
    // request: answer it from bookmaker prices instead of an AI error.
    const fallbackTarget = askOddsTarget(question);
    if (fallbackTarget >= 1.2) {
      const result = await askBuildShortlist(request, env, {
        target: fallbackTarget,
        profile: 'accuracy',
        sport: buildSport,
        leagues: parseAskBuildLeagues(question).length ? parseAskBuildLeagues(question) : undefined,
        ...askBuildDateRange(question),
        day: String(body.day || '').slice(0, 10),
      });
      return json(result.payload, result.status);
    }
    return json({ answer: null, aiError: AI_OFF, event: fixture });
  }

  try {
    const history = Array.isArray(body.history)
      ? body.history
          .filter((row) => row && ['user', 'assistant'].includes(row.role) && typeof row.content === 'string')
          .slice(-8)
          .map((row) => ({ role: row.role, content: row.content.slice(0, 800) }))
      : [];
    const data = {
      selectedSport: sport,
      feedSports: [...new Set(leagueKeys.map((key) => LEAGUES[key].sport))],
      lastSlip: askLastSlip(body.lastBuild),
      currentFixtures: fixtureRows,
      selectedFixture: selected ? askContext(selected, selectedContext, availableMarkets) : null,
      coverageNote:
        'Fixtures and prices depend on the configured feeds. Current detailed native markets are supplied only for SportyBet football events; historical corner context is supplied only when fetched successfully.',
    };
    // Answers are capped at 180 words. A small completion budget keeps prompt +
    // completion inside the free tier's 8000 tokens per minute.
    const answer = await aiConversationCall(
      env,
      [
        { role: 'system', content: ASK_SYSTEM },
        ...history,
        { role: 'user', content: `QUESTION: ${question}\n\nDATA:\n${JSON.stringify(data, null, 2)}` },
      ],
      { maxTokens: 2000 },
    );
    return json({ answer: answer.slice(0, 1800), aiError: null, event: fixture });
  } catch (error) {
    logError('AI answer request failed:', error);
    return json(
      { answer: null, aiError: 'The analyst is unavailable right now. Market data is unchanged.', event: fixture },
      502,
    );
  }
}

/* ------------------------------------------------------- posts and codes */

const CODE_SHAPE = /^[A-Za-z0-9-]{4,24}$/;
// SportyBet shares carry more than 20 legs: a 39-leg share code resolved, a
// 30-selection share was minted, and a 50-selection share POST returned one
// booked code (P9HCQ0, 50 outcomes). A 50-game slip therefore fits one code.
const MAX_SHARE_SELECTIONS = 50;

function extractBookingCode(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    // A link can arrive in capitals, name and all.
    const shared = [...url.searchParams].find(([name]) => /^shareCode$/i.test(name))?.[1];
    const pathCode = url.pathname.match(/\/orders\/share\/([A-Za-z0-9-]+)/i)?.[1];
    const redirectCode = url.pathname.match(/\/go\/sportybet\/([A-Za-z0-9-]+)/i)?.[1];
    if (shared || pathCode || redirectCode) return String(shared || pathCode || redirectCode).toUpperCase();
  } catch {
    // Continue with direct code and pasted-label parsing.
  }
  const direct = raw.match(/^[A-Za-z0-9-]{4,24}$/);
  if (direct) return direct[0].toUpperCase();
  const labelled = raw.match(/\b(?:code\s*[:#]?\s*)?([A-Za-z0-9-]{4,24})\b/i);
  return labelled ? labelled[1].toUpperCase() : '';
}

const CODE_SYSTEM = `You are Sport Analyst reading a resolved betting slip for a Nigerian punter.

DATA holds every leg exactly as the bookmaker returned it, each with its price, the implied probability of that price, whether any feed research backs the fixture, and the mechanic of the market it sits in. DATA.structure says what the slip is made of: the markets used, their leg counts, any pick repeated across fixtures, and the implied chance of the whole slip.
Rules:
- Account for every leg. Some slips are one market repeated, so lead with DATA.structure and say how many legs share each market before going leg by leg.
- Describe each market from its attached guide. A draw-no-bet refunds on a draw; a whole-line handicap can push and void; double chance covers two 1X2 outcomes; both-teams-to-score is not over 1.5; a streak market is not a goals market. Never re-label a market as another one.
- Respect the bookmaker's exact settlement guide. “OR” means either condition can win; “&” means both conditions must win. Early-goals specials and half-based markets need timing/period data and must not be assigned ordinary full-time goal probabilities.
- Many legs have research "price only". For those, say plainly that only the book price is known, then state what the leg needs and what the price implies. Do not infer form, head-to-head, team news, a referee or corners that DATA does not contain.
- Name the structural risk when data supports it: a repeated pick is many chances for the same thing to go wrong, and impliedWinChance is the slip's chance at the book's own prices.
- Quote only numbers in DATA. A bookmaker price is not a prediction. Never call a leg safe, a banker, a guarantee, a sure thing or value you have not measured.
- Give one safer option only from legs DATA actually researched. If none are researched, say that no leg has research cover instead of inventing one.
Reply with ONE JSON object and nothing else:
{"summary":"max 70 words","marketReads":[{"market":"...","what it needs":"one line","legs":0,"research":"researched|price only","verdict":"sound|caution|avoid"}],"legs":[{"event":"...","selection":"...","verdict":"aligned|caution|avoid|unbacked","reason":"max 12 words"}],"avoid":["event names to drop"],"bestOption":{"event":"...","pick":"...","why":"one line"}}

Markets you cover:
${MARKET_GLOSSARY}`;

function readAiJson(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI did not return JSON');
  return JSON.parse(raw.slice(start, end + 1));
}

/** Settles a SportyBet share payload leg by leg from the book's own result
 * fields: a market with status 3 is settled, isWinning says which way, and a
 * refundFactor of 1 is a void. Anything not yet settled stays pending. */
function settledResult(market, outcome) {
  const marketStatus = Number(market?.status);
  const refund = Number(outcome?.refundFactor) || 0;
  if (marketStatus === 4) return 'void';
  if (marketStatus !== 3 || !outcome || outcome.isWinning === undefined) return 'pending';
  if (refund >= 1) return 'void';
  if (refund > 0) return 'partial';
  return Number(outcome.isWinning) === 1 ? 'won' : 'lost';
}

export function settleShareEvents(events, selections = []) {
  const legs = (events || []).filter(Boolean).map((event) => {
    const selection = selections.find((row) => row?.eventId === event.eventId) || null;
    const markets = event.markets || [];
    const market =
      (selection &&
        markets.find(
          (row) =>
            String(row.id) === String(selection.marketId) &&
            (selection.specifier == null || String(row.specifier ?? '') === String(selection.specifier ?? '')),
        )) ||
      markets[0] ||
      null;
    const outcomes = market?.outcomes || [];
    const outcome =
      (selection && outcomes.find((row) => String(row.id) === String(selection.outcomeId))) || outcomes[0] || null;
    const result = settledResult(market, outcome);
    return {
      eventId: event.eventId ? String(event.eventId) : null,
      event: `${event.homeTeamName || 'Home'} vs ${event.awayTeamName || 'Away'}`,
      kickoff: Number(event.estimateStartTime) ? new Date(Number(event.estimateStartTime)).toISOString() : null,
      marketId: market?.id ? String(market.id) : null,
      specifier: market?.specifier || null,
      market: market?.desc || null,
      selection: outcome?.desc || null,
      odds: outcome?.odds ? Number(outcome.odds) : null,
      score: event.setScore || null,
      matchStatus: event.matchStatus || null,
      result,
    };
  });
  const count = (result) => legs.filter((leg) => leg.result === result).length;
  const status = count('lost')
    ? 'lost'
    : !legs.length || count('pending')
      ? 'open'
      : count('partial')
        ? 'manual'
        : count('void') === legs.length
          ? 'push'
          : 'won';
  // A void leg pays at 1.00, so a "won" slip with voids returns less than the
  // odds it was logged at.
  const settledOdds =
    status === 'won'
      ? Number(legs.reduce((total, leg) => total * (leg.result === 'won' && leg.odds ? leg.odds : 1), 1).toFixed(2))
      : null;
  return { status, settledOdds, legs, pending: count('pending'), voids: count('void') };
}

/* -------------------------------------------------------------- tipsters */

async function fetchSportyShare(code) {
  const res = await fetchWithTimeout(`https://www.sportybet.com/api/ng/orders/share/${encodeURIComponent(code)}`, {
    headers: SPORTYBET_HEADERS,
  });
  const payload = await res.json().catch(() => null);
  return payload?.data || null;
}

function tipsterService(env) {
  const store = storeFromEnv(env);
  if (!store) return null;
  return createTipsterService({
    store,
    settle: settleShareEvents,
    fetchShare: fetchSportyShare,
    fetchText: async (target) => {
      const res = await fetchWithTimeout(target, { headers: { accept: 'text/html' } });
      if (!res.ok) throw new Error(`${new URL(target).hostname} returned ${res.status}`);
      return res.text();
    },
    fetchJson: async (target) => {
      const res = await fetchWithTimeout(target, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(res.status === 404 ? 'X did not return that post.' : `X returned ${res.status}`);
      return res.json();
    },
  });
}

function tipsterAnswer(record, question) {
  const monthly = /\b(this|the) month\b|monthly/i.test(question);
  const stats = monthly ? record.thisMonth : record.allTime;
  const period = monthly ? 'This month' : 'Since we started tracking';
  const where = record.source === 'telegram' ? 'Telegram' : record.source === 'x' ? 'X' : 'posted here';
  if (!stats.settled) {
    return `${record.name} (${where}): ${period.toLowerCase()} there are no settled picks yet. ${stats.open} open, ${stats.late} posted after kickoff and not counted.`;
  }
  const roi = stats.roi === null ? 'n/a' : `${stats.roi > 0 ? '+' : ''}${stats.roi}%`;
  return `${record.name} (${where}). ${period}: ${stats.settled} settled slip(s), ${stats.won} won (${stats.winRate}%), ${stats.profitUnits > 0 ? '+' : ''}${stats.profitUnits} units at one unit a slip, ROI ${roi}${stats.roiSlips < stats.settled - (stats.settled - stats.won - stats.lost) ? ` (from ${stats.roiSlips} slips priced before kickoff)` : ''}${stats.averageOdds ? `, average odds ${stats.averageOdds}` : ''}. ${stats.open} still open.${stats.late ? ` ${stats.late} posted after kickoff and not counted.` : ''} Only codes posted before their first kickoff count, settled from SportyBet's results.`;
}

const NO_TIPSTER_STORE =
  'Tipster records need a database. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (the same Upstash database the Vercel rate limits use).';

async function handleTipsters(request, env, pathname) {
  const service = tipsterService(env);
  if (!service) return json({ error: NO_TIPSTER_STORE }, 503);
  const rest = pathname.slice('/api/tipsters'.length).replace(/^\//, '');

  if (request.method === 'GET' && rest === 'refresh') {
    // Scheduled sweep (Vercel cron sends the CRON_SECRET as a bearer token).
    if (!env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
      return json({ error: 'Not allowed' }, 401);
    }
    // The same daily cron settles the prediction ledger.
    const ledger = ledgerService(env);
    const ledgerSettled = ledger
      ? await ledger.settle({ days: 10, forms: 40, cards: 60, goals: 60, closing: 20 }).catch((error) => {
          logError('Ledger settle failed:', error);
          return null;
        })
      : null;
    const scorecard = editScorecard(env);
    const editsSettled = scorecard
      ? await scorecard.settle({ limit: 40 }).catch((error) => {
          logError('Edit scorecard settle failed:', error);
          return null;
        })
      : null;
    const drawsLogged = ledger
      ? await logDailyDraws(env).catch((error) => {
          logError('Daily draws failed:', error);
          return null;
        })
      : null;
    const refreshed = await service.refreshAll();
    return json({
      ...refreshed,
      ledger: ledgerSettled,
      edits: editsSettled,
      draws: drawsLogged,
      resultDays: await collectMissingResults(env),
    });
  }
  if (request.method === 'GET' && !rest) return json({ ...(await service.overview()), monthStart: monthStart() });
  if (request.method === 'GET') {
    let handle;
    try {
      handle = decodeURIComponent(rest);
    } catch {
      return json({ error: 'No tipster with that handle.' }, 404);
    }
    const record = await service.get(handle, { refresh: true });
    return record ? json(record) : json({ error: 'No tipster with that handle.' }, 404);
  }
  if (request.method !== 'POST') return json({ error: 'Not found' }, 404);
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  try {
    if (rest === 'follow') return json(await service.followTelegram(body.channel));
    if (rest === 'x') return json(await service.addXPost(body.url));
    if (rest === 'post') {
      const code = extractBookingCode(body.code).toUpperCase();
      if (!code || !CODE_SHAPE.test(code)) return json({ error: 'Paste a SportyBet code or link.' }, 400);
      return json(
        await service.postOwn({ handle: String(body.handle || ''), code, key: body.key ? String(body.key) : null }),
      );
    }
  } catch (error) {
    return json({ error: String(error?.message || 'That did not work.') }, 400);
  }
  return json({ error: 'Not found' }, 404);
}

/* --------------------------------------------------------- tipster feed */

const VISION_MODEL = 'qwen/qwen3.8-27b';
const PICTURE_LIMIT = 4_000_000;
const PICTURE_PROMPT = `This may be a screenshot of a SportyBet betting slip. Copy what is printed on it. Reply with JSON only:
{"code": "the Booking Code, or null", "odds": the Total Odds as a number or null, "teams": ["up to 6 team names you can read"]}
If there is no booking code in the picture, reply {"code": null}.`;

/** Models that can read a picture. Groq's free one takes about 100 a day, so
 * the others carry on when it is used up, each only when it has a key. */
function visionProviders(env) {
  const providers = aiProviders(env);
  const groq = providers.find((provider) => provider.id === 'groq');
  const others = ['gemini', 'openrouter'].map((id) => providers.find((provider) => provider.id === id));
  return [groq && { ...groq, model: env.GROQ_VISION_MODEL || VISION_MODEL }, ...others].filter(Boolean);
}

/** The slip in the model's reply. Only a code-shaped code and plain numbers and
 * names get through, whatever else the picture or the model says. */
export function readSlipReply(reply) {
  const text = String(reply || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const block = text.match(/\{[\s\S]*\}/)?.[0];
  if (!block) throw new Error('The picture reader sent no answer');
  const data = JSON.parse(block);
  const code = String(data.code || '')
    .toUpperCase()
    .replace(/\s+/g, '');
  if (!/^[A-Z0-9]{5,8}$/.test(code)) return null;
  const odds = Number(String(data.odds ?? '').replace(/,/g, ''));
  return {
    code,
    odds: odds > 1 ? odds : null,
    teams: (Array.isArray(data.teams) ? data.teams : []).slice(0, 40).map((name) => String(name).slice(0, 60)),
  };
}

/** Asks the image model about one picture. Groq's free plan allows 1,000 tokens
 * of answer a minute and counts the most an answer may use, so maxTokens stays
 * small enough for two pictures. Copying text needs no thinking either. */
async function askPicture(env, { type, data, prompt, maxTokens }) {
  const budget = await aiBudget(env);
  if (!budget.allowed) throw new Error('The daily AI budget is used up');
  const content = [
    { type: 'text', text: prompt },
    { type: 'image_url', image_url: { url: `data:${type};base64,${data}` } },
  ];
  let failure;
  for (const provider of visionProviders(env)) {
    // The others think before they answer, and that counts as answer too.
    const settings =
      provider.id === 'groq' ? { maxTokens, effort: 'none' } : { maxTokens: maxTokens + 2500, effort: 'low' };
    try {
      return await chatCompletion(provider, { messages: [{ role: 'user', content }], ...settings });
    } catch (error) {
      // "Busy, try again in a minute" is the more useful thing to pass on.
      if (failure?.status !== 429) failure = error;
    }
  }
  throw failure;
}

/** POST { image: data URL }: the picks on one piece of a slip screenshot. The
 * picture is read and dropped; only the picks read from it are kept, for two days. */
async function handleSlipPicture(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  if (!visionProviders(env).length)
    return json({ error: 'Reading pictures needs an AI key, which this copy of the site does not have.' }, 503);
  let body;
  try {
    body = await readBody(request, PICTURE_LIMIT);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const [, type, data] =
    String(body.image || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/) || [];
  if (!data) return json({ error: 'Send a JPEG, PNG or WebP picture.' }, 400);
  try {
    // The same screenshot again costs none of the day's readings. Only the picks
    // are kept, under a mark of the picture.
    const store = storeFromEnv(env);
    const key = `sport-analyst:picture:${Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(data))).toString('hex')}`;
    const known = await store?.getJson(key).catch(() => null);
    if (known) return json(known);
    const reply = await askPicture(env, { type, data, prompt: PICKS_PROMPT, maxTokens: 480 });
    const picks = readPicksReply(reply);
    if (picks.legs?.length) await store?.setJsonEx(key, picks, 2 * 86_400).catch(() => null);
    return json(picks);
  } catch (error) {
    logError('Slip picture failed:', error);
    if (error?.status === 429) {
      const wait = Math.ceil(error.waitSeconds || 30);
      const long = wait > 150;
      return json(
        {
          error: long
            ? `The free picture reader has used up its allowance for now. Try again in about ${wait > 5400 ? `${Math.round(wait / 3600)} hours` : `${Math.round(wait / 60)} minutes`}.`
            : 'The picture reader is busy. Try again in a minute.',
          busy: !long,
          wait,
          limit: error.limit || null,
        },
        429,
      );
    }
    return json({ error: 'That picture could not be read. Try a sharper screenshot.' }, 502);
  }
}

async function readSlipPicture(env, url) {
  const res = await fetchWithTimeout(url, { headers: { accept: 'image/*' } });
  const type = String(res.headers.get('content-type') || '').split(';')[0];
  if (!res.ok || !/^image\/(jpeg|png|webp)$/.test(type)) throw new Error(`Picture returned ${res.status} ${type}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > PICTURE_LIMIT) return null;
  const data = bytes.toString('base64');
  const reply = await askPicture(env, { type, data, prompt: PICTURE_PROMPT, maxTokens: 240 });
  return readSlipReply(reply);
}

/** Runs one of this site's own handlers, as the pages do. */
async function ownCall(handler, env, body) {
  const response = await handler(
    new Request('https://internal/feed', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
  );
  return { status: response.status, data: await response.json() };
}

const BUSY_TEXT =
  /rate limit|limiting requests|could not be reached|try again|unavailable right now|unreachable|returned 5/i;

const slipPick = (leg) => ({
  id: leg.eventId,
  event: leg.event || 'Match',
  league: [leg.country, leg.league].filter(Boolean).join(' · ') || null,
  kickoff: leg.kickoff,
  market: leg.market || '',
  pick: leg.selection || '',
  odds: leg.odds,
  result: leg.result === 'pending' ? null : leg.result || null,
  score: leg.score || null,
});

const firstStart = (legs) =>
  legs
    .map((leg) => leg.kickoff)
    .filter(Boolean)
    .sort()[0] || null;

/** How likely a whole slip is to win, in percent, from SportyBet's own chances. */
const slipChance = (legs) =>
  Number((legs.reduce((total, leg) => total * legWorth(leg).chance, 100) || 0).toPrecision(3)) || null;

/** What ₦100 on a slip gives back on average, with SportyBet's bonus counted. */
const per100 = async (legs) => worthNumbers(slipWorth(legs.map(legWorth), await sportyBonusPlan()), 100).worth;

async function readFeedSlip(code) {
  const slip = await resolveSportyCode(code);
  if (!slip.ok) {
    return { ok: false, retry: BUSY_TEXT.test(slip.message || ''), error: `SportyBet does not open ${code}.` };
  }
  // Prices settle once a match starts, so the odds count only what is still on.
  const left = slip.legs.filter((leg) => leg.open && Date.parse(leg.kickoff) > Date.now());
  const whole = left.length === slip.legs.length;
  return {
    ok: true,
    odds: Number(left.reduce((total, leg) => total * leg.odds, 1).toFixed(2)),
    legs: slip.legs.length,
    left: left.length,
    starts: firstStart(slip.legs),
    chance: whole ? slipChance(left) : null,
    worth: whole ? await per100(left) : null,
    events: slip.legs.map((leg) => leg.event || ''),
    picks: slip.legs.map(slipPick),
  };
}

async function convertFeedCode(env, code) {
  const { data } = await ownCall(handleCodeConvert, env, { code, from: 'bet9ja', target: 'sportybet' });
  if (!data.bookingCode?.code) {
    const started = data.perLeg?.length && data.perLeg.every((leg) => /already kicked off/.test(leg.reason));
    if (started) return { ok: false, retry: false, error: 'Its games have started.' };
    if (String(data.error).includes(BET9JA_BLOCKED)) {
      const error = `${BET9JA_BLOCKED}, so it cannot be copied automatically. Load the code on Bet9ja and take a screenshot of the slip.`;
      return { ok: false, retry: false, error };
    }
    return { ok: false, retry: BUSY_TEXT.test(data.error || ''), error: data.error || 'It could not be converted.' };
  }
  const carried = data.perLeg.filter((leg) => leg.status === 'carried');
  const total = (rows, price) => Number(rows.reduce((sum, row) => sum * (price(row) || 1), 1).toFixed(2));
  const copy = await readFeedSlip(data.bookingCode.code).catch(() => null);
  return {
    ok: true,
    starts: copy?.starts || null,
    chance: copy?.chance || null,
    worth: copy?.worth || null,
    picks: copy?.picks || [],
    code: data.bookingCode.code,
    url: data.bookingCode.url,
    legs: data.legs,
    total: data.perLeg.length,
    odds: total(carried, (leg) => leg.carriedAs?.odds),
    sourceOdds: total(data.perLeg, (leg) => leg.odds),
    missing: data.perLeg
      .filter((leg) => leg.status !== 'carried')
      .map((leg) => ({ event: leg.event, pick: `${leg.market}: ${leg.selection}`, reason: leg.reason })),
  };
}

/** One slip from several codes: one pick a match, only matches still to start. */
/** Books what SportyBet still sells. One refused pick would otherwise cost the
 * whole slip, so refused picks are left out and handed back. */
async function bookWhatIsSold(rows, selectionOf) {
  try {
    return { bookingCode: await createSportyBetBookingCode(rows.map(selectionOf)), kept: rows, refused: [] };
  } catch (error) {
    const rejected = new Set(error?.rejectedIndexes || []);
    const kept = rows.filter((_, index) => !rejected.has(index));
    if (!rejected.size || !kept.length) throw error;
    return {
      bookingCode: await createSportyBetBookingCode(kept.map(selectionOf)),
      kept,
      refused: rows.filter((_, index) => rejected.has(index)),
    };
  }
}

async function mergeFeedCodes(codes) {
  const slips = await mapLimit(codes, 3, (code) => resolveSportyCode(code));
  if (slips.some((slip) => !slip.ok)) {
    return { ok: false, retry: true, error: 'Not every code could be opened.' };
  }
  const picks = new Map();
  for (const leg of slips.flatMap((slip) => slip.legs)) {
    if (!leg.open || !(Date.parse(leg.kickoff) > Date.now() + EDIT_LIMITS.startBufferMs)) continue;
    if (!picks.has(leg.eventId)) picks.set(leg.eventId, leg);
  }
  const wanted = [...picks.values()].sort((a, b) => a.odds - b.odds).slice(0, MAX_SHARE_SELECTIONS);
  if (wanted.length < 2) return { ok: false, error: 'Its games have started.' };
  const { bookingCode: booked, kept: legs, refused } = await bookWhatIsSold(wanted, (leg) => leg.sourceSelection);
  const odds = Number(legs.reduce((total, leg) => total * leg.odds, 1).toFixed(2));
  return {
    ok: true,
    code: booked.code,
    url: booked.url,
    legs: legs.length,
    odds,
    starts: firstStart(legs),
    chance: slipChance(legs),
    worth: await per100(legs),
    picks: legs.map(slipPick),
    missing: refused.map((leg) => ({
      event: leg.event,
      pick: `${leg.market}: ${leg.selection}`,
      reason: 'SportyBet would not accept this pick.',
    })),
  };
}

async function editFeedCode(env, code, target, skip = []) {
  const { status, data } = await ownCall(handleEdit, env, { code, target, skip });
  if (!data.bookingCode?.code) {
    const busy = Number.isFinite(data.read);
    return { ok: false, busy, retry: status >= 500 || BUSY_TEXT.test(data.error || ''), error: data.error };
  }
  // Team news is always read before a slip is offered.
  const check = await ownCall(handleSlipsCheck, env, { codes: [data.bookingCode.code] }).catch(() => null);
  const { legs = [], worth } = check?.data?.slips?.[0] || {};
  return {
    ok: true,
    code: data.bookingCode.code,
    url: data.bookingCode.url,
    odds: data.combined,
    legs: data.legs.length,
    starts: firstStart(data.legs),
    // Counted as it is for the punter's own slip, so the two can be compared.
    chance: worth?.chance ? Number((worth.chance * 100).toPrecision(3)) : data.chance,
    worth: worth?.worth || null,
    swaps: data.swaps,
    reached: data.reached,
    picks: data.legs.map((leg) => ({
      id: leg.eventId,
      event: leg.event,
      kickoff: leg.kickoff,
      market: leg.market,
      pick: leg.pick,
      odds: leg.price,
      from: leg.from && { market: leg.from.market, pick: leg.from.pick, odds: leg.from.price },
      why: leg.why,
    })),
    out: data.left.map((row) => ({ id: row.eventId, reason: row.reason })),
    newsChecked: legs.filter((leg) => leg.news?.checked).length,
    warnings: legs
      .filter((leg) => leg.news?.against)
      .slice(0, 6)
      .map((leg) => `${leg.event}: several regular players are out for the side this pick needs (${leg.label}).`),
  };
}

/** The last look at a slip before its first game, and a new code when it needs
 * one: to the same odds from the slip it was cut from, or else the same slip
 * without the bad picks. */
function kickoffCheck(env, code, { from = null, target = null, firstTry = false, was = null } = {}) {
  return checkSlip({
    code,
    was,
    firstTry,
    read: async () => {
      const { status, data } = await ownCall(handleSlipsCheck, env, { codes: [code] });
      const slip = data.slips?.[0];
      if (!slip || slip.error) {
        const error = slip?.error || data.error;
        return { ok: false, retry: status >= 500 || Boolean(slip?.retry) || BUSY_TEXT.test(error || ''), error };
      }
      return { ok: true, legs: slip.legs };
    },
    replace:
      from && target
        ? async (problems) => {
            const made = await editFeedCode(
              env,
              from,
              target,
              problems.map((row) => row.id),
            );
            return made.ok && made.reached && !made.warnings.length ? repairedSlip(made) : null;
          }
        : null,
    without: async (legs) => {
      const { data } = await ownCall(handleRebuild, env, { selections: legs.map((leg) => leg.selection) });
      const made = data.bookingCode?.code && (await readFeedSlip(data.bookingCode.code));
      return made?.ok ? repairedSlip({ ...made, code: data.bookingCode.code, url: data.bookingCode.url }) : null;
    },
  });
}

const repairedSlip = ({ code, url, odds, legs, chance }) => ({ code, url, odds, legs, chance });

function kickoffWatch(env) {
  const store = storeFromEnv(env);
  if (!store?.incr) return null;
  return createKickoffWatch({
    store,
    check: (code, firstTry, was) => kickoffCheck(env, code, { firstTry, was }),
    tell: pushConfigured(env) ? (ids, alert) => tipsterFeed(env).tell(ids, alert) : null,
    notify: env.TELEGRAM_BOT_TOKEN ? (alert) => telegramBot(env).announce(alert) : null,
    onError: logError,
  });
}

const siteSchedule = (env) => createSchedule({ store: storeFromEnv(env) });

// How often finished games are settled, so lost picks are read the same day.
const LEARN_EVERY_MS = 3 * 60 * 60_000;

/** Reads prices again just before kickoff, and settles finished games every few
 * hours. Both feed what the software learns from its lost picks. */
async function learnRound(env) {
  const ledger = ledgerService(env);
  if (!ledger) return;
  await ledger.closings();
  const turn = Math.floor(Date.now() / LEARN_EVERY_MS);
  const store = storeFromEnv(env);
  if ((await store.incr(`sport-analyst:ledger:turn:${turn}`, (2 * LEARN_EVERY_MS) / 1000)) !== 1) return;
  await ledger.settle({ days: 4, cards: 8, goals: 10 });
}

/** One round of everything that has to happen while nobody is on the site. */
async function feedRound(env, feed, scheduled) {
  const schedule = siteSchedule(env);
  if (scheduled) await schedule.ran();
  const found = await feed.tick();
  await kickoffWatch(env)
    .tick()
    .catch((error) => logError('Kickoff checks failed:', error));
  // Two edits a round keeps the score of our edits current without a rush.
  if (scheduled) {
    await editScorecard(env)
      ?.settle({ limit: 2 })
      .catch((error) => logError('Edit scorecard settle failed:', error));
    await learnRound(env).catch((error) => logError('Learning round failed:', error));
  }
  return { ...found, auto: await schedule.status() };
}

function tipsterFeed(env) {
  const store = storeFromEnv(env);
  if (!store?.incr) return null;
  return createTipsterFeed({
    store,
    fetchText: async (target) => {
      const res = await fetchWithTimeout(target, { headers: { accept: 'text/html' } });
      if (!res.ok) throw new Error(`Telegram returned ${res.status}`);
      return res.text();
    },
    readPicture: visionProviders(env).length ? (url) => readSlipPicture(env, url) : null,
    readSlip: readFeedSlip,
    convert: (code) => convertFeedCode(env, code),
    merge: mergeFeedCodes,
    edit: (code, target) => editFeedCode(env, code, target),
    recheck: (code, options) => kickoffCheck(env, code, options),
    // His games start within hours, so an alert is still useful for a while.
    send: pushConfigured(env) ? pushSender(env, 2 * 3600) : null,
    announce: env.TELEGRAM_BOT_TOKEN ? (alert) => telegramBot(env).announce(alert) : null,
    record: (punter) => tipsterService(env).track(punter),
    results: async (code) => {
      const data = await fetchSportyShare(code);
      const events = (Array.isArray(data?.outcomes) ? data.outcomes : []).filter(Boolean);
      return events.length
        ? slipScore(settleShareEvents(events, data.ticket?.selections || data.ticket?.bets || []))
        : null;
    },
    onError: logError,
  });
}

/** GET /api/feed reads what is saved. GET /api/feed/refresh also looks for new
 * posts; it is open to anyone because the feed itself decides when to look.
 * GET /api/feed/scheduled is the same, called by the timer. */
async function handleFeed(request, env, pathname) {
  const feed = tipsterFeed(env);
  if (!feed) return json({ error: 'The tipster feed needs the Upstash database.' }, 503);
  const rest = pathname.slice('/api/feed'.length).replace(/^\//, '');
  if (request.method === 'GET' && !rest) {
    return json({ ...(await feed.list()), auto: await siteSchedule(env).status() });
  }
  if (request.method === 'GET' && ['refresh', 'scheduled'].includes(rest)) {
    return json(await feedRound(env, feed, rest === 'scheduled'));
  }
  if (request.method === 'GET' && rest === 'slip') {
    const { searchParams } = new URL(request.url);
    const slip = await feed.slip(searchParams.get('post'), searchParams.get('code'));
    return slip ? json(slip) : json({ error: 'That slip is no longer in the feed.' }, 404);
  }
  if (request.method !== 'POST' || !['subscribe', 'unsubscribe', 'subscribed'].includes(rest)) {
    return json({ error: 'Not found' }, 404);
  }
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  if (!pushConfigured(env)) return json({ error: NO_PUSH }, 503);
  let subscription;
  let chosen;
  try {
    const body = await readBody(request);
    subscription = cleanSubscription(body.subscription);
    chosen = body.sources;
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  if (!subscription) return json({ error: 'That push subscription is not valid.' }, 400);
  const id = await subscriptionId(subscription);
  if (rest === 'subscribe') await feed.subscribe(id, subscription, chosen);
  if (rest === 'unsubscribe') await feed.unsubscribe(id);
  return json({ subscribed: await feed.subscribed(id) });
}

/* ------------------------------------------------------------ telegram bot */

const SITE_URL = 'https://sport-analyst-betting-research-web.vercel.app';
const TELEGRAM_FILE_LIMIT = 4_000_000;

async function telegramApi(env, method, body = {}) {
  const res = await fetchWithTimeout(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    15_000,
  );
  const payload = await res.json().catch(() => null);
  if (!payload?.ok) {
    const error = new Error(`Telegram ${method}: ${payload?.description || res.status}`);
    error.status = payload?.error_code || res.status;
    throw error;
  }
  return payload.result;
}

/** What Telegram sends with each update, so nobody else can post here. Made
 * from the bot's own key, so there is no second secret to set up. */
async function telegramSecret(env) {
  const bytes = new TextEncoder().encode(`sport-analyst-webhook:${env.TELEGRAM_BOT_TOKEN}`);
  return Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
}

async function telegramFile(env, fileId) {
  const found = await telegramApi(env, 'getFile', { file_id: fileId });
  if (!found.file_path || found.file_size > TELEGRAM_FILE_LIMIT) return null;
  const type = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[
    found.file_path.split('.').pop().toLowerCase()
  ];
  if (!type) return null;
  const res = await fetchWithTimeout(
    `https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${found.file_path}`,
    {},
    20_000,
  );
  if (!res.ok) throw new Error(`Telegram file ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  return bytes.length > TELEGRAM_FILE_LIMIT ? null : { type, data: bytes.toString('base64') };
}

const convertedLegs = (perLeg) => ({
  legs: perLeg
    .filter((leg) => leg.status === 'carried')
    .map((leg) => ({
      event: leg.mappedEvent || leg.event,
      label: `${leg.carriedAs.market}: ${leg.carriedAs.selection}`,
      price: leg.carriedAs.odds,
    })),
  missing: perLeg
    .filter((leg) => leg.status !== 'carried')
    .map((leg) => ({ event: leg.event, pick: `${leg.market}: ${leg.selection}`, reason: leg.reason })),
});

/** The site's own actions, in the shape the bot words its replies from. */
function telegramActions(env) {
  const convert = async (body) => {
    const { data } = await ownCall(handleCodeConvert, env, { ...body, target: 'sportybet' });
    if (!data.bookingCode?.code) {
      if (data.perLeg?.length && data.perLeg.every((leg) => /already kicked off/.test(leg.reason))) {
        return { error: 'Its games have already started.' };
      }
      return {
        error: data.error || 'It could not be converted.',
        blocked: String(data.error).includes(BET9JA_BLOCKED),
      };
    }
    return { code: data.bookingCode.code, odds: data.combined, ...convertedLegs(data.perLeg) };
  };
  return {
    async check(code) {
      const { data } = await ownCall(handleSlipsCheck, env, { codes: [code] });
      const slip = data.slips?.[0];
      if (!slip || slip.error) return { error: slip?.error || data.error || 'SportyBet does not know it.' };
      const inOrder = [...slip.legs].sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));
      const legs = inOrder.map((leg) => ({
        event: leg.event,
        label: leg.label,
        price: leg.price,
        kickoff: leg.kickoff,
        started: leg.started,
        chance: leg.chance || (leg.price > 1 ? 1 / leg.price : null),
        against: Boolean(leg.news?.against),
      }));
      const open = legs.filter((leg) => !leg.started && leg.price > 1);
      return {
        status: slip.status,
        legs,
        odds: open.reduce((total, leg) => total * leg.price, 1),
        chance: slip.worth?.chance ?? open.reduce((total, leg) => total * leg.chance, 1),
      };
    },
    convert: (code) => convert({ code, from: 'bet9ja' }),
    convertPicks: (legs) => convert({ legs }),
    async edit(code, target) {
      const { status, data } = await ownCall(handleEdit, env, { code, target });
      if (!data.bookingCode?.code) return { error: data.error || 'That slip could not be cut.', retry: status >= 500 };
      const check = await ownCall(handleSlipsCheck, env, { codes: [data.bookingCode.code] }).catch(() => null);
      const news = check?.data?.slips?.[0]?.legs || [];
      const against = news.filter((leg) => leg.news?.against).map((leg) => leg.event);
      return {
        code: data.bookingCode.code,
        odds: data.combined,
        chance: data.chance / 100,
        swaps: data.swaps,
        reached: data.reached,
        legs: data.legs.map((leg) => ({
          event: leg.event,
          label: `${leg.market}: ${leg.pick}`,
          price: leg.price,
          kickoff: leg.kickoff,
        })),
        notes: [
          against.length
            ? `Team news goes against the pick in: ${against.slice(0, 4).join(', ')}.`
            : `Team news checked for ${news.filter((leg) => leg.news?.checked).length} of ${data.legs.length} games.`,
        ],
      };
    },
    async combine(codes) {
      const { data } = await ownCall(handleCombine, env, { codes });
      if (!data.bookingCode?.code) return { error: data.error || 'Those codes could not be combined.' };
      return {
        code: data.bookingCode.code,
        odds: data.combined,
        left: data.duplicates.length + data.started.length,
        legs: data.legs.map((leg) => ({
          event: leg.event,
          label: `${leg.market}: ${leg.selection}`,
          price: leg.odds,
        })),
      };
    },
    async read(image) {
      if (!visionProviders(env).length) return { error: 'Reading pictures needs an AI key on the site.' };
      try {
        return readPicksReply(await askPicture(env, { ...image, prompt: PICKS_PROMPT, maxTokens: 700 }));
      } catch (error) {
        logError('Telegram picture failed:', error);
        return {
          error:
            error?.status === 429
              ? 'I can only read a few pictures a minute, and that limit is reached. Send it again in a minute.'
              : 'I could not read that picture. Try a sharper screenshot.',
        };
      }
    },
    join(parts) {
      const slip = joinPieces(parts);
      return { legs: slip.legs, check: slip.legs.length ? readingCheck(slip).text : '' };
    },
    async ask(question, memory) {
      const { status, data } = await ownCall(handleAsk, env, {
        question,
        sport: 'all',
        lastCode: memory.code || '',
        lastBuild: memory.build || null,
      });
      if (status >= 400) return { error: data.error || 'I could not answer that.' };
      if (data.convert) return { answer: data.answer, open: data.convert.run ? data.convert.code : null };
      const { build, trim } = data;
      const answer = data.answer || data.aiError || 'I have no answer for that.';
      const code = build?.bookingCode?.code || trim?.bookingCode?.code;
      if (!code) return { answer };
      const rows = build ? build.picks : trim.kept;
      return {
        answer,
        code,
        odds: (build || trim).combined,
        chance: build?.winChance
          ? build.winChance / 100
          : rows.every((row) => row.fair > 0)
            ? rows.reduce((total, row) => total * (row.fair / 100), 1)
            : null,
        legs: rows
          .map((row) => ({
            event: row.event,
            label: `${row.market}: ${row.pick || row.selection}`,
            price: row.price ?? row.odds,
            kickoff: row.kickoff || null,
          }))
          .sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff))),
        // What a follow-up such as "safer picks" is measured against.
        memory: build && {
          target: build.target,
          startDay: build.startDay,
          endDay: build.endDay,
          sport: build.sport,
          profile: build.profile,
          leagues: (build.leagues || []).slice(0, 8),
          pickedEventIds: build.picks.map((pick) => pick.eventId).slice(0, 20),
          legCount: build.picks.length,
          combined: build.combined,
        },
      };
    },
    async tips() {
      const { posts, sources } = await tipsterFeed(env).list();
      return posts.map((post) => ({
        ...post,
        name: sources.find((row) => row.id === post.source)?.name || post.source,
      }));
    },
  };
}

function telegramBot(env) {
  return createTelegramBot({
    api: (method, body) => telegramApi(env, method, body),
    store: storeFromEnv(env),
    file: (fileId) => telegramFile(env, fileId),
    actions: telegramActions(env),
    onError: logError,
  });
}

/** POST /api/telegram is Telegram's own call for each message. GET
 * /api/telegram/setup points the bot at this site; it always sets the same
 * address, so it is safe for anyone to open. */
async function handleTelegram(request, env, pathname) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return json({ error: 'The Telegram bot needs TELEGRAM_BOT_TOKEN from @BotFather.' }, 503);
  }
  if (!storeFromEnv(env)?.incr) return json({ error: 'The Telegram bot needs the Upstash database.' }, 503);
  if (pathname === '/api/telegram/setup' && request.method === 'GET') {
    try {
      await telegramApi(env, 'setWebhook', {
        url: `${SITE_URL}/api/telegram`,
        secret_token: await telegramSecret(env),
        allowed_updates: ['message', 'callback_query'],
      });
      await telegramApi(env, 'setMyCommands', {
        commands: [
          { command: 'tips', description: 'Latest tipster codes' },
          { command: 'alerts', description: 'Turn tipster alerts on or off' },
          { command: 'help', description: 'What I can do' },
        ],
      });
      const { username } = await telegramApi(env, 'getMe');
      return json({ ok: true, bot: `@${username}`, open: `https://t.me/${username}` });
    } catch (error) {
      logError('Telegram setup failed:', error);
      return json({ error: 'Telegram did not accept the bot key. Check TELEGRAM_BOT_TOKEN.' }, 502);
    }
  }
  if (pathname !== '/api/telegram' || request.method !== 'POST') return json({ error: 'Not found' }, 404);
  if (request.headers.get('x-telegram-bot-api-secret-token') !== (await telegramSecret(env))) {
    return json({ error: 'Not allowed' }, 401);
  }
  let update;
  try {
    update = await readBody(request, 256 * 1024);
  } catch {
    return json({ ok: true });
  }
  await telegramBot(env).handle(update);
  return json({ ok: true });
}

/* -------------------------------------------------------------- share */

const SHARE_TTL_SECONDS = 30 * 86_400;
/** A request for "all games" can hold more picks than one booking code. */
const MAX_SHARED_PICKS = 200;
const SHARE_ID_SHAPE = /^[a-z0-9]{10}$/;

function shareStore(env) {
  const store = storeFromEnv(env);
  return store?.setJsonEx && store?.getJson ? store : null;
}

function shareId() {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => (byte % 36).toString(36)).join('');
}

/** A priced snapshot of a slip, so a shared link shows exactly what the app
 * quoted when the link was made instead of re-pricing it later. */
async function handleShare(request, env, pathname) {
  const store = shareStore(env);
  if (!store) return json({ error: 'Sharing needs the Upstash database (UPSTASH_REDIS_REST_URL and TOKEN).' }, 503);
  if (request.method === 'GET') {
    const id = String(new URL(request.url).searchParams.get('id') || pathname.slice('/api/share/'.length));
    if (!SHARE_ID_SHAPE.test(id)) return json({ error: 'That share link is not valid.' }, 400);
    let snapshot;
    try {
      snapshot = await store.getJson(`sport-analyst:share:${id}`);
    } catch (error) {
      logError('Share lookup failed:', error);
      return json({ error: 'The shared slip could not be read. Try again shortly.' }, 502);
    }
    return snapshot ? json(snapshot) : json({ error: 'That slip has expired or was never shared.' }, 404);
  }
  if (request.method !== 'POST') return json({ error: 'Not found' }, 404);
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request, MAX_SLIP_BODY);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const picks = (Array.isArray(body.picks) ? body.picks : [])
    .slice(0, MAX_SHARED_PICKS)
    .map((pick) => ({
      event: String(pick?.event || '').slice(0, 120),
      league: String(pick?.league || '').slice(0, 80),
      market: String(pick?.market || '').slice(0, 80),
      pick: String(pick?.pick || '').slice(0, 80),
      price: Number(pick?.price) || null,
      fair: Number.isFinite(Number(pick?.fair)) ? Number(pick.fair) : null,
      kickoff: pick?.kickoff ? String(pick.kickoff).slice(0, 40) : null,
    }))
    .filter((pick) => pick.event && pick.pick);
  if (!picks.length) return json({ error: 'Share a slip with at least one priced leg.' }, 400);
  const id = shareId();
  const snapshot = {
    id,
    createdAt: new Date().toISOString(),
    combined: Number(body.combined) || null,
    target: Number(body.target) || null,
    code: body.code ? String(body.code).toUpperCase().slice(0, 16) : null,
    picks,
  };
  try {
    await store.setJsonEx(`sport-analyst:share:${id}`, snapshot, SHARE_TTL_SECONDS);
  } catch (error) {
    logError('Share write failed:', error);
    return json({ error: 'The slip could not be saved for sharing. Try again shortly.' }, 502);
  }
  return json({ id, url: `/?slip=${id}`, expiresInDays: 30 });
}

/* ------------------------------------------------------------- canary */

/** Probes the three upstream shapes the app depends on and reports what
 * degraded. SportyBet's endpoints are undocumented, so a silent change (an
 * empty feed, a tree with no markets, a results list that stops paging) is the
 * failure mode that reaches users first. */
async function handleCanary(request, env) {
  if (!env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
    return json({ error: 'Not allowed' }, 401);
  }
  const checks = [];
  const probe = async (name, run) => {
    const started = Date.now();
    try {
      const detail = await run();
      checks.push({ name, ok: true, ms: Date.now() - started, detail });
    } catch (error) {
      checks.push({ name, ok: false, ms: Date.now() - started, error: String(error?.message || error) });
    }
  };
  let fixture = null;
  await probe('feed', async () => {
    const { events } = await loadEvents(env, 'epl');
    const listed = (events || []).filter((event) => !event.completed);
    const priced = listed.filter(isPricedEvent);
    if (listed.length < 3) throw new Error(`EPL feed returned ${listed.length} fixture(s)`);
    if (!priced.length) throw new Error('EPL feed has no priced fixture');
    fixture = priced[0];
    return `${listed.length} listed, ${priced.length} priced`;
  });
  await probe('tree', async () => {
    if (!fixture) throw new Error('No fixture from the feed to probe');
    const id = String(fixture.id || '').replace(/^sporty:/, '');
    if (!/^sr:match:\d{3,}$/.test(id)) throw new Error(`Unexpected fixture id ${fixture.id}`);
    const tree = await sportyEventTree(id);
    const markets = (tree || []).filter((market) => (market.outcomes || []).length);
    const outcomes = markets.reduce((total, market) => total + market.outcomes.length, 0);
    if (markets.length < 5) throw new Error(`Only ${markets.length} priced market(s) on ${fixture.name}`);
    return `${markets.length} markets, ${outcomes} outcomes on ${fixture.name}`;
  });
  await probe('results', async () => {
    const end = Date.now();
    const rows = await fetchSportyResults(end - 3 * 86_400_000, end);
    if (!Array.isArray(rows) || rows.length < 20) {
      throw new Error(`Results list returned ${Array.isArray(rows) ? rows.length : 0} row(s) in the last 3 days`);
    }
    return `${rows.length} result row(s) in the last 3 days`;
  });
  const failed = checks.filter((check) => !check.ok);
  const ok = failed.length === 0;
  let alerted = null;
  if (!ok && env.CANARY_WEBHOOK_URL) {
    try {
      const res = await fetchWithTimeout(env.CANARY_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: `Sport Analyst canary failed: ${failed.map((check) => `${check.name} (${check.error})`).join('; ')}`,
        }),
      });
      alerted = res.ok;
    } catch (error) {
      logError('Canary webhook failed:', error);
      alerted = false;
    }
  }
  return json({ ok, checks, alerted, checkedAt: new Date().toISOString() }, ok ? 200 : 503);
}

/* ------------------------------------------------------------ live games */

const API_FOOTBALL_BASE = 'https://v3.football.api-sports.io';
const LIVE_STATE_TTL_MS = 15_000;

/** SportyBet's per-match feed: live score, clock and live markets, or the
 * pre-match card before kickoff. Null when SportyBet no longer lists it. */
async function sportyMatch(eventId) {
  const key = `livematch:${eventId}`;
  const cached = memoGet(key);
  if (cached !== undefined && cached !== null) return cached;
  let found = null;
  for (const productId of ['1', '3']) {
    const res = await fetchWithTimeout(
      `${SPORTYBET_BASE}/event?eventId=${encodeURIComponent(eventId)}&productId=${productId}`,
      { headers: SPORTYBET_HEADERS },
    );
    if (!res.ok) continue;
    const data = (await res.json().catch(() => null))?.data;
    if (data?.eventId) {
      found = { raw: data, markets: normaliseSportyMarkets(data.markets), product: productId };
      if (found.markets.length || productId === '3') break;
    }
  }
  memoSet(key, found, LIVE_STATE_TTL_MS);
  return found;
}

/** A finished match from SportyBet's results list for its kickoff day. */
async function sportyFinished(eventId, kickoff) {
  const kickoffMs = Date.parse(kickoff);
  if (!Number.isFinite(kickoffMs) || kickoffMs > Date.now()) return null;
  const day = lagosDay(kickoffMs);
  const key = `liveresults:${day}`;
  let rows = memoGet(key);
  if (!rows) {
    const start = Date.parse(`${day}T00:00:00Z`) - LAGOS_OFFSET_MS;
    rows = await fetchSportyResults(start, start + 86_400_000, new Set([eventId])).catch(() => []);
    memoSet(key, rows, 60_000);
  }
  return rows.find((row) => String(row.eventId) === String(eventId)) || null;
}

/** Live state plus live markets for one match. */
async function liveMatch(eventId, kickoff = null) {
  const match = await sportyMatch(eventId).catch(() => null);
  let state = match ? liveStateFromSporty(match.raw) : null;
  const started = kickoff && Date.parse(kickoff) < Date.now();
  if (!state || (state.status === 'pre' && started)) {
    const finished = await sportyFinished(eventId, state?.kickoff || kickoff).catch(() => null);
    if (finished) state = liveStateFromSporty(finished);
  }
  return { state, markets: match?.markets || [] };
}

function apiFootballConfigured(env) {
  return Boolean(env?.API_FOOTBALL_KEY);
}

async function apiFootball(env, path, params, ttlMs) {
  const url = new URL(`${API_FOOTBALL_BASE}${path}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));
  const key = `apif:${url.pathname}?${url.searchParams}`;
  const cached = memoGet(key);
  if (cached) return cached;
  const res = await fetchWithTimeout(url.toString(), {
    headers: { 'x-apisports-key': env.API_FOOTBALL_KEY, accept: 'application/json' },
  });
  const payload = await res.json().catch(() => null);
  const errors = payload?.errors;
  const failed = Array.isArray(errors) ? errors.length : errors && Object.keys(errors).length;
  if (!res.ok || !payload || failed) {
    const message = errors && !Array.isArray(errors) ? Object.values(errors).join(' ') : `status ${res.status}`;
    throw new Error(`API-Football ${path}: ${message}`);
  }
  memoSet(key, payload.response || [], ttlMs);
  return payload.response || [];
}

const scoreTeamNames = (a, b) => teamMatchScore(teamTokens(a), teamTokens(b));

/** The API-Football fixture id for a SportyBet match, cached. */
async function apiFixtureId(env, state) {
  if (!state?.home || !state?.away || !state.kickoff) return null;
  const key = `apifmap:${state.eventId}`;
  const cached = memoGet(key);
  if (cached !== undefined && cached !== null) return cached || null;
  const day = state.kickoff.slice(0, 10);
  const fixtures = await apiFootball(env, '/fixtures', { date: day }, 10 * 60 * 1000);
  const row = matchApiFixture(fixtures, state, scoreTeamNames);
  const id = row?.fixture?.id || 0;
  memoSet(key, id, 6 * 60 * 60 * 1000);
  return id || null;
}

/** Statistics, events, line-ups and ratings from API-Football. */
async function apiFixtureDetail(env, fixtureId, live) {
  const rows = await apiFootball(env, '/fixtures', { id: fixtureId }, live ? 20_000 : 10 * 60 * 1000);
  return normaliseApiFixture(rows[0]);
}

/** Batches fixture detail for the poller (up to 20 ids per call). */
async function apiPrefetchDetails(env, fixtureIds) {
  const ids = [...new Set(fixtureIds.filter(Boolean))];
  for (let i = 0; i < ids.length; i += 20) {
    const chunk = ids.slice(i, i + 20);
    const rows = await apiFootball(env, '/fixtures', { ids: chunk.join('-') }, 20_000).catch(() => []);
    for (const row of rows) memoSet(`apif:/fixtures?id=${row.fixture?.id}`, [row], 20_000);
  }
}

/** Where each pick stands, with the book's and the model's chance. */
function trackPicks(picks, state, markets, stats) {
  const score = state?.regulation || { home: 0, away: 0 };
  const canPrice = state && ['pre', 'live', 'ht'].includes(state.status) && !state.extraTime;
  const rates = canPrice ? fitGoalRates(markets, score) : null;
  return {
    rates,
    picks: picks.map((pick) => {
      const status = pickStatus(pick, state, stats);
      const open = canPrice && !status.final;
      return {
        ...pick,
        status: status.status,
        final: Boolean(status.final),
        early: Boolean(status.early),
        detail: status.detail || null,
        bookChance: open ? bookChance(pick.selection, markets) : null,
        modelChance: open ? (modelChance(pick.selection, score, rates)?.win ?? null) : null,
      };
    }),
  };
}

function liveExpectedGoals(state, rates) {
  if (!rates || !state) return null;
  const score = state.regulation || { home: 0, away: 0 };
  return {
    home: Number((score.home + rates.home).toFixed(2)),
    away: Number((score.away + rates.away).toFixed(2)),
    total: Number((score.home + score.away + rates.home + rates.away).toFixed(2)),
  };
}

const legPick = (leg) => ({
  key: [
    leg.sourceSelection.eventId,
    leg.sourceSelection.marketId,
    leg.sourceSelection.specifier ?? '',
    leg.sourceSelection.outcomeId,
  ].join('|'),
  label: `${leg.market || 'Market'}: ${leg.selection || 'pick'}`,
  selection: leg.sourceSelection,
  market: leg.market,
  pick: leg.selection,
  odds: leg.odds,
});

async function handleLiveSlip(url, env) {
  const code = extractBookingCode(url.searchParams.get('code') || '').toUpperCase();
  if (!code || !CODE_SHAPE.test(code)) return json({ error: 'Paste a SportyBet code or share link.' }, 400);
  let resolved;
  try {
    resolved = await resolveSportyCode(code);
  } catch (error) {
    logError('Live slip lookup failed:', error);
    return json({ error: 'SportyBet could not be reached. Try again shortly.' }, 502);
  }
  if (!resolved.ok) return json({ error: resolved.message }, 404);

  const games = await mapLimit(resolved.legs, 6, async (leg) => {
    const eventId = leg.sourceSelection?.eventId;
    const pick = legPick(leg);
    if (!eventId)
      return {
        eventId: null,
        home: leg.home,
        away: leg.away,
        kickoff: leg.kickoff,
        state: null,
        picks: [{ ...pick, status: 'unknown' }],
      };
    const { state: found, markets } = await liveMatch(eventId, leg.kickoff);
    const state = await withGoalOrder(found, [pick], leg);
    let stats = null;
    const cardLeg = String(leg.sourceSelection?.marketId) === CARD_MARKET_ID;
    if (
      state &&
      ['live', 'ht', 'ended'].includes(state.status) &&
      (cardLeg || (apiFootballConfigured(env) && /corner/i.test(leg.market || '')))
    ) {
      if (cardLeg) {
        // Card counts come from API-Football when a key is set, else ESPN.
        try {
          const cards = await ledgerCardsFor(
            env,
            {
              eventId,
              kickoff: state.kickoff || leg.kickoff,
              home: state.home || leg.home,
              away: state.away || leg.away,
              league: state.league || [leg.country, leg.league].filter(Boolean).join(' · ') || null,
            },
            { fresh: true },
          );
          if (cards) {
            // cardsResult adds yellowCards and redCards, so the total is the
            // combined count the card market settles on.
            stats = {
              home: { yellowCards: Number(cards.home) || 0, redCards: 0 },
              away: { yellowCards: Number(cards.away) || 0, redCards: 0 },
            };
          }
        } catch (error) {
          logError('Card stats lookup failed:', error);
        }
      } else {
        try {
          const fixtureId = await apiFixtureId(env, state);
          if (fixtureId) stats = (await apiFixtureDetail(env, fixtureId, state.status !== 'ended'))?.stats || null;
        } catch (error) {
          logError('API-Football stats failed:', error);
        }
      }
    }
    const tracked = trackPicks([pick], state, markets, stats);
    return {
      eventId,
      home: state?.home || leg.home,
      away: state?.away || leg.away,
      league: state?.league || [leg.country, leg.league].filter(Boolean).join(' · ') || null,
      kickoff: state?.kickoff || leg.kickoff,
      state,
      expected: liveExpectedGoals(state, tracked.rates),
      streakWarning: streakWarning(state, [pick]),
      picks: tracked.picks,
    };
  });
  const statuses = games.flatMap((game) => game.picks);
  return json({
    code,
    status: slipStatus(statuses),
    combined: resolved.combined,
    games,
    refreshedAt: new Date().toISOString(),
    stats: apiFootballConfigured(env),
    push: pushConfigured(env),
    note: 'Picks are tracked on the 90-minute score by each market\'s rules; extra time and penalties do not count. "Book" is SportyBet\'s live price with its margin removed; "model" is a goals model fitted to the live markets. Neither is a guarantee.',
  });
}

async function handleLiveMatch(url, env) {
  const eventId = String(url.searchParams.get('eventId') || '');
  if (!/^sr:match:\d{1,20}$/.test(eventId)) return json({ error: 'Unknown match.' }, 400);
  const kickoff = url.searchParams.get('kickoff');
  const { state, markets } = await liveMatch(eventId, kickoff);
  if (!state) return json({ error: 'SportyBet no longer lists that match.' }, 404);
  const live = ['live', 'ht'].includes(state.status);
  const result = {
    state,
    expected: liveExpectedGoals(
      state,
      live || state.status === 'pre' ? fitGoalRates(markets, state.regulation || { home: 0, away: 0 }) : null,
    ),
    stats: null,
    events: [],
    lineups: [],
    missing: [],
    form: null,
    h2h: [],
    referee: null,
    sources: { live: 'SportyBet', detail: null },
    statsAvailable: apiFootballConfigured(env),
  };
  if (apiFootballConfigured(env)) {
    try {
      const fixtureId = await apiFixtureId(env, state);
      if (fixtureId) {
        const detail = await apiFixtureDetail(env, fixtureId, live);
        if (detail) {
          const [injuries, homeLast, awayLast, h2h] = await Promise.all([
            apiFootball(env, '/injuries', { fixture: fixtureId }, 6 * 60 * 60 * 1000).catch(() => []),
            apiFootball(env, '/fixtures', { team: detail.teams.home.id, last: 10 }, 6 * 60 * 60 * 1000).catch(() => []),
            apiFootball(env, '/fixtures', { team: detail.teams.away.id, last: 10 }, 6 * 60 * 60 * 1000).catch(() => []),
            apiFootball(
              env,
              '/fixtures/headtohead',
              { h2h: `${detail.teams.home.id}-${detail.teams.away.id}`, last: 10 },
              6 * 60 * 60 * 1000,
            ).catch(() => []),
          ]);
          Object.assign(result, {
            stats: detail.stats,
            events: detail.events,
            lineups: detail.lineups,
            referee: detail.referee,
            missing: normaliseInjuries(injuries, detail.teams.home.id),
            form: {
              home: normaliseApiResults(homeLast, detail.teams.home.id),
              away: normaliseApiResults(awayLast, detail.teams.away.id),
            },
            h2h: normaliseApiResults(h2h),
            sources: { live: 'SportyBet', detail: 'API-Football' },
          });
        }
      }
    } catch (error) {
      logError('API-Football match centre failed:', error);
    }
  }
  if (!result.form) {
    // Free fallback: ESPN form and head-to-head for the leagues it covers.
    const context = await fetchMatchContext({
      home: { name: state.home },
      away: { name: state.away },
      leagueLabel: state.league,
    }).catch(() => null);
    if (context) {
      const rows = (results, team) =>
        results.map((row) => ({
          date: row.date,
          home: row.side === 'home' ? team : row.opponent,
          away: row.side === 'home' ? row.opponent : team,
          score: row.score,
          result: row.result,
        }));
      result.form = {
        home: rows(context.form.home.results, context.teams.home),
        away: rows(context.form.away.results, context.teams.away),
      };
      result.h2h = context.h2h.meetings.map((row) => ({ date: row.date, score: row.line, result: null }));
      result.sources.detail = 'ESPN (form and head-to-head only)';
    }
  }
  return json(result);
}

const LIVE_READ_SYSTEM = `You are Sport Analyst's live match reader for Nigerian punters.
You receive a DATA block: the live score and minute, expected final goals from a model fitted to SportyBet's live markets, match statistics when available, and the punter's picks with their status, the book's de-vigged live chance and the model chance.
Rules:
- Use only DATA. Never invent a statistic, player, injury, card or chance. If something is missing, say it is not available.
- Quote chances exactly as given (as percentages). Never recalculate them.
- Compare expected goals with the live score. If statistics are present, say which side is on top using shots, shots on target, possession and corners.
- For each pick: one line with its status and its chances, and the one thing in DATA that most affects it.
- Plain English, short. At most 8 lines. No headings, no markdown tables.
- Research, not betting advice. Never promise a result.`;

async function handleLiveRead(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  if (!aiConfigured(env)) return json({ error: 'The AI read needs GROQ_API_KEY.' }, 503);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const eventId = String(body.eventId || '');
  if (!/^sr:match:\d{1,20}$/.test(eventId)) return json({ error: 'Unknown match.' }, 400);
  const { state: found, markets } = await liveMatch(eventId, body.kickoff || null);
  if (!found) return json({ error: 'SportyBet no longer lists that match.' }, 404);
  const picks = (Array.isArray(body.picks) ? body.picks.slice(0, 10) : [])
    .map((pick) => ({
      key: String(pick?.key || ''),
      label: String(pick?.label || '').slice(0, 120),
      market: String(pick?.market || '').slice(0, 80),
      pick: String(pick?.pick || '').slice(0, 80),
      selection: {
        eventId,
        marketId: String(pick?.selection?.marketId || ''),
        specifier: pick?.selection?.specifier ? String(pick.selection.specifier) : null,
        outcomeId: String(pick?.selection?.outcomeId || ''),
      },
    }))
    .filter((pick) => pick.selection.marketId && pick.selection.outcomeId);
  const state = await withGoalOrder(found, picks, body);
  let stats = null;
  if (apiFootballConfigured(env)) {
    try {
      const fixtureId = await apiFixtureId(env, state);
      if (fixtureId) stats = (await apiFixtureDetail(env, fixtureId, state.status !== 'ended'))?.stats || null;
    } catch (error) {
      logError('API-Football stats failed:', error);
    }
  }
  const tracked = trackPicks(picks, state, markets, stats);
  const asPct = (value) => (value === null || value === undefined ? null : `${(value * 100).toFixed(1)}%`);
  const data = {
    match: `${state.home} v ${state.away}`,
    league: state.league,
    status: state.status,
    minute: state.minute,
    score: state.score,
    ninetyMinuteScore: state.regulation,
    expectedFinalGoals: liveExpectedGoals(state, tracked.rates),
    statistics: stats,
    picks: tracked.picks.map((pick) => ({
      pick: pick.label,
      status: pick.status,
      bookChance: asPct(pick.bookChance),
      modelChance: asPct(pick.modelChance),
      note: pick.detail,
    })),
  };
  try {
    const text = await aiText(env, {
      system: LIVE_READ_SYSTEM,
      messages: [{ role: 'user', content: `DATA:\n${JSON.stringify(data, null, 2)}` }],
      maxTokens: 900,
      effort: 'low',
    });
    return json({ read: String(text).trim(), data });
  } catch (error) {
    logError('Live read failed:', error);
    return json({ error: 'The AI read is unavailable right now.', data }, 502);
  }
}

/* ------------------------------------------------------------ live alerts */

function pushConfigured(env) {
  return Boolean(env?.VAPID_PUBLIC_KEY && env?.VAPID_PRIVATE_KEY && env?.VAPID_SUBJECT);
}

/** Sends one notification; ttl is how long to keep trying a phone that is off. */
const pushSender =
  (env, ttl = 600) =>
  async (subscription, payload) => {
    const { sendNotification } = await import('web-push');
    await sendNotification(subscription, payload, {
      vapidDetails: {
        subject: env.VAPID_SUBJECT,
        publicKey: env.VAPID_PUBLIC_KEY,
        privateKey: env.VAPID_PRIVATE_KEY,
      },
      TTL: ttl,
      urgency: 'high',
    });
  };

function pushHub(env) {
  const store = storeFromEnv(env);
  if (!store?.removeMember || !pushConfigured(env)) return null;
  return createPushHub({
    store,
    send: pushSender(env),
    snapshot: async (eventId, picks, previous) => {
      const { state: found, markets } = await liveMatch(eventId, previous?.state?.kickoff || null);
      if (!found) return null;
      const state = await withGoalOrder(found, picks);
      let stats = null;
      let events = [];
      if (apiFootballConfigured(env) && ['live', 'ht', 'ended'].includes(state.status)) {
        const fixtureId = await apiFixtureId(env, state).catch(() => null);
        if (fixtureId) {
          const detail = await apiFixtureDetail(env, fixtureId, state.status !== 'ended').catch(() => null);
          stats = detail?.stats || null;
          events = detail?.events || [];
        }
      }
      const tracked = trackPicks(picks, state, markets, stats);
      return {
        state,
        stats,
        events,
        picks: Object.fromEntries(tracked.picks.map((pick) => [pick.key, pick.status])),
      };
    },
    prefetch: apiFootballConfigured(env)
      ? async (states) => {
          const ids = [];
          for (const state of states) ids.push(await apiFixtureId(env, state).catch(() => null));
          await apiPrefetchDetails(env, ids);
        }
      : null,
  });
}

const NO_PUSH = 'Live alerts need VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT, plus the Upstash database.';

async function handlePush(request, env, pathname) {
  if (pathname === '/api/push/key' && request.method === 'GET') {
    return pushConfigured(env) ? json({ publicKey: env.VAPID_PUBLIC_KEY }) : json({ error: NO_PUSH }, 503);
  }
  const hub = pushHub(env);
  if (!hub) return json({ error: NO_PUSH }, 503);
  if (request.method !== 'POST') return json({ error: 'Not found' }, 404);
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request, 24 * 1024);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  try {
    if (pathname === '/api/push/subscribe') return json(await hub.subscribe(body.subscription, body.watches));
    if (pathname === '/api/push/unsubscribe')
      return json(await hub.unsubscribe(body.subscription, Array.isArray(body.eventIds) ? body.eventIds : null));
    if (pathname === '/api/push/following') return json({ following: await hub.following(body.subscription) });
  } catch (error) {
    return json({ error: String(error?.message || 'That did not work.') }, 400);
  }
  return json({ error: 'Not found' }, 404);
}

async function handleLivePoll(request, env) {
  if (!env.CRON_SECRET || request.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
    return json({ error: 'Not allowed' }, 401);
  }
  const hub = pushHub(env);
  if (!hub) return json({ error: NO_PUSH }, 503);
  return json(await hub.poll());
}

/* ---------------------------------------------------- prediction ledger */

/** SportyBet's results list for a time window, paged until every wanted event
 * is found or the list runs out. */
export async function fetchSportyResults(startMs, endMs, wanted = new Set()) {
  const found = [];
  const missing = new Set(wanted);
  for (let page = 1; page <= 6; page += 1) {
    const url = new URL(`${SPORTYBET_BASE}/eventResultList`);
    url.searchParams.set('pageNum', String(page));
    url.searchParams.set('pageSize', '100');
    url.searchParams.set('sportId', 'sr:sport:1');
    url.searchParams.set('startTime', String(startMs));
    url.searchParams.set('endTime', String(endMs));
    const data = await readSportyList(() => fetchWithTimeout(url.toString(), { headers: SPORTYBET_HEADERS }));
    const events = (data.tournaments || []).flatMap((tournament) => tournament.events || []);
    for (const event of events) {
      found.push(event);
      missing.delete(String(event.eventId));
    }
    const total = Number(data.totalNum) || 0;
    if (!events.length || page * 100 >= total || (wanted.size && !missing.size)) break;
  }
  return found;
}

function formSummary(matches) {
  if (!matches.length) return { played: 0, ppg: null, gf: null, ga: null };
  const points = matches.reduce((sum, row) => sum + (row.gf > row.ga ? 3 : row.gf === row.ga ? 1 : 0), 0);
  const per = (value) => Number((value / matches.length).toFixed(2));
  return {
    played: matches.length,
    ppg: per(points),
    gf: per(matches.reduce((sum, row) => sum + row.gf, 0)),
    ga: per(matches.reduce((sum, row) => sum + row.ga, 0)),
  };
}

/** A team's completed matches from ESPN schedules, from its own side. */
export function teamMatchesBefore(schedules, teamId, beforeMs) {
  const seen = new Set();
  const rows = [];
  for (const schedule of schedules) {
    for (const event of schedule?.events || []) {
      const comp = event.competitions?.[0];
      const when = Date.parse(comp?.date || event.date || '');
      if (!comp?.status?.type?.completed || !(when < beforeMs)) continue;
      const own = (comp.competitors || []).find((c) => String(c.team?.id) === String(teamId));
      const opp = (comp.competitors || []).find((c) => String(c.team?.id) !== String(teamId));
      const gf = numericScore(own?.score);
      const ga = numericScore(opp?.score);
      if (!own || !opp || gf === null || ga === null) continue;
      const id = String(event.id || comp.id || when);
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push({ when, gf, ga, opponentId: String(opp.team?.id ?? ''), home: own.homeAway === 'home' });
    }
  }
  return rows.sort((a, b) => b.when - a.when);
}

/** Form and head-to-head as they stood at kickoff, for the ledger. */
export async function ledgerFormAsOf(fixture) {
  const kickoff = Date.parse(fixture.kickoff);
  if (!Number.isFinite(kickoff)) return null;
  const keys = contextKeysFor({ league: fixture.leagueKey, leagueLabel: fixture.league });
  if (!keys.length) return null;
  const lists = await Promise.all(keys.map((key) => espnTeamList(key).catch(() => null)));
  const resolve = (name) => {
    let best = null;
    lists.forEach((teams, index) => {
      for (const team of teams || []) {
        const score = teamScore(team.displayName, name);
        if (!best || score > best.score) best = { team, score, key: keys[index] };
      }
    });
    return best && best.score >= 2 ? best : null;
  };
  const home = resolve(fixture.home);
  const away = resolve(fixture.away);
  if (!home || !away || String(home.team.id) === String(away.team.id)) return null;
  const season = new Date(kickoff).getUTCFullYear();
  const [homeNow, homeLast, awayNow] = await Promise.all([
    espnSchedule(home.key, home.team.id),
    espnSchedule(home.key, home.team.id, season - 1).catch(() => null),
    espnSchedule(away.key, away.team.id),
  ]);
  const homeMatches = teamMatchesBefore([homeNow, homeLast], home.team.id, kickoff);
  const awayMatches = teamMatchesBefore([awayNow], away.team.id, kickoff);
  const meetings = homeMatches.filter((row) => row.opponentId === String(away.team.id)).slice(0, 5);
  const h2h = formSummary(meetings);
  return {
    home: formSummary(homeMatches.slice(0, 6)),
    away: formSummary(awayMatches.slice(0, 6)),
    h2h: { played: h2h.played, homePpg: h2h.ppg },
  };
}

/** Yellow and red cards per side from an ESPN summary payload. Exported so the
 * parsing is tested without a network call. Missing counts stay null: a leg
 * must never settle from a team that simply had no statistics row. */
export function cardsFromEspnSummary(data) {
  const teams = data?.boxscore?.teams || [];
  const read = (role) => {
    const row = teams.find((team) => team.homeAway === role);
    if (!row) return null;
    const stats = row.statistics || [];
    const value = (name) => {
      const stat = stats.find((entry) => entry.name === name);
      if (!stat) return null;
      const count = Number(stat.displayValue ?? stat.value);
      return Number.isFinite(count) ? count : null;
    };
    const yellow = value('yellowCards');
    const red = value('redCards');
    if (yellow == null && red == null) return null;
    return { yellow, red };
  };
  const home = read('home');
  const away = read('away');
  if (!home || !away) return null;
  const total = (side) => Number(side.yellow || 0) + Number(side.red || 0);
  return { home: total(home), away: total(away) };
}

/** The ESPN day stamp for a kickoff, in UTC, as the scoreboard feed wants it. */
function espnDay(kickoff) {
  const day = new Date(kickoff);
  if (Number.isNaN(day.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${day.getUTCFullYear()}${pad(day.getUTCMonth() + 1)}${pad(day.getUTCDate())}`;
}

async function espnScoreboard(key, dates, { fresh = false } = {}) {
  const slug = espnSlug(key);
  if (!slug) return null;
  const cacheKey = fresh ? `espnsb:${slug}:${dates}:fresh` : `espnsb:${slug}:${dates}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;
  const res = await fetchWithTimeout(`${ESPN_BASE}/soccer/${slug}/scoreboard?dates=${dates}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  if (data?.events) memoSet(cacheKey, data, fresh ? 60 * 1000 : 30 * 60 * 1000);
  return data;
}

/** Cards per team from ESPN's free summary feed. This is the fallback when no
 * API-Football key is set, so a card leg can still settle and keep a record. */
export async function espnCardsFor(fixture, { fresh = false } = {}) {
  const home = fixture?.home;
  const away = fixture?.away;
  const dates = espnDay(fixture?.kickoff);
  if (!home || !away || !dates) return null;
  const keys = contextKeysFor({ league: fixture.leagueKey, leagueLabel: fixture.league });
  for (const key of keys) {
    const board = await espnScoreboard(key, dates, { fresh }).catch(() => null);
    const event = (board?.events || []).find((row) => {
      const comp = row.competitions?.[0];
      if (!comp?.status?.type?.completed) return false;
      const name = (role) => (comp.competitors || []).find((side) => side.homeAway === role)?.team?.displayName;
      return teamScore(name('home'), home) >= 2 && teamScore(name('away'), away) >= 2;
    });
    if (!event) continue;
    const slug = espnSlug(key);
    const cacheKey = fresh ? `espncards:${event.id}:fresh` : `espncards:${event.id}`;
    const cached = memoGet(cacheKey);
    if (cached) return cached;
    const summary = await withCornerSlot(() =>
      fetchWithTimeout(`${ESPN_BASE}/soccer/${slug}/summary?event=${event.id}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      }),
    ).catch(() => null);
    if (!summary?.ok) continue;
    const cards = cardsFromEspnSummary(await summary.json().catch(() => null));
    if (!cards) continue;
    memoSet(cacheKey, cards, fresh ? 60 * 1000 : 30 * 60 * 1000);
    return cards;
  }
  return null;
}

/** Cards per team, from the same API-Football match centre the live page reads. */
async function apiFootballCardsFor(env, fixture, { fresh = false } = {}) {
  if (!apiFootballConfigured(env)) return null;
  const eventId = String(fixture?.eventId || '');
  const kickoff = fixture?.kickoff || null;
  const home = fixture?.home || null;
  const away = fixture?.away || null;
  if (!eventId || !kickoff || !home || !away) return null;
  const fixtureId = await apiFixtureId(env, { eventId, home, away, kickoff }).catch(() => null);
  if (!fixtureId) return null;
  const detail = await apiFixtureDetail(env, fixtureId, fresh).catch(() => null);
  const side = detail?.stats || null;
  // Missing statistics must never read as "no cards": that would settle a
  // winning Yes leg as a loss.
  const hasCards = (stats) => stats && (stats.yellowCards != null || stats.redCards != null);
  if (!hasCards(side?.home) || !hasCards(side?.away)) return null;
  const total = (stats) => Number(stats.yellowCards || 0) + Number(stats.redCards || 0);
  return { home: total(side.home), away: total(side.away) };
}

/** API-Football first, then ESPN, which needs no key. */
async function ledgerCardsFor(env, fixture, options = {}) {
  const fromApi = await apiFootballCardsFor(env, fixture, options).catch(() => null);
  if (fromApi) return fromApi;
  return espnCardsFor(fixture, options).catch(() => null);
}

/** Every match ESPN covers on one day, with the goals in order. */
async function espnAllMatches(dates, { fresh = false } = {}) {
  const cacheKey = `espnall:${dates}${fresh ? ':fresh' : ''}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;
  const res = await fetchWithTimeout(`${ESPN_BASE}/soccer/all/scoreboard?dates=${dates}&limit=500`, {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`ESPN scoreboard ${res.status}`);
  const events = (await res.json().catch(() => null))?.events || [];
  memoSet(cacheKey, events, fresh ? 60_000 : 30 * 60_000);
  return events;
}

/**
 * The order the goals went in ("HHA"), for a three-in-a-row leg the score
 * alone cannot settle. The match has to agree on kickoff, both teams and the
 * score; anything less returns null and the leg stays unscored.
 */
export async function goalOrderFor(fixture, score, options = {}) {
  const kickoff = Date.parse(fixture?.kickoff);
  if (!Number.isFinite(kickoff) || !fixture.home || !fixture.away) return null;
  // ESPN files a match under its American day, so a late game can sit under
  // the day before.
  for (const dates of [espnDay(kickoff), espnDay(kickoff - 86_400_000)]) {
    const found = (await espnAllMatches(dates, options)).filter((event) => {
      const comp = event.competitions?.[0];
      const name = (role) => (comp?.competitors || []).find((side) => side.homeAway === role)?.team?.displayName;
      return (
        Math.abs(Date.parse(comp?.date || event.date) - kickoff) <= 3 * 3_600_000 &&
        teamScore(name('home'), fixture.home) >= 2 &&
        teamScore(name('away'), fixture.away) >= 2
      );
    });
    const orders = found
      .map(goalOrderFromEspn)
      .filter(
        (order) =>
          order !== null &&
          order.split('H').length - 1 === Number(score.home) &&
          order.split('A').length - 1 === Number(score.away),
      );
    // Two matches that both fit (a men's and a women's game) prove nothing.
    if (orders.length === 1) return orders[0];
    if (found.length) return null;
  }
  return null;
}

/** Adds the goal order to a live state when a pick needs it, or when a side
 * already has two goals and a live streak warning needs the order. */
async function withGoalOrder(state, picks, fixture = {}) {
  if (!state?.regulation || !['live', 'ht', 'ended'].includes(state.status)) return state;
  const streakPick = picks.some((pick) => isStreakMarket(pick?.selection?.marketId));
  const liveTwo = ['live', 'ht'].includes(state.status) && (state.regulation.home >= 2 || state.regulation.away >= 2);
  const needed =
    streakPick &&
    !state.regulation.goals &&
    (liveTwo ||
      picks.some(
        (pick) =>
          isStreakMarket(pick?.selection?.marketId) && settleFromScore(pick.selection, state.regulation) === null,
      ));
  if (!needed) return state;
  const goals = await goalOrderFor(
    {
      kickoff: state.kickoff || fixture.kickoff,
      home: state.home || fixture.home,
      away: state.away || fixture.away,
    },
    state.regulation,
    { fresh: true },
  ).catch((error) => {
    logError('Goal order lookup failed:', error);
    return null;
  });
  return goals ? { ...state, regulation: { ...state.regulation, goals } } : state;
}

/** Won/lost for the card legs on a slip card, looked up only once the match
 * could have finished. Uses the same card-count source as the ledger. */
async function handleCardResults(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request, MAX_SLIP_BODY);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const legs = (Array.isArray(body.legs) ? body.legs : []).slice(0, MAX_CARD_LEGS);
  if (!legs.length) return json({ error: 'Give between 1 and 50 card legs' }, 400);
  // Both outcomes of one match share a lookup.
  const cardsByEvent = new Map();
  const results = await mapLimit(legs, 4, async (leg) => {
    const outcomeId = /^(74|76)$/.test(String(leg?.outcomeId || ''))
      ? String(leg.outcomeId)
      : outcomeKey(leg?.pick || '') === 'yes'
        ? '74'
        : outcomeKey(leg?.pick || '') === 'no'
          ? '76'
          : null;
    const eventId = String(leg?.eventId || '').replace(/^sporty:/, '');
    if (!eventId || !outcomeId) return { status: 'unknown' };
    const kickoff = Date.parse(leg?.kickoff || '');
    if (!Number.isFinite(kickoff) || kickoff + 110 * 60 * 1000 > Date.now()) return { status: 'pending' };
    const parts = String(leg?.event || '').split(/\s+(?:vs?\.?|v)\s+/i);
    const home = parts.length === 2 ? parts[0].trim() : null;
    const away = parts.length === 2 ? parts[1].trim() : null;
    if (!home || !away) return { status: 'unknown' };
    let lookup = cardsByEvent.get(eventId);
    if (!lookup) {
      lookup = ledgerCardsFor(
        env,
        {
          eventId,
          kickoff: new Date(kickoff).toISOString(),
          home,
          away,
          league: String(leg?.league || '').slice(0, 120) || null,
        },
        { fresh: true },
      ).catch(() => null);
      cardsByEvent.set(eventId, lookup);
    }
    const cards = await lookup;
    if (!cards) return { status: 'pending' };
    const settled = settleFromCards({ eventId, marketId: CARD_MARKET_ID, outcomeId }, cards);
    return settled ? { status: settled, cards } : { status: 'unknown' };
  });
  return json({ results });
}

function ledgerService(env) {
  const store = storeFromEnv(env);
  if (!store?.append) return null;
  return createLedger({
    store,
    fetchResults: fetchSportyResults,
    fetchForm: ledgerFormAsOf,
    fetchCards: (fixture) => ledgerCardsFor(env, fixture),
    fetchGoals: async (fixture, score) =>
      (await goalOrderFor(fixture, score).catch(() => null)) ||
      (await apiFootballGoalOrder(env, fixture, score).catch(() => null)),
    fetchClosing: (fixture, selections) => closingPricesFor(fixture, selections).catch(() => null),
  });
}

/** Rule points after the settled streak record has judged each rule. */
async function streakRulePointsFor(env) {
  const hit = memoGet('ledger:streakrules');
  if (hit) return hit;
  const ledger = ledgerService(env);
  if (!ledger) return streakRulePoints([]);
  try {
    const report = await ledger.report();
    const points = streakRulePoints(report.streakRules);
    memoSet('ledger:streakrules', points, 10 * 60_000);
    return points;
  } catch {
    return streakRulePoints([]);
  }
}

/** The fitted streak chance model from the track record, cached for a while. */
async function ledgerStreakModel(env) {
  const hit = memoGet('ledger:streakmodel');
  if (hit) return hit;
  const ledger = ledgerService(env);
  if (!ledger) return null;
  try {
    const model = fitStreakModel(await ledger.rows());
    memoSet('ledger:streakmodel', model, 10 * 60_000);
    return model;
  } catch {
    return null;
  }
}

/** Goal order from API-Football, the second source when ESPN has none. */
async function apiFootballGoalOrder(env, fixture, score) {
  if (!apiFootballConfigured(env)) return null;
  const fixtureId = await apiFixtureId(env, fixture).catch(() => null);
  if (!fixtureId) return null;
  const detail = await apiFixtureDetail(env, fixtureId, false).catch(() => null);
  const goals = (detail?.events || [])
    .filter((event) => event.type === 'Goal' && event.detail !== 'Missed Penalty' && (event.minute ?? 90) <= 90)
    .sort((a, b) => (a.minute ?? 0) + (a.extra ?? 0) / 100 - ((b.minute ?? 0) + (b.extra ?? 0) / 100));
  if (!goals.length) return null;
  const order = goals.map((event) => (event.side === 'home' ? 'H' : 'A'));
  const count = (letter) => order.filter((value) => value === letter).length;
  if (count('H') !== Number(score.home) || count('A') !== Number(score.away)) return null;
  return order.join('');
}

/** Fresh prices shortly before kickoff, keyed as the ledger keys selections. */
async function closingPricesFor(fixture, selections) {
  if (!fixture?.eventId || !selections?.length) return null;
  const tree = await sportyEventTree(String(fixture.eventId), { attempts: 1 });
  const out = {};
  for (const selection of selections) {
    const market = tree.find(
      (row) =>
        String(row.id) === String(selection.marketId) &&
        String(row.specifier ?? '') === String(selection.specifier ?? ''),
    );
    if (!market) continue;
    const index = market.outcomes.findIndex((outcome) => String(outcome.id) === String(selection.outcomeId));
    if (index < 0) continue;
    const price = Number(market.outcomes[index].odds);
    if (!(price > 1)) continue;
    const key = ledgerSelectionKey({ ...selection, eventId: fixture.eventId });
    if (key) out[key] = price;
  }
  return Object.keys(out).length ? out : null;
}

/** A pick being chosen, in the shape the warning signs read. */
const signRow = (row, fixture) => ({
  selection: row.sportySelection || row.selection,
  fair: row.fair,
  price: row.price,
  newsAgainst: row.news?.checked ? Boolean(row.news.against) : null,
  fixture,
});

/** A streak slip is priced from a feed with no goal lines, so the result, goals
 * and both-to-score prices of its games are read by league, for the record. */
async function addGoalContext(picked, events, contexts) {
  const games = picked.map((row) => events.get(String(row.eventId))).filter((event) => event?.tournamentId);
  const leagues = [...new Set(games.map((event) => event.tournamentId))];
  const lists = [];
  for (let at = 0; at < leagues.length; at += LEAGUES_PER_LIST) lists.push(leagues.slice(at, at + LEAGUES_PER_LIST));
  const byId = new Map(games.map((event) => [String(event.id).replace(/^sporty:/, ''), event]));
  await mapLimit(lists, 3, async (list) => {
    const trees = await leagueTrees('sr:sport:1', list, ['1', '18', '29']).catch(() => []);
    for (const [id, tree] of trees) {
      if (byId.has(id) && tree.length) contexts.set(id, fixtureMarketContext(byId.get(id), tree));
    }
  });
}

/** The fixture-level market a builder option sits in, for the ledger. */
function fixtureMarketContext(event, tree) {
  const nativeId = String(event.id || '').replace(/^sporty:/, '');
  const fairOf = (market, index) => {
    const fair = market ? marketFair(market) : null;
    return fair && Number.isFinite(fair[index]) ? Number(fair[index].toFixed(4)) : null;
  };
  const result = tree?.find((market) => market.id === '1');
  const over = tree?.find((market) => market.id === '18' && market.total === 2.5);
  const btts = tree?.find((market) => market.id === '29');
  const consensus = event.market?.consensus || {};
  const fromConsensus = (side) => (Number.isFinite(consensus[side]) ? Number(consensus[side].toFixed(4)) : null);
  return {
    eventId: nativeId,
    event: event.name || null,
    home: event.home?.name || null,
    away: event.away?.name || null,
    league: event.leagueLabel || null,
    leagueKey: event.league || null,
    kickoff: event.start || null,
    market: {
      home: result ? fairOf(result, 0) : fromConsensus('home'),
      draw: result ? fairOf(result, 1) : fromConsensus('draw'),
      away: result ? fairOf(result, 2) : fromConsensus('away'),
      over25: over
        ? fairOf(
            over,
            over.outcomes.findIndex((row) => /^over/i.test(row.desc)),
          )
        : null,
      btts: btts
        ? fairOf(
            btts,
            btts.outcomes.findIndex((row) => /^yes/i.test(row.desc)),
          )
        : null,
    },
  };
}

/** Writes a builder run to the ledger. Never fails the request it rides on.
 * Unpicked options for a fixture this instance logged in the last half hour
 * are skipped, so repeated builds do not flood the store with duplicates. */
async function recordToLedger(env, input) {
  const ledger = ledgerService(env);
  if (!ledger) return null;
  const pickedEvents = new Set((input.picks || []).map((pick) => pick.sportySelection?.eventId).filter(Boolean));
  const candidates = (input.candidates || []).filter((option) => {
    const id = option.sportySelection?.eventId;
    return id && (pickedEvents.has(id) || !memoGet(`ledgerlogged:${id}`));
  });
  try {
    const entry = await ledger.record({ ...input, candidates });
    if (entry) for (const id of Object.keys(entry.fixtures || {})) memoSet(`ledgerlogged:${id}`, true, 30 * 60 * 1000);
    return entry;
  } catch (error) {
    logError('Ledger write failed:', error);
    return null;
  }
}

/** The card only needs the settled record per market, and it asks on every
 * render. Serve that from a cache that never settles anything: one Redis GET
 * after the first build of the window, one in-process read after that. */
const MARKETS_CACHE_KEY = 'sport-analyst:cache:markets:v5';
const MARKETS_MEMO_MS = 60_000;
const MARKETS_REDIS_SECONDS = 600;

/** What settled results say while choosing: points by bet type, empty until a
 * type has enough matches and a clear gap, and points by warning sign. */
async function resultPoints(env) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), 4000);
  });
  const record = await Promise.race([ledgerMarkets(env).catch(() => null), late]);
  clearTimeout(timer);
  return {
    types: new Map((record?.learning || []).filter((row) => row.points).map((row) => [row.key, row.points])),
    // The five seasons still count when our own record cannot be read.
    signs: record?.signs || lessonPoints(signReport([])),
  };
}

async function ledgerMarkets(env) {
  const memoHit = memoGet('ledger:markets');
  if (memoHit) return memoHit;
  const store = storeFromEnv(env);
  if (store?.getJson) {
    const cached = await store.getJson(MARKETS_CACHE_KEY).catch(() => null);
    if (cached?.markets) {
      memoSet('ledger:markets', cached, MARKETS_MEMO_MS);
      return cached;
    }
  }
  const ledger = ledgerService(env);
  if (!ledger) return null;
  const rows = await ledger.rows();
  const payload = {
    markets: marketRecord(rows, 60),
    learning: resultAdjustments(rows),
    signs: lessonPoints(signReport(rows)),
    settled: rows.filter((row) => row.result === 'won' || row.result === 'lost').length,
    generatedAt: new Date().toISOString(),
  };
  memoSet('ledger:markets', payload, MARKETS_MEMO_MS);
  if (store?.setJsonEx) {
    await store.setJsonEx(MARKETS_CACHE_KEY, payload, MARKETS_REDIS_SECONDS).catch((error) => {
      logError('Market record cache write failed:', error);
    });
  }
  return payload;
}

async function handleLedger(request, env, pathname) {
  const ledger = ledgerService(env);
  if (!ledger) {
    return json(
      { error: 'The prediction ledger needs the Upstash Redis database (UPSTASH_REDIS_REST_URL and TOKEN).' },
      503,
    );
  }
  const rest = pathname.slice('/api/ledger'.length).replace(/^\//, '');
  if (rest === 'export.csv') {
    return new Response(ledgerCsv(await ledger.rows()), {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="sport-analyst-ledger.csv"',
        'cache-control': 'no-store',
      },
    });
  }
  if (rest === 'markets') {
    const markets = await ledgerMarkets(env);
    return markets ? json(markets) : json({ error: 'The market record is not available.' }, 503);
  }
  if (rest === 'stuck' && request.method === 'POST') {
    if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
    let body;
    try {
      body = await readBody(request, 8 * 1024);
    } catch (error) {
      return json({ error: String(error.message || 'Invalid body') }, 400);
    }
    const eventId = String(body.eventId || '');
    const goals = String(body.goals || '')
      .toUpperCase()
      .replace(/[^HA]/g, '');
    if (!/^sr:match:\d{1,20}$/.test(eventId) || !goals || goals.length > 40) {
      return json({ error: 'Give the event and the goal order as H and A letters, like HHAH.' }, 400);
    }
    const updated = await ledger.setGoalOrder(eventId, goals);
    if (!updated) {
      return json({ error: 'That order does not match the stored score, or the match is not settled yet.' }, 400);
    }
    return json({ ok: true, updated });
  }
  if (!rest) {
    // A small settle on read keeps the numbers current between cron runs.
    await ledger.settle({ days: 1, cards: 8, closing: 2 }).catch((error) => logError('Ledger settle failed:', error));
    return json(await ledger.report());
  }
  return json({ error: 'Not found' }, 404);
}

async function handleSettle(request) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const code = extractBookingCode(body.code).toUpperCase();
  if (!code || !CODE_SHAPE.test(code))
    return json({ error: 'Give the SportyBet booking code the bet was placed from.' }, 400);
  let payload;
  try {
    const res = await fetchWithTimeout(`https://www.sportybet.com/api/ng/orders/share/${encodeURIComponent(code)}`, {
      headers: SPORTYBET_HEADERS,
    });
    payload = await res.json().catch(() => null);
  } catch (error) {
    logError('Settle lookup failed:', error);
    return json({ error: 'SportyBet could not be reached. Try again shortly.' }, 502);
  }
  const data = payload?.data || {};
  const events = Array.isArray(data.outcomes) ? data.outcomes : [];
  if (!events.length)
    return json(
      { error: `SportyBet has no readable legs for ${code}. Codes expire, so settle this one by hand.` },
      404,
    );
  const selections = data.ticket?.selections || data.ticket?.bets || [];
  return json({ code, ...settleShareEvents(events, selections) });
}

async function resolveSportyCode(code) {
  const res = await fetchWithTimeout(`https://www.sportybet.com/api/ng/orders/share/${encodeURIComponent(code)}`, {
    headers: {
      accept: 'application/json',
      referer: 'https://www.sportybet.com/ng/',
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await res.json().catch(() => null);
  if (!payload) return { ok: false, message: `SportyBet returned ${res.status}` };
  const data = payload.data || {};
  const events = (Array.isArray(data.outcomes) ? data.outcomes : []).filter(Boolean);
  const selections = data.ticket?.selections || data.ticket?.bets || [];
  if (!selections.length && !events.length) {
    return { ok: false, message: payload.message || payload.innerMsg || 'That code has no readable selections' };
  }

  const legs = (selections.length ? selections : events)
    .map((selection) => {
      const event = events.find((row) => row.eventId === (selection.eventId || selection.id)) || null;
      const market =
        event && selection.marketId
          ? (event.markets || []).find((row) => String(row.id) === String(selection.marketId))
          : null;
      const outcome =
        market && selection.outcomeId
          ? (market.outcomes || []).find((row) => String(row.id) === String(selection.outcomeId))
          : null;
      return {
        eventId: event?.eventId || selection.eventId || null,
        sourceSelection: {
          eventId: String(selection.eventId || event?.eventId || ''),
          marketId: String(selection.marketId || ''),
          outcomeId: String(selection.outcomeId || ''),
          specifier: selection.specifier ?? null,
        },
        event: event?.homeTeamName && event.awayTeamName ? `${event.homeTeamName} v ${event.awayTeamName}` : null,
        home: event?.homeTeamName || null,
        away: event?.awayTeamName || null,
        league: event?.sport?.category?.tournament?.name || null,
        country: event?.sport?.category?.name || null,
        kickoff: event?.estimateStartTime ? new Date(Number(event.estimateStartTime)).toISOString() : null,
        market: market?.desc || null,
        selection: outcome?.desc || null,
        odds: Number(outcome?.odds ?? selection.odds) || null,
        marketProbability: outcome?.probability ? Number(outcome.probability) : null,
        specifier: selection.specifier ?? market?.specifier ?? null,
        bookGuide: market?.marketGuide || null,
        marketGuide: marketGuideFor(market?.desc || null, market?.marketGuide || null),
        sportId: event?.sport?.id || null,
        tournamentId: event?.sport?.category?.tournament?.id || null,
        // Still on sale: the market is open and so is the outcome.
        open: Boolean(outcome) && Number(market.status ?? 0) === 0 && Number(outcome.isActive ?? 1) === 1,
        result: settledResult(market, outcome),
        score: event?.setScore || null,
      };
    })
    .filter((leg) => leg.event || leg.selection);

  if (!legs.length) return { ok: false, message: 'That code resolved without readable selections' };
  const combined = legs.reduce((total, leg) => total * (leg.odds || 1), 1);
  return {
    ok: true,
    legs,
    combined: Number(combined.toFixed(4)),
    stake: data.ticket?.totalStake ?? null,
    potential: data.ticket?.potentialWinnings ?? null,
  };
}

export function pickSide(leg, event) {
  if (!event) return null;
  const pick = String(leg.selection || '').toLowerCase();
  // Books often label 1X2 outcomes by position, not team name.
  const bare = pick.trim();
  if (bare === '1' || bare === 'home') return 'home';
  if (bare === '2' || bare === 'away') return 'away';
  if (bare === 'x' || bare === 'draw') return 'draw';
  const home = nameKeys(event.home.name);
  const away = nameKeys(event.away.name);
  if (home.some((token) => pick.includes(token))) return 'home';
  if (away.some((token) => pick.includes(token))) return 'away';
  if (/^draw$|^x$|draw/i.test(leg.selection || '')) return 'draw';
  return null;
}

/* Market models: totals, both-teams-to-score, handicaps, double chance and
 * win-to-nil are all derivable from the goals in the form feed. Anything that
 * needs a half-time split or a streak sequence is named as unmodelled instead
 * of being waved away as "not 1X2". */

function poissonP(k, lambda) {
  let fact = 1;
  for (let i = 2; i <= k; i += 1) fact *= i;
  return (Math.exp(-lambda) * Math.pow(lambda, k)) / fact;
}

function scoreMatrix(homeLambda, awayLambda) {
  const limit = 10;
  const rows = [];
  let total = 0;
  for (let h = 0; h <= limit; h += 1) {
    for (let a = 0; a <= limit; a += 1) {
      const p = poissonP(h, homeLambda) * poissonP(a, awayLambda);
      rows.push({ h, a, p });
      total += p;
    }
  }
  return rows.map((row) => ({ ...row, p: row.p / (total || 1) }));
}

function goalProfile(form) {
  const rows = (form?.results || [])
    .map((row) => {
      const [gf, ga] = String(row.score || '')
        .split('-')
        .map(Number);
      return Number.isFinite(gf) && Number.isFinite(ga) ? { gf, ga } : null;
    })
    .filter(Boolean);
  if (rows.length < 3) return null;
  const mean = (key) => rows.reduce((sum, row) => sum + row[key], 0) / rows.length;
  return { scored: mean('gf'), conceded: mean('ga'), matches: rows.length };
}

function expectedGoals(context) {
  const home = goalProfile(context?.form?.home);
  const away = goalProfile(context?.form?.away);
  if (!home || !away) return null;
  const clamp = (value) => Math.min(4, Math.max(0.25, value));
  return {
    home: clamp((home.scored + away.conceded) / 2),
    away: clamp((away.scored + home.conceded) / 2),
    matches: Math.min(home.matches, away.matches),
  };
}

function lineNumber(text) {
  const match = String(text).match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
}

function overProbability(rows, line, side) {
  let over = 0;
  for (const row of rows) {
    const value = side === 'home' ? row.h : side === 'away' ? row.a : row.h + row.a;
    if (value > line) over += row.p;
    else if (value === line) over += row.p / 2;
  }
  return over;
}

function teamFromText(text, event) {
  const lower = String(text || '').toLowerCase();
  if (!event) return null;
  if (nameKeys(event.home.name).some((token) => lower.includes(token))) return 'home';
  if (nameKeys(event.away.name).some((token) => lower.includes(token))) return 'away';
  return null;
}

/** A model chance this far under the price is a strong dispute, not noise. */
const MODEL_DISPUTE_EDGE = -0.12;

export function marketModel(leg, event, context, consensus) {
  const market = String(leg.market || '').toLowerCase();
  const pick = String(leg.selection || '').toLowerCase();
  if (!market) return { reason: 'the book did not name this market' };

  if (/early goals/.test(market) || /minsnr=/i.test(String(leg.specifier || ''))) {
    return {
      reason:
        'it needs minute-level goal timing; a final score cannot establish whether the early-goal condition was met',
    };
  }
  if (/goal bounds/.test(market)) {
    return { reason: 'the exact settlement meaning of this goal range is not confirmed' };
  }

  if (/hal(?:f|ves)|1up|excluded|in a row|correct score|multi-?goal|player|shot|corner|card|booking/.test(market)) {
    const why = /hal(?:f|ves)/.test(market)
      ? /win (?:either|at least one of the) hal(?:f|ves)/.test(market)
        ? 'it needs to know whether the team outscored its opponent in either half'
        : /both halves/.test(market)
          ? 'it needs the goal count for each half separately'
          : 'it needs a half-time split, which these feeds do not publish'
      : /in a row/.test(market)
        ? 'it needs the order goals were scored in, not just the final score'
        : /excluded/.test(market)
          ? 'it excludes specific scorelines, which the goals model cannot price'
          : /1up/.test(market)
            ? 'it uses an early-payout rule that needs goal-timing data the feed does not carry'
            : 'the form feed has no data for that market type';
    return { reason: why };
  }

  const expected = expectedGoals(context);
  if (!expected) return { reason: 'neither side has three scored matches in the feed to build a goals model' };
  const rows = scoreMatrix(expected.home, expected.away);
  const p1 = consensus?.home ?? 0;
  const px = consensus?.draw ?? 0;
  const p2 = consensus?.away ?? 0;

  if (/double chance.*(?:over\/under|total goals)/.test(market)) {
    const combo = pick.match(/^(.+?)\s*&\s*(over|under)\s+(-?\d+(?:\.\d+)?)$/);
    if (!combo) return { reason: 'the combined double-chance outcome or total-goals line was not readable' };
    const result = combo[1].toLowerCase();
    const totalLine = Number(combo[3]);
    if (Number.isInteger(totalLine)) {
      return { reason: 'a whole-goal total can push or void, and its combined settlement is not confirmed' };
    }
    const hasHome = /home|1x|\b1\b|12/.test(result);
    const hasDraw = /draw|\bx\b|1x|x2/.test(result);
    const hasAway = /away|x2|\b2\b|12/.test(result);
    if (!hasHome && !hasDraw && !hasAway) return { reason: 'the double-chance outcomes were not readable' };
    const wantsOver = combo[2] === 'over';
    const probability = rows
      .filter((row) => {
        const resultWins = (hasHome && row.h > row.a) || (hasDraw && row.h === row.a) || (hasAway && row.a > row.h);
        const total = row.h + row.a;
        return resultWins && (wantsOver ? total > totalLine : total < totalLine);
      })
      .reduce((sum, row) => sum + row.p, 0);
    return { label: `${combo[1].trim()} & ${combo[2]} ${totalLine}`, probability };
  }

  if (/draw no bet/.test(market)) {
    if (!/home|away/.test(pick)) return { reason: 'the draw-no-bet side was not readable' };
    const chosen = pick.includes('home') ? p1 : p2;
    const total = p1 + p2;
    if (!total) return { reason: 'there is no 1X2 price to build draw-no-bet from' };
    return { label: 'Draw no bet', probability: chosen / total };
  }

  if (/double chance/.test(market)) {
    const hasHome = pick.includes('home');
    const hasAway = pick.includes('away');
    const hasDraw = pick.includes('draw');
    if (!consensus) return { reason: 'there is no 1X2 price to build double chance from' };
    const probability =
      hasHome && hasDraw ? p1 + px : hasAway && hasDraw ? p2 + px : hasHome && hasAway ? p1 + p2 : null;
    if (probability === null) return { reason: 'the double-chance side was not readable' };
    return { label: 'Double chance', probability };
  }

  if (/win to nil/.test(market)) {
    const side =
      teamFromText(market, event) || (pick.includes('home') ? 'home' : pick.includes('away') ? 'away' : null);
    if (!side) return { reason: 'the team in the win-to-nil market was not readable' };
    const won = rows
      .filter((row) => (side === 'home' ? row.h > 0 && row.a === 0 : row.a > 0 && row.h === 0))
      .reduce((sum, row) => sum + row.p, 0);
    const probability = /^no\b/.test(pick) ? 1 - won : won;
    return { label: `Win to nil (${side})`, probability };
  }

  if (/gg\/ng|both teams to score|draw or gg/.test(market)) {
    const btts = rows.filter((row) => row.h > 0 && row.a > 0).reduce((sum, row) => sum + row.p, 0);
    if (/draw or gg/.test(market)) {
      const either = rows
        .filter((row) => row.h === row.a || (row.h > 0 && row.a > 0))
        .reduce((sum, row) => sum + row.p, 0);
      return { label: 'Draw or both teams to score', probability: /^no\b/.test(pick) ? 1 - either : either };
    }
    return { label: 'Both teams to score', probability: /^(no|ng)\b/.test(pick) ? 1 - btts : btts };
  }

  if (/asian handicap|handicap/.test(market)) {
    const side = pick.includes('home') ? 'home' : pick.includes('away') ? 'away' : null;
    const line = lineNumber(pick);
    if (!side || line === null) return { reason: 'the handicap line or side was not readable' };
    const drawn = pick.includes('+') ? line : -Math.abs(line);
    let win = 0;
    let push = 0;
    for (const row of rows) {
      const adjusted = (side === 'home' ? row.h : row.a) + drawn - (side === 'home' ? row.a : row.h);
      if (adjusted > 0) win += row.p;
      else if (adjusted === 0) push += row.p;
    }
    return { label: `Asian handicap ${drawn > 0 ? '+' : ''}${drawn} (${side})`, probability: win + push / 2 };
  }

  if (/^(home|away)(?: team)?(?: to win)? or over/.test(market)) {
    const side = market.startsWith('home') ? 'home' : 'away';
    const line = lineNumber(market);
    if (line === null) return { reason: 'the goals line in that combined market was not readable' };
    const over = overProbability(rows, line, null);
    const wins = rows.filter((row) => (side === 'home' ? row.h > row.a : row.a > row.h));
    const win = wins.reduce((sum, row) => sum + row.p, 0);
    const both = wins.filter((row) => row.h + row.a > line).reduce((sum, row) => sum + row.p, 0);
    const affirmative = Math.min(1, win + over - both);
    const probability = /^(no|not)\b/.test(pick) ? 1 - affirmative : affirmative;
    const team = side === 'home' ? event?.home?.name : event?.away?.name;
    return { label: `${team || side} win or over ${line}`, probability };
  }

  if (/over\/under|total goals/.test(market)) {
    const line = lineNumber(pick);
    if (line === null) return { reason: 'the goals line was not readable' };
    const teamSide = teamFromText(market, event);
    const over = overProbability(rows, line, teamSide);
    const wantsOver = /over/.test(pick) && !/under/.test(pick);
    const wantsUnder = /under/.test(pick) && !/over/.test(pick);
    if (!wantsOver && !wantsUnder) return { reason: 'the over/under side was not readable' };
    const probability = wantsOver ? over : 1 - over;
    const teamName = teamSide === 'home' ? event?.home?.name : teamSide === 'away' ? event?.away?.name : null;
    return { label: `${teamName ? `${teamName} ` : ''}${wantsOver ? 'Over' : 'Under'} ${line}`, probability };
  }

  return { reason: 'this market type is not one the goals model can price' };
}

/** The book's 1X2 de-vig for a fixture, from its market tree or the feed. */
function resultConsensus(tree, event) {
  const result = (tree || []).find((market) => String(market.id) === '1' && !market.specifier);
  const fair = result ? marketFair(result) : null;
  if (fair) {
    const consensus = {};
    result.outcomes.forEach((row, index) => {
      const key = outcomeKey(row.desc);
      const side = ['home', '1'].includes(key)
        ? 'home'
        : ['draw', 'x'].includes(key)
          ? 'draw'
          : ['away', '2'].includes(key)
            ? 'away'
            : null;
      if (side) consensus[side] = fair[index];
    });
    if (['home', 'draw', 'away'].every((side) => Number.isFinite(consensus[side]))) return consensus;
  }
  const feed = event?.market?.consensus;
  return feed && ['home', 'draw', 'away'].every((side) => Number.isFinite(feed[side])) ? feed : null;
}

/** The goals-model read for one priced leg. The book price stays the main
 * number; this only says whether the model strongly disputes the pick. */
function goalModelRead(row, event, context, consensus) {
  const model = marketModel(
    { market: row.market, selection: row.pick, specifier: row.sportySelection?.specifier },
    event,
    context,
    consensus,
  );
  if (!model || !Number.isFinite(model.probability)) return { model: null, note: null, disputed: false };
  const price = Number(row.price);
  const edge = price > 1 ? model.probability * price - 1 : null;
  const disputed = edge !== null && edge < MODEL_DISPUTE_EDGE;
  const matches = expectedGoals(context)?.matches || 5;
  const chance = (model.probability * 100).toFixed(0);
  const note = !(price > 1)
    ? `Model gives ${chance}% for ${model.label} from ${matches} scored matches a side.`
    : edge < 0
      ? `Model gives ${chance}% for ${model.label} from ${matches} scored matches a side; ${price.toFixed(2)} needs ${((1 / price) * 100).toFixed(0)}%, so the price is short by ${Math.abs(edge * 100).toFixed(0)} points.`
      : `Model gives ${chance}% for ${model.label} from ${matches} scored matches a side; ${price.toFixed(2)} needs ${((1 / price) * 100).toFixed(0)}%.`;
  return {
    model: {
      label: model.label,
      probability: Number(model.probability.toFixed(4)),
      edge: edge === null ? null : Number(edge.toFixed(3)),
      disputed,
    },
    note,
    disputed,
  };
}

async function enrichLeg(events, leg) {
  const implied = leg.odds ? 1 / leg.odds : null;
  const base = {
    ...leg,
    implied,
    marketGuide: leg.marketGuide || marketGuideFor(leg.market, leg.bookGuide),
    flags: [],
    alternative: null,
    analysed: false,
  };
  const kickoffMs = leg.kickoff ? Date.parse(leg.kickoff) : NaN;
  if (Number.isFinite(kickoffMs) && kickoffMs <= Date.now()) {
    base.started = true;
    base.flags.push({
      level: 'caution',
      text: `Kicked off ${new Date(kickoffMs).toISOString().slice(11, 16)} UTC: this price is from before the match, and the code may no longer load this leg.`,
    });
  }
  if (!leg.home || !leg.away) return { ...base, read: 'No fixture detail was returned for this leg.' };

  if (!implied) {
    base.flags.push({ level: 'caution', text: 'No price was returned for this pick.' });
  } else if (implied < 0.4) {
    base.flags.push({
      level: 'avoid',
      text: `The book makes this a ${(implied * 100).toFixed(0)}% shot at ${leg.odds.toFixed(2)}; a long shot inside a multi.`,
    });
  } else if (implied < 0.6) {
    base.flags.push({
      level: 'caution',
      text: `Book implies ${(implied * 100).toFixed(0)}% at ${leg.odds.toFixed(2)} — closer to a coin flip than it looks.`,
    });
  } else if (leg.odds < 1.25) {
    base.flags.push({ level: 'caution', text: `Very short at ${leg.odds.toFixed(2)}: one miss wipes the whole slip.` });
  }

  // Exact id match: endsWith on the numeric part paired sr:match:123 with
  // sr:match:4123.
  const legEventId = leg.eventId ? String(leg.eventId).replace(/^sporty:/, '') : '';
  const event =
    events.find((row) => legEventId && String(row.id).replace(/^sporty:/, '') === legEventId) ||
    events.find((row) => teamScore(row.home.name, leg.home) >= 2 && teamScore(row.away.name, leg.away) >= 2) ||
    // Outside the priced feed: still research form and head-to-head from
    // ESPN where the competition is known there; only the price check is lost.
    (leg.home && leg.away && contextKeysFor({ leagueLabel: leg.country }).length
      ? {
          id: legEventId ? `sporty:${legEventId}` : null,
          name: `${leg.home} vs ${leg.away}`,
          home: { name: leg.home },
          away: { name: leg.away },
          league: null,
          leagueLabel: [leg.country, leg.league].filter(Boolean).join(' · '),
          hasDraw: true,
          market: null,
          outsideFeed: true,
        }
      : null);

  if (!event) {
    return { ...base, read: 'Fixture is outside the leagues this app prices, so only the book price is known.' };
  }

  const context = await fetchMatchContext(event).catch(() => null);
  const marketText = String(leg.market || '').toLowerCase();
  const readsAs1X2 =
    !/double chance|draw no bet|over\/under|total goals|handicap|to score|win to nil|gg\/ng|both teams|draw or|1up|hal(?:f|ves)|excluded|in a row|correct score|shots? over\/under/.test(
      marketText,
    );
  const side = readsAs1X2 ? pickSide(leg, event) : null;
  const flags = [];

  let model = null;
  if (!side) {
    model = marketModel(leg, event, context, event.market?.consensus || null);
    if (model.reason) {
      flags.push({
        level: 'caution',
        text: `No model for "${leg.market || 'this market'}": ${model.reason}. Only the book's price is known.`,
      });
    }
  }

  if (side && side !== 'draw') {
    const form = context?.form?.[side];
    if (form?.results?.length) {
      const losses = form.results.filter((row) => row.result === 'L').length;
      const wins = form.results.filter((row) => row.result === 'W').length;
      if (losses >= 4)
        flags.push({
          level: 'avoid',
          text: `${form.team} lost ${losses} of the last ${form.results.length} (${form.sequence}).`,
        });
      else if (losses >= 3)
        flags.push({
          level: 'caution',
          text: `${form.team} lost ${losses} of the last ${form.results.length} (${form.sequence}).`,
        });
      if (wins === 0)
        flags.push({ level: 'caution', text: `${form.team} have not won in their last ${form.results.length}.` });
    }
  }

  const meetings = context?.h2h?.meetings || [];
  const ownId = context?.ids?.[side];
  if (side && side !== 'draw' && meetings.length && ownId !== undefined && ownId !== null) {
    const record = context.h2h?.[side];
    if (record?.meetings) {
      const level = record.losses > record.wins ? 'caution' : 'good';
      flags.push({
        level,
        text: `${context.form?.[side]?.team || leg.selection} H2H in ${record.meetings} id-matched meeting(s): ${record.wins} win(s), ${record.draws} draw(s), ${record.losses} loss(es).`,
      });
    }
  }

  let alternative = null;
  if (event.market && side) {
    const fair = event.market.consensus[side];
    if (Number.isFinite(fair) && leg.odds) {
      const edge = leg.odds * fair - 1;
      if (edge < -0.08) {
        flags.push({
          level: 'caution',
          text: `${leg.odds.toFixed(2)} is short of the fair ${(1 / fair).toFixed(2)} (${(edge * 100).toFixed(1)}% at that price).`,
        });
      }
    }
    const sides = event.hasDraw ? ['home', 'draw', 'away'] : ['home', 'away'];
    const best = sides.slice().sort((a, b) => event.market.consensus[b] - event.market.consensus[a])[0];
    if (best && best !== side) {
      alternative = {
        side: best,
        name: best === 'home' ? event.home.name : best === 'draw' ? 'Draw' : event.away.name,
        price: event.market.best[best]?.price ?? null,
        fair: event.market.consensus[best],
      };
    }
  }

  if (!event.market && !event.outsideFeed)
    flags.push({ level: 'caution', text: 'No price in the feed for this fixture, so the base cannot be checked.' });
  if (event.outsideFeed && !context) {
    return {
      ...base,
      read: 'Fixture is outside the leagues this app prices and ESPN has no form for it, so only the book price is known.',
    };
  }

  let read = flags.length ? flags[0].text : 'Nothing in the feed contradicts this pick.';
  if (model && Number.isFinite(model.probability) && leg.odds) {
    const implied = 1 / leg.odds;
    const edge = model.probability * leg.odds - 1;
    const sentence =
      edge < 0
        ? `Model gives ${(model.probability * 100).toFixed(0)}% for ${model.label} from ${expectedGoals(context)?.matches || 5} scored matches a side; ${leg.odds.toFixed(2)} needs ${(implied * 100).toFixed(0)}%, so the price is short by ${Math.abs(edge * 100).toFixed(0)} points.`
        : `Model gives ${(model.probability * 100).toFixed(0)}% for ${model.label} from ${expectedGoals(context)?.matches || 5} scored matches a side; ${leg.odds.toFixed(2)} needs ${(implied * 100).toFixed(0)}%. One book cannot confirm that as value on its own.`;
    if (edge < MODEL_DISPUTE_EDGE) flags.push({ level: 'caution', text: sentence });
    else read = sentence;
  }

  return {
    ...base,
    analysed: true,
    side,
    model:
      model && Number.isFinite(model.probability)
        ? {
            label: model.label,
            probability: Number(model.probability.toFixed(4)),
            edge: leg.odds ? Number((model.probability * leg.odds - 1).toFixed(3)) : null,
          }
        : null,
    matchedEvent: event.name,
    form: context?.form || null,
    meetings: meetings.slice(0, 5),
    headToHeadRecord: side && side !== 'draw' ? context?.h2h?.[side] || null : null,
    corners: context?.corners || null,
    flags: base.started ? [base.flags[0], ...flags] : flags,
    alternative,
    read: base.started ? base.flags[0].text : flags.length ? flags[0].text : read,
  };
}

function legPayload(leg) {
  return {
    event: leg.event,
    league: leg.league,
    market: leg.market,
    selection: leg.selection,
    odds: leg.odds,
    bookGuide: leg.bookGuide || null,
    matchedEvent: leg.matchedEvent || null,
    form: leg.form
      ? {
          home: { team: leg.form.home.team, sequence: leg.form.home.sequence },
          away: { team: leg.form.away.team, sequence: leg.form.away.sequence },
        }
      : null,
    headToHead: leg.meetings || null,
    headToHeadRecord: leg.headToHeadRecord || null,
    corners: leg.corners ? { home: leg.corners.home.average, away: leg.corners.away.average } : null,
    model: leg.model ? `${leg.model.label}: ${(leg.model.probability * 100).toFixed(0)}% by the goals model` : null,
    impliedProbability: leg.implied
      ? Number((leg.implied * 100).toFixed(1))
      : leg.odds
        ? Number((100 / leg.odds).toFixed(1))
        : null,
    research: leg.analysed
      ? 'priced, plus feed research where the fixture is in a priced league'
      : leg.skipped
        ? `price only — ${leg.skipped}`
        : 'price only — no feed research for this fixture',
    marketGuide: leg.marketGuide || marketGuideFor(leg.market),
    flags: leg.flags.map((flag) => flag.text),
    alternative: leg.alternative,
  };
}

async function handleSlip(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }

  const code = extractBookingCode(body.code || body.input).slice(0, 24);
  if (!code) return json({ error: 'Paste a booking code' }, 400);
  if (!CODE_SHAPE.test(code)) return json({ error: 'That does not look like a booking code' }, 400);
  let resolved;
  try {
    resolved = await resolveSportyCode(code);
  } catch (error) {
    logError('Booking code lookup failed:', error);
    return json(
      {
        kind: 'slip',
        code,
        resolved: false,
        message:
          'The bookmaker slip reader is unavailable right now. Verify the code or paste the match names and picks into Ask.',
      },
      502,
    );
  }

  if (!resolved.ok) {
    return json({
      kind: 'slip',
      code,
      resolved: false,
      book: null,
      message: `The SportyBet reader could not resolve ${code}. Verify the code or paste the match names and picks into Ask. Bet9ja, BetKing, GokaBet and 1xBet codes do not have a supported reader.`,
    });
  }

  const legs = resolved.legs.slice(0, 40);
  const startedAt = Date.now();
  const pool = (
    await Promise.all(SLIP_RESEARCH_LEAGUES.map((key) => loadEventsCached(env, key).catch(() => ({ events: [] }))))
  ).flatMap((row) => row.events || []);

  const feedMs = Date.now() - startedAt;
  const analysed = await mapLimit(legs.slice(0, 40), 6, async (leg) => {
    try {
      return await enrichLeg(pool, leg);
    } catch (error) {
      return {
        ...leg,
        flags: [],
        analysed: false,
        skipped: String(error?.message || error || 'enrichment failed').slice(0, 120),
      };
    }
  });
  const enrichMs = Date.now() - startedAt - feedMs;
  const rest = legs.slice(40).map((leg) => ({
    ...leg,
    flags: [],
    analysed: false,
    skipped: 'outside the 40-leg research budget',
    read: 'Not analysed in depth — the slip has more legs than one pass can research.',
  }));
  const all = [...analysed, ...rest];

  const candidates = analysed
    .filter((leg) => leg.alternative && Number.isFinite(leg.alternative.fair))
    .sort((a, b) => b.alternative.fair - a.alternative.fair)
    .slice(0, 3)
    .map((leg) => ({
      event: leg.matchedEvent,
      name: leg.alternative.name,
      price: leg.alternative.price,
      fair: leg.alternative.fair,
    }));

  // What the slip is actually made of, so the read can name a repeated market
  // instead of describing forty legs one by one.
  const marketCounts = new Map();
  const pickCounts = new Map();
  for (const leg of all) {
    const market = leg.marketGuide?.label || leg.market || 'unknown market';
    marketCounts.set(market, (marketCounts.get(market) || 0) + 1);
    const pick = `${market} · ${leg.selection || 'pick'}`;
    pickCounts.set(pick, (pickCounts.get(pick) || 0) + 1);
  }
  const structure = {
    markets: [...marketCounts].map(([market, count]) => ({
      market,
      legs: count,
      researchedLegs: all.filter((leg) => leg.analysed && (leg.marketGuide?.label || leg.market) === market).length,
      guide: marketGuideFor(market),
    })),
    repeatedPicks: [...pickCounts].filter(([, count]) => count > 1).map(([pick, count]) => ({ pick, legs: count })),
    impliedWinChance: resolved.combined ? Number((100 / resolved.combined).toFixed(3)) : null,
  };

  const beforeAi = Date.now();
  let ai = null;
  let aiError = null;
  if (aiConfigured(env)) {
    try {
      ai = readAiJson(
        await aiCall(
          env,
          CODE_SYSTEM,
          JSON.stringify(
            {
              book: 'SportyBet',
              code,
              legs: legs.length,
              combined: resolved.combined,
              analysedCount: analysed.length,
              structure,
              selections: all.map(legPayload),
              strongestAlternatives: candidates,
            },
            null,
            2,
          ),
        ),
      );
    } catch (error) {
      logError('Booking code analysis failed:', error);
      aiError = 'AI analysis is unavailable right now.';
    }
  }

  const avoid = analysed.filter((leg) => leg.flags.some((flag) => flag.level === 'avoid')).map((leg) => leg.event);
  const caution = analysed.filter((leg) => leg.flags.some((flag) => flag.level === 'caution')).map((leg) => leg.event);

  return json({
    kind: 'slip',
    code,
    book: 'SportyBet',
    resolved: true,
    combined: resolved.combined,
    stake: resolved.stake,
    potential: resolved.potential,
    legs: all,
    timing: { feed: feedMs, enrich: enrichMs, ai: Date.now() - beforeAi, total: Date.now() - startedAt },
    analysedCount: analysed.filter((leg) => leg.analysed).length,
    structure,
    skipped: all.filter((leg) => leg.skipped).map((leg) => ({ event: leg.event || null, reason: leg.skipped })),
    avoid,
    caution,
    best: candidates[0] || null,
    ai,
    aiError,
  });
}

/* ------------------------------------------------------- Bet9ja slip reader */

// Bet9ja exposes no documented JSON API, but its coupon host answers a booking
// code with the same selections the client renders. What comes back is a price
// and a market name only, so a converted Bet9ja leg has no research behind it.
const BET9JA_COUPON = 'https://coupon.bet9ja.com/desktop/feapi/CouponAjax/GetBookABetCoupon';
const BET9JA_HEADERS = {
  accept: 'application/json, text/plain, */*',
  referer: 'https://sports.bet9ja.com/',
  origin: 'https://sports.bet9ja.com',
  'user-agent': SPORTYBET_HEADERS['user-agent'],
};

const BET9JA_BLOCKED = 'Bet9ja does not let this site open its codes right now';

async function resolveBet9jaCode(code) {
  const res = await fetchWithTimeout(`${BET9JA_COUPON}?couponCode=${encodeURIComponent(code)}`, {
    headers: BET9JA_HEADERS,
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 403) return { ok: false, blocked: true, message: BET9JA_BLOCKED };
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload) return { ok: false, message: `Bet9ja returned ${res.status}` };
  if (payload.R !== 'OK') {
    return {
      ok: false,
      message:
        payload?.D?.ERROR_MESSAGE ||
        'Bet9ja no longer has that booking code. It deletes a code once its games are over, so check the spelling or ask for a new one.',
    };
  }

  const rows = payload?.D?.O || {};
  const legs = Object.entries(rows)
    .map(([key, row]) => {
      const [home, away] = String(row.E_NAME || '').split(' - ');
      const marketKey = key.split('$')[1] || '';
      const line = Number((marketKey.match(/@([0-9.]+)/) || [])[1]);
      return {
        book: 'Bet9ja',
        eventId: String(row.E_ID || ''),
        event: home && away ? `${home} vs ${away}` : String(row.E_NAME || ''),
        home: home || null,
        away: away || null,
        league: row.GN || null,
        kickoff: row.STARTDATEUTC || null,
        market: row.M_NAME || marketKey || null,
        selection: String(row.SGN || '').trim() || null,
        odds: Number(row.V) || null,
        line: Number.isFinite(line) ? line : null,
        sportId: Number(row.SPORT_ID) || null,
        sourceSelection: null,
      };
    })
    .filter((leg) => leg.event && leg.market);

  if (!legs.length) return { ok: false, message: 'That Bet9ja code resolved without readable selections.' };
  const combined = legs.reduce((total, leg) => total * (leg.odds || 1), 1);
  return {
    ok: true,
    book: 'Bet9ja',
    legs,
    combined: Number(combined.toFixed(4)),
    stake: payload?.D?.STAKE ?? null,
    potential: null,
  };
}

/* ------------------------------------- Bet9ja leg -> real SportyBet selection */

const sportySearchCache = new Map();

const TEAM_TOKEN_ALIASES = { utd: 'united', fc: '', cf: '', afc: '', sc: '', ac: '', cd: '', club: '', calcio: '' };

function sportyTeamKey(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Club tokens with nicknames expanded and age grades held separately. */
function teamTokens(name) {
  const all = sportyTeamKey(name)
    .split(' ')
    .filter(Boolean)
    .map((token) => (token in TEAM_TOKEN_ALIASES ? TEAM_TOKEN_ALIASES[token] : token))
    .filter(Boolean);
  return {
    base: all.filter((token) => !/^u\d+$/.test(token)),
    age: all.find((token) => /^u\d+$/.test(token)) || null,
  };
}

/** How strongly two team names agree, from 0 (nothing) to 4 (same side). */
function teamMatchScore(a, b) {
  if (!a.base.length || !b.base.length) return 0;
  let hits = 0;
  for (const token of a.base) {
    if (
      b.base.some(
        (other) =>
          other === token ||
          (token.length > 3 && other.startsWith(token)) ||
          (other.length > 3 && token.startsWith(other)),
      )
    ) {
      hits += 1;
    }
  }
  let score = (hits / Math.min(a.base.length, b.base.length)) * 3;
  if (a.age && b.age) score += a.age === b.age ? 1 : -2;
  return score;
}

/** Soccer fixtures SportyBet is currently listing, paged once and cached. */
/** SportyBet's own search, so a lookup never depends on paging the whole card. */
async function searchSportyFixtures(term) {
  const clean = String(term || '').trim();
  const cacheKey = sportyTeamKey(clean);
  if (!cacheKey) return [];
  const cached = sportySearchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.events;

  const url = new URL(`${SPORTYBET_BASE}/search`);
  url.searchParams.set('q', clean);
  url.searchParams.set('productId', '3');
  url.searchParams.set('pageSize', '10');
  url.searchParams.set('pageNum', '1');
  url.searchParams.set('sportId', 'sr:sport:1');
  url.searchParams.set('marketId', '1');
  url.searchParams.set('option', '1');

  // A failed search is an error and never "no match", so it is not remembered.
  const res = await fetchWithTimeout(url.toString(), {
    headers: SPORTYBET_HEADERS,
    signal: AbortSignal.timeout(12_000),
  });
  const payload = await res.json().catch(() => null);
  if (isRateLimited(payload)) throw new SportyLimitError();
  if (!res.ok || !payload) throw new Error(`SportyBet search ${res.status}`);
  const events = [];
  for (const group of payload.data?.results || []) {
    for (const match of group?.matches?.upcoming || []) {
      if (!match?.eventId) continue;
      events.push({
        id: String(match.eventId),
        home: match.homeTeamName || '',
        away: match.awayTeamName || '',
        start: Number(match.estimateStartTime) || null,
        league: match.sport?.category?.tournament?.name || null,
        tournamentId: match.sport?.category?.tournament?.id || null,
      });
    }
  }
  if (sportySearchCache.size > 500) sportySearchCache.clear();
  sportySearchCache.set(cacheKey, { at: Date.now(), events });
  return events;
}

/** Fixtures on the shared match list, when a copy is already saved. */
async function listedFixtures(env) {
  if (!storeFromEnv(env)) return [];
  const list = await sportyList(env, 'football').catch(() => null);
  return (list?.raws || []).map((raw) => ({
    id: String(raw.eventId),
    home: raw.homeTeamName || '',
    away: raw.awayTeamName || '',
    start: Number(raw.estimateStartTime) || null,
    league: raw.sport?.category?.tournament?.name || null,
    tournamentId: raw.sport?.category?.tournament?.id || null,
  }));
}

/** The list holds hundreds of matches, so only ones at the same kickoff count. */
function findListedFixture(leg, listed) {
  const kickoff = Date.parse(leg.kickoff || '');
  if (!Number.isFinite(kickoff)) {
    // With no date to go by, both names have to agree in full, on one match only.
    const [home, away] = [teamTokens(leg.home), teamTokens(leg.away)];
    const same = listed.filter(
      (event) => sameTokens(home, teamTokens(event.home)) && sameTokens(away, teamTokens(event.away)),
    );
    return same.length === 1 ? same[0] : null;
  }
  return matchSportyFixture(
    listed.filter((event) => event.start && Math.abs(event.start - kickoff) <= 10 * 60_000),
    leg,
  );
}

async function findSportyFixture(leg) {
  const cleaned = (name) => {
    const tokens = teamTokens(name);
    return [...tokens.base, tokens.age].filter(Boolean).join(' ');
  };
  const queries = [...new Set([cleaned(leg.home), cleaned(leg.away)].filter(Boolean))];
  const results = await Promise.all(queries.map((term) => searchSportyFixtures(term)));
  return matchSportyFixture(results.flat(), leg);
}

function matchSportyFixture(events, leg) {
  const homeTokens = teamTokens(leg.home);
  const awayTokens = teamTokens(leg.away);
  if (!homeTokens.base.length || !awayTokens.base.length) return null;
  const kickoff = leg.kickoff ? Date.parse(leg.kickoff) : NaN;
  let best = null;
  let bestScore = 0;
  for (const event of events) {
    const eventHome = teamTokens(event.home);
    const eventAway = teamTokens(event.away);
    if (!eventHome.base.length || !eventAway.base.length) continue;
    let score = teamMatchScore(homeTokens, eventHome) + teamMatchScore(awayTokens, eventAway);
    if (Number.isFinite(kickoff) && event.start) {
      score += Math.abs(kickoff - event.start) < 36 * 3600_000 ? 1 : -2;
    }
    if (score > bestScore) {
      bestScore = score;
      best = event;
    }
  }
  if (bestScore >= 4.5) return best;
  // One side agrees fully at the same kickoff, and the other is the same name
  // written differently: initials ("QPR") or one letter out ("Arbil", "Erbil").
  return (
    events.find((event) => {
      if (!Number.isFinite(kickoff) || !event.start || Math.abs(kickoff - event.start) > 10 * 60_000) return false;
      const eventHome = teamTokens(event.home);
      const eventAway = teamTokens(event.away);
      return (
        (sameTokens(homeTokens, eventHome) && nearName(awayTokens, eventAway)) ||
        (sameTokens(awayTokens, eventAway) && nearName(homeTokens, eventHome))
      );
    }) || null
  );
}

/** One name holds every word of the other, at the same age level. */
function sameTokens(a, b) {
  const [short, long] = a.base.length <= b.base.length ? [a.base, b.base] : [b.base, a.base];
  return short.length > 0 && (a.age || '') === (b.age || '') && short.every((token) => long.includes(token));
}

function nearName(a, b) {
  if (!a.base.length || !b.base.length || (a.age || '') !== (b.age || '')) return false;
  const initials = (tokens) => tokens.map((token) => token[0]).join('');
  if (a.base.length === 1 && b.base.length > 2 && a.base[0] === initials(b.base)) return true;
  if (b.base.length === 1 && a.base.length > 2 && b.base[0] === initials(a.base)) return true;
  const [left, right] = [a.base.join(' '), b.base.join(' ')];
  if (Math.min(left.length, right.length) < 5 || Math.abs(left.length - right.length) > 1) return false;
  // At most one letter added, dropped or changed.
  let start = 0;
  while (start < left.length && left[start] === right[start]) start += 1;
  let end = 0;
  while (
    end < Math.min(left.length, right.length) - start &&
    left[left.length - 1 - end] === right[right.length - 1 - end]
  ) {
    end += 1;
  }
  return Math.max(left.length, right.length) - start - end <= 1;
}

function isPeriodMarket(label) {
  return /\b(1st|first|2nd|second)\s*half\b|\bhalf[- ]time\b|\bht\b/i.test(String(label || ''));
}

/** The same selection on SportyBet's tree, by line where a line exists. */
/** The SportyBet fixture a leg is about: { leg, event }, or the leg with the
 * reason there is none. */
async function findLegFixture(leg, listed = []) {
  if (leg.sportId && leg.sportId !== 1) {
    return {
      leg: { ...leg, sourceSelection: null, mapReason: 'Only football legs can be carried to SportyBet here.' },
    };
  }
  let event;
  try {
    event = findListedFixture(leg, listed) || (await findSportyFixture(leg));
  } catch (error) {
    logError('SportyBet fixture search failed:', error);
    return {
      leg: { ...leg, sourceSelection: null, mapReason: `${listErrorText(error)} This game was not looked up.` },
    };
  }
  if (!event) {
    const kickoff = leg.kickoff ? Date.parse(leg.kickoff) : NaN;
    const started = Number.isFinite(kickoff) && kickoff < Date.now();
    return {
      leg: {
        ...leg,
        sourceSelection: null,
        mapReason: started
          ? `"${leg.event}" has already kicked off, so SportyBet no longer lists it — a booking code cannot include a started match.`
          : `No SportyBet fixture matched "${leg.event}" — it may not be listed there, or the names differ too far.`,
      },
    };
  }
  return { leg, event };
}

/** Finds the leg's pick on its fixture. `tree` is undefined when SportyBet was
 * too busy to send it, and null when it has none. */
function mapLegPick(leg, event, tree) {
  const fixture = `${event.home} v ${event.away}`;
  if (!tree) {
    return {
      ...leg,
      sourceSelection: null,
      mappedEvent: fixture,
      mappedEventId: event.id,
      mapReason:
        tree === undefined
          ? `${listErrorText({ limited: true })} SportyBet lists ${fixture}, but its prices were not read.`
          : `SportyBet lists ${fixture} but returned no market tree for it.`,
    };
  }
  const hit = matchPick(leg, tree);
  const agrees = hit.outcome && pricesAgree(leg.odds, hit.outcome.odds);
  if (!agrees) {
    const missing = `SportyBet lists ${fixture} but does not price ${leg.market || 'this market'}${leg.line != null ? ` ${leg.line}` : ''} · ${leg.selection || 'this pick'}.`;
    const priceGap =
      hit.outcome &&
      `The closest bet on SportyBet (${hit.market.desc}: ${hit.outcome.desc}) pays ${hit.outcome.odds}, too far from ${leg.odds} to be the same one.`;
    return {
      ...leg,
      sourceSelection: null,
      mappedEvent: fixture,
      // Kept so the fixture's market tree can still price a replacement for
      // this leg; without it a swap has nothing to search.
      mappedEventId: event.id,
      mapReason: priceGap || hit.reason || missing,
      // Nothing can be called close to a bet that was not understood.
      unknownBet: Boolean(hit.reason),
    };
  }
  return {
    ...leg,
    mappedEvent: fixture,
    kickoff: event.start ? new Date(event.start).toISOString() : leg.kickoff,
    sourceSelection: {
      eventId: event.id,
      marketId: hit.market.id,
      outcomeId: hit.outcome.id,
      specifier: hit.market.specifier ?? null,
    },
    converted: {
      market: hit.market.desc,
      selection: hit.outcome.desc,
      odds: hit.outcome.odds,
    },
  };
}

async function handleCodeConvert(request, env = {}) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  // ?format=json returns the structured envelope on its own, so a caller can
  // reason over fields; without it the app's response keeps its shape.
  const wantsEnvelope = new URL(request.url).searchParams.get('format') === 'json';
  let body;
  try {
    body = await readBody(request, MAX_SLIP_BODY);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }

  // Picks read from a screenshot come as they are, in place of a code.
  const fromPicture = Array.isArray(body.legs) ? pictureLegs(body.legs) : null;
  if (fromPicture && !fromPicture.length) return json({ error: 'No picks were read from that picture.' }, 400);
  if (fromPicture?.length > MAX_SHARE_SELECTIONS) {
    return json({ error: `One SportyBet code holds ${MAX_SHARE_SELECTIONS} games.` }, 400);
  }
  const code = fromPicture ? null : extractBookingCode(body.code);
  const target = String(body.target || '').toLowerCase();
  if (!fromPicture && (!code || !CODE_SHAPE.test(code)))
    return json({ error: 'Paste a valid booking code or SportyBet slip link.' }, 400);
  if (target !== 'sportybet') {
    return json(
      {
        error: `${target || 'That bookmaker'} cannot receive a native code here. SportyBet is the only supported destination; Bet9ja, BetKing, GokaBet and 1xBet are not yet integrated.`,
      },
      400,
    );
  }

  // Try the book the caller named first, then the other reader. Both are read
  // only, so guessing the source costs a lookup, never a wrong slip.
  const requestedSource = String(body.from || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const readers =
    requestedSource === 'bet9ja'
      ? [
          ['Bet9ja', resolveBet9jaCode],
          ['SportyBet', resolveSportyCode],
        ]
      : [
          ['SportyBet', resolveSportyCode],
          ['Bet9ja', resolveBet9jaCode],
        ];
  let resolved = fromPicture && { ok: true, legs: fromPicture };
  let sourceBook = fromPicture ? 'Your screenshot' : null;
  const readerErrors = [];
  for (const [book, reader] of fromPicture ? [] : readers) {
    try {
      const attempt = await reader(code);
      if (attempt.ok) {
        resolved = attempt;
        sourceBook = book;
        break;
      }
      readerErrors.push(`${book}: ${String(attempt.message || 'not readable').replace(/\.+$/, '')}`);
    } catch (error) {
      logError(`${book} conversion source lookup failed:`, error);
      readerErrors.push(`${book}: unreachable`);
    }
  }
  if (!resolved) {
    // An invalid SportyBet code that Bet9ja will not open is most likely Bet9ja's.
    if (
      readerErrors.some((error) => error.includes(BET9JA_BLOCKED)) &&
      !readerErrors.some((error) => /unreachable|limiting/.test(error))
    ) {
      return json(
        {
          error: `${BET9JA_BLOCKED}. Open ${code} on Bet9ja, screenshot every game, then add the screenshots here to convert it.`,
        },
        400,
      );
    }
    return json(
      {
        error: `This code could not be read as a SportyBet or Bet9ja slip. ${readerErrors.join('; ')}. BetKing, GokaBet and 1xBet readers are not integrated.`,
      },
      400,
    );
  }

  // A swap re-runs this same endpoint with the alternative the user picked, so
  // the leg survives the conversion instead of being dropped.
  const swaps = Array.isArray(body.swaps) ? body.swaps : [];
  let legs = resolved.legs.map((leg, index) => {
    const swap = swaps.find((row) => Number(row?.index) === index && row?.marketId && row?.outcomeId);
    if (!swap) return { ...leg, index };
    return {
      ...leg,
      index,
      swapped: true,
      market: swap.market ? String(swap.market) : leg.market,
      selection: swap.selection ? String(swap.selection) : leg.selection,
      odds: Number(swap.odds) > 1 ? Number(swap.odds) : leg.odds,
      sourceSelection: {
        eventId: String(swap.eventId || leg.sourceSelection?.eventId || ''),
        marketId: String(swap.marketId),
        outcomeId: String(swap.outcomeId),
        specifier: swap.specifier ?? null,
      },
      converted: {
        market: swap.market ? String(swap.market) : leg.market,
        selection: swap.selection ? String(swap.selection) : leg.selection,
        odds: Number(swap.odds) > 1 ? Number(swap.odds) : leg.odds,
      },
    };
  });

  // A Bet9ja leg arrives with no native selection IDs, so each one is matched
  // to a real SportyBet fixture and market. Whatever maps is carried forward;
  // the rest keep a per-leg reason instead of failing the whole slip.
  let trees = new Map();
  if (sourceBook !== 'SportyBet') {
    // A swapped leg already carries a real SportyBet selection; mapping it again
    // would only rediscover that its original market is not priced there.
    // The saved match list answers most legs without a search each.
    const listed = await listedFixtures(env);
    const found = await mapLimit(legs, 4, (leg) => (leg.swapped ? { leg } : findLegFixture(leg, listed)));
    const events = new Map(found.filter((row) => row.event).map((row) => [row.event.id, row.event]));
    ({ trees } = await readTrees(
      env,
      [...events.values()].map((event) => ({
        eventId: event.id,
        sportId: 'sr:sport:1',
        tournamentId: event.tournamentId,
      })),
      { markets: PICK_MARKETS },
    ));
    legs = found.map(({ leg, event }) => (event ? mapLegPick(leg, event, trees.get(event.id)) : leg));
  }

  const complete = (leg) =>
    Boolean(leg.sourceSelection?.eventId && leg.sourceSelection?.marketId && leg.sourceSelection?.outcomeId);
  const carried = legs.filter(complete);
  const blocked = legs.filter((leg) => !complete(leg));

  // One market tree per fixture that needs a replacement, fetched once and
  // shared: a leg can lose its place before the code exists (nothing mapped) or
  // after it (the book suspended the price at mint time).
  const loadTrees = async (targets) => {
    const eventIds = [
      ...new Set(targets.map((leg) => leg.sourceSelection?.eventId || leg.mappedEventId).filter(Boolean)),
    ]
      .filter((eventId) => !trees.has(eventId))
      .slice(0, 12);
    await mapLimit(eventIds, 4, async (eventId) => {
      try {
        trees.set(eventId, await sportyEventTree(eventId));
      } catch {
        trees.set(eventId, null);
      }
    });
  };
  const alternativesFor = (leg) => {
    if (leg.unknownBet) return [];
    const eventId = leg.sourceSelection?.eventId || leg.mappedEventId || null;
    const tree = eventId ? trees.get(eventId) : null;
    // A full-match pick must not be offered a half-time replacement.
    const usable = Array.isArray(tree)
      ? tree.filter((row) => isPeriodMarket(leg.market) || !isPeriodMarket(row.desc))
      : tree;
    try {
      return closestSelections(
        {
          marketId: leg.sourceSelection?.marketId || null,
          market: leg.market,
          selection: leg.selection,
          // The coupon key carries the line ("S_HOU@3.5"), while the selection
          // text is only "Home Under", so without this a 3.5 pick looks like
          // every other combo on the fixture.
          line: leg.line,
          odds: leg.odds,
        },
        usable,
      );
    } catch {
      return [];
    }
  };
  const skipEntry = (leg, reason, alternatives) => ({
    index: leg.index,
    eventId: leg.sourceSelection?.eventId || leg.mappedEventId || null,
    event: leg.event || null,
    market: leg.market || null,
    selection: leg.selection || null,
    odds: leg.odds ?? null,
    reason,
    alternatives,
  });

  let skipped = [];
  if (blocked.length) {
    await loadTrees(blocked);
    skipped = blocked.map((leg) => {
      const alternatives = alternativesFor(leg);
      return skipEntry(
        leg,
        leg.mapReason ||
          (alternatives.length
            ? 'Not available as it stands. Swap it for a real price on the same fixture.'
            : 'Not available, and no comparable market is priced for that fixture, so it has to be left out.'),
        alternatives,
      );
    });
  }

  // SportyBet can accept a code and still refuse individual outcomes, because a
  // price moved or was suspended between reading it and minting it. Those legs
  // are dropped and priced for a swap, and the reduced code is tried again,
  // rather than losing the whole conversion.
  let inCode = carried;
  let bookingCode = null;
  let mintError = null;
  for (let round = 0; round < 4 && inCode.length; round += 1) {
    try {
      bookingCode = await createSportyBetBookingCode(inCode.map((leg) => leg.sourceSelection));
      mintError = null;
      break;
    } catch (error) {
      mintError = error;
      const rejected = Array.isArray(error?.rejectedIndexes) ? error.rejectedIndexes : [];
      // Nothing identifiable to remove, so there is no smaller slip to rebuild
      // and the original failure stands. A refusal of every outcome is still
      // worth reporting leg by leg, so it takes the same path as a partial one.
      if (!rejected.length) break;
      const bounced = rejected.map((index) => inCode[index]).filter(Boolean);
      if (!bounced.length) break;
      await loadTrees(bounced);
      for (const leg of bounced) {
        // The refused price is not an alternative to itself.
        const refused = leg.sourceSelection ? `${leg.sourceSelection.marketId}:${leg.sourceSelection.outcomeId}` : null;
        const alternatives = alternativesFor(leg).filter(
          (alternative) => `${alternative.marketId}:${alternative.outcomeId}` !== refused,
        );
        leg.skipReason = alternatives.length
          ? 'SportyBet listed this outcome but refused it when the code was created (the price was probably suspended). Here are the closest prices still on that fixture.'
          : 'SportyBet listed this outcome but refused it when the code was created (the price was probably suspended), and nothing comparable is priced on that fixture.';
        skipped.push(skipEntry(leg, leg.skipReason, alternatives));
      }
      const bouncedIndexes = new Set(bounced.map((leg) => leg.index));
      inCode = inCode.filter((leg) => !bouncedIndexes.has(leg.index));
    }
  }

  // One row per leg, carried or not, so a caller can see exactly what moved
  // and exactly why anything did not.
  const inCodeIndexes = new Set(inCode.map((leg) => leg.index));
  const perLeg = legs.map((leg) => {
    const carriedLeg = inCodeIndexes.has(leg.index);
    return {
      index: leg.index,
      event: leg.event || null,
      mappedEvent: leg.mappedEvent || null,
      market: leg.market || null,
      selection: leg.selection || null,
      odds: leg.odds ?? null,
      status: carriedLeg ? 'carried' : 'skipped',
      carriedAs: carriedLeg
        ? {
            market: leg.converted?.market || leg.market || null,
            selection: leg.converted?.selection || leg.selection || null,
            odds: leg.converted?.odds ?? leg.odds ?? null,
          }
        : null,
      reason: carriedLeg
        ? leg.converted
          ? 'Matched to the same market and pick on SportyBet.'
          : 'Carried with its native selection IDs.'
        : leg.skipReason || leg.mapReason || 'No SportyBet equivalent was found for this leg.',
    };
  });

  // The same conversion, decoded into betting options rather than prose. It is
  // additive: the UI reads bookingCode/perLeg as before.
  const envelope = conversionEnvelope({
    sourceBook,
    code,
    legs,
    perLeg,
    skipped,
    bookingCode,
    reviewedAt: new Date().toISOString(),
  });

  if (!carried.length) {
    if (wantsEnvelope) return json(envelope, 422);
    return json(
      {
        error: 'None of the legs in this code could be carried to SportyBet, so no code was created.',
        sourceCode: code,
        sourceBook,
        targetBook: 'SportyBet',
        partial: true,
        skipped,
        perLeg,
        envelope,
      },
      422,
    );
  }
  if (carried.length > MAX_SHARE_SELECTIONS || inCode.length > MAX_SHARE_SELECTIONS) {
    if (wantsEnvelope) return json(envelope, 422);
    return json(
      {
        error: `This slip exceeds the ${MAX_SHARE_SELECTIONS}-selection SportyBet share-code limit. Trim it before rebuilding.`,
        envelope,
      },
      422,
    );
  }

  if (!bookingCode) {
    logError('SportyBet conversion failed:', mintError);
    if (wantsEnvelope) return json(envelope, 422);
    return json(
      {
        error: String(mintError?.message || 'SportyBet could not create the converted code.'),
        sourceCode: code,
        sourceBook,
        targetBook: 'SportyBet',
        partial: true,
        skipped,
        perLeg,
        envelope,
      },
      422,
    );
  }

  // What the new code pays, so SportyBet's prices and not the other bookmaker's.
  const paid = (leg) => leg.converted?.odds ?? leg.odds ?? null;
  const combined = inCode.reduce((total, leg) => total * (paid(leg) || 1), 1);
  const payload = {
    sourceBook,
    targetBook: 'SportyBet',
    sourceCode: code,
    bookingCode,
    combined: Number(combined.toFixed(4)),
    legs: inCode.length,
    legsList: inCode.map((leg) => ({
      event: leg.event || null,
      market: leg.market || null,
      selection: leg.selection || null,
      odds: paid(leg),
    })),
    partial: skipped.length > 0,
    skipped,
    perLeg,
    note: skipped.length
      ? `${skipped.length} of ${legs.length} leg(s) could not carry over and are not in this code. Swap or drop them, then rebuild. Prices may have changed; check the destination slip before placing a bet.`
      : 'This reloads the same selections as a native SportyBet code. Prices may have changed; check the destination slip before placing a bet.',
    envelope,
  };
  return wantsEnvelope ? json(envelope) : json(payload);
}

async function handleCombine(request) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }

  const rawCodes = Array.isArray(body.codes)
    ? body.codes.map((value) => String(value || '').trim()).filter(Boolean)
    : [];
  const codes = [...new Set(rawCodes.map(extractBookingCode))];
  if (codes.some((code) => !CODE_SHAPE.test(code))) {
    return json(
      { error: 'One or more entries is not a valid SportyBet code or share link. Nothing was combined.' },
      400,
    );
  }
  if (codes.length < 2) return json({ error: 'Paste at least two valid SportyBet codes or share links.' }, 400);
  if (codes.length > 8) return json({ error: 'Combine up to 8 codes at a time.' }, 400);

  let resolved;
  try {
    resolved = await Promise.all(codes.map((code) => resolveSportyCode(code)));
  } catch (error) {
    logError('Slip combination source lookup failed:', error);
    return json({ error: 'Could not read every source code. Only SportyBet codes are supported for combining.' }, 502);
  }
  const failed = resolved.findIndex((row) => !row.ok);
  if (failed >= 0) {
    return json({ error: `Could not read ${codes[failed]} as a SportyBet code. No combined slip was created.` }, 400);
  }

  const now = Date.now();
  const seen = new Set();
  const duplicates = [];
  const started = [];
  const eligible = [];
  for (const [index, result] of resolved.entries()) {
    for (const leg of result.legs) {
      const selection = leg.sourceSelection;
      if (!selection.eventId || !selection.marketId || !selection.outcomeId) {
        return json(
          { error: `A leg in ${codes[index]} is missing its native selection IDs. No combined slip was created.` },
          422,
        );
      }
      const signature = [selection.eventId, selection.marketId, selection.outcomeId, selection.specifier ?? ''].join(
        '|',
      );
      if (seen.has(signature)) {
        duplicates.push(leg.event || 'Duplicate selection');
        continue;
      }
      seen.add(signature);
      if (leg.kickoff && Date.parse(leg.kickoff) <= now) {
        started.push(leg.event || 'Started event');
        continue;
      }
      eligible.push({ leg, selection });
    }
  }

  if (!eligible.length)
    return json({ error: 'No unstarted, unique selections remain to combine.', duplicates, started }, 422);
  if (eligible.length > MAX_SHARE_SELECTIONS)
    return json(
      {
        error: `One SportyBet code holds ${MAX_SHARE_SELECTIONS} picks and these add up to ${eligible.length}. Remove some before combining.`,
        duplicates,
        started,
      },
      422,
    );

  const combined = eligible.reduce((total, item) => total * (item.leg.odds || 1), 1);
  if (body.previewOnly === true) {
    return json({
      sourceCodes: codes,
      bookingCode: null,
      legs: eligible.map(({ leg }) => ({
        event: leg.event,
        market: leg.market,
        selection: leg.selection,
        odds: leg.odds,
      })),
      combined: Number(combined.toFixed(2)),
      duplicates,
      started,
      preview: true,
      note: 'Review the exact selections and exclusions below. Nothing has been created yet.',
    });
  }

  try {
    const { bookingCode, kept, refused } = await bookWhatIsSold(eligible, (item) => item.selection);
    return json({
      sourceCodes: codes,
      bookingCode,
      legs: kept.map(({ leg }) => ({
        event: leg.event,
        market: leg.market,
        selection: leg.selection,
        odds: leg.odds,
      })),
      combined: Number(kept.reduce((total, item) => total * (item.leg.odds || 1), 1).toFixed(2)),
      duplicates,
      started,
      refused: refused.map(({ leg }) => leg.event || 'Refused selection'),
      note: 'Duplicate selections were removed and already-started events were excluded. Review the new SportyBet slip and its current prices before placing any bet.',
    });
  } catch (error) {
    logError('SportyBet combination failed:', error);
    return json(
      { error: String(error?.message || 'SportyBet could not create the combined code.'), duplicates, started },
      422,
    );
  }
}

/* ------------------------------------------------------- split by kickoff */

/** Group legs by kickoff. A group opens at its first kickoff and takes every
 * later leg that starts within `windowMinutes` of it; 0 means identical
 * kickoff times only. Legs without a kickoff form their own group. Pure. */
export function groupLegsByKickoff(legs, windowMinutes = 0) {
  const windowMs = Math.max(0, Number(windowMinutes) || 0) * 60_000;
  const timed = legs
    .map((leg, index) => ({ leg, index, at: Date.parse(leg.kickoff || '') }))
    .filter((row) => Number.isFinite(row.at))
    .sort((a, b) => a.at - b.at || a.index - b.index);
  const groups = [];
  for (const row of timed) {
    const current = groups[groups.length - 1];
    if (current && row.at - current.startAt <= windowMs) {
      current.rows.push(row);
      current.endAt = row.at;
    } else {
      groups.push({ startAt: row.at, endAt: row.at, rows: [row] });
    }
  }
  const shaped = groups.map((group) => ({
    from: new Date(group.startAt).toISOString(),
    to: new Date(group.endAt).toISOString(),
    legs: group.rows.map((row) => row.leg),
  }));
  const untimed = legs.filter((leg) => !Number.isFinite(Date.parse(leg.kickoff || '')));
  if (untimed.length) shaped.push({ from: null, to: null, legs: untimed });
  return shaped;
}

// Returns null when the question is not a split, { needCode: true } when it is
// one but no code was given or remembered, else { code, windowMinutes }.
export function parseAskSplit(question, { lastCode = '' } = {}) {
  const text = String(question || '');
  const lower = text.toLowerCase();
  const splitWord = /\b(split|separate|break (?:it |this |the slip )?(?:up|down)|group)\b/.test(lower);
  const timeWord = /\b(kick ?-?off|kickoffs?|time|times|start|starting|hours?|hrs?|mins?|minutes)\b/.test(lower);
  if (!splitWord || !timeWord) return null;
  const hours = lower.match(/\b(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/);
  const minutes = lower.match(/\b(\d+)\s*(?:minutes?|mins?)\b/);
  const exact = /\b(same|exact|identical) (kick ?-?off|time|start)/.test(lower);
  const windowMinutes = exact ? 0 : hours ? Math.round(Number(hours[1]) * 60) : minutes ? Number(minutes[1]) : 60;
  const code = askCodeIn(text) || lastCodeFrom(lastCode);
  if (!code || !CODE_SHAPE.test(code)) return { needCode: true, windowMinutes };
  return { code, windowMinutes };
}

async function handleSplit(request) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const code = extractBookingCode(body.code).slice(0, 24);
  if (!code || !CODE_SHAPE.test(code)) return json({ error: 'Paste a valid SportyBet code or share link.' }, 400);
  const windowMinutes = Math.min(24 * 60, Math.max(0, Math.round(Number(body.windowMinutes ?? 60) || 0)));

  let resolved;
  try {
    resolved = await resolveSportyCode(code);
  } catch (error) {
    logError('Split lookup failed:', error);
    return json({ error: 'The SportyBet slip reader is unavailable right now. Try again shortly.' }, 502);
  }
  if (!resolved.ok) {
    return json(
      { error: `The SportyBet reader could not resolve ${code}. Only SportyBet codes can be split right now.` },
      400,
    );
  }

  const now = Date.now();
  const started = resolved.legs.filter((leg) => leg.kickoff && Date.parse(leg.kickoff) <= now);
  const open = resolved.legs.filter((leg) => !started.includes(leg));
  if (!open.length) {
    return json(
      {
        error: 'Every match on this slip has already started, so there is nothing to split.',
        started: started.map((leg) => leg.event),
      },
      422,
    );
  }

  const groups = [];
  for (const group of groupLegsByKickoff(open, windowMinutes)) {
    const combined = group.legs.reduce((total, leg) => total * (Number(leg.odds) || 1), 1);
    const row = {
      from: group.from,
      to: group.to,
      combined: Number(combined.toFixed(2)),
      legs: group.legs.map(({ event, market, selection, odds, kickoff }) => ({
        event,
        market,
        selection,
        odds,
        kickoff,
      })),
      bookingCode: null,
      error: null,
    };
    const selections = group.legs
      .map((leg) => leg.sourceSelection)
      .filter((sel) => sel?.eventId && sel?.marketId && sel?.outcomeId);
    if (selections.length !== group.legs.length) {
      row.error = 'A leg in this group has no native selection IDs, so no code was created.';
    } else if (selections.length > 20) {
      row.error = 'More than 20 selections; SportyBet share codes are limited to 20.';
    } else {
      try {
        row.bookingCode = await createSportyBetBookingCode(selections);
      } catch (error) {
        row.error = String(error?.message || 'SportyBet could not create this code.').slice(0, 200);
      }
    }
    groups.push(row);
  }

  return json({
    sourceCode: code,
    windowMinutes,
    groups,
    started: started.map((leg) => leg.event || 'Started event'),
    note: 'Each group is a separate SportyBet code holding the legs that kick off together. Prices may have moved; check each slip before staking. No bet was placed.',
  });
}

function splitAnswer(code, windowMinutes, data) {
  const span =
    windowMinutes === 0
      ? 'identical kickoff times'
      : windowMinutes % 60 === 0
        ? `${windowMinutes / 60}-hour kickoff windows`
        : `${windowMinutes}-minute kickoff windows`;
  const made = data.groups.filter((group) => group.bookingCode).length;
  const lines = data.groups.map((group) => {
    const when = group.from
      ? `${new Date(group.from).toLocaleTimeString('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit' })} WAT`
      : 'unknown kickoff';
    const odds = Number(group.combined).toFixed(2);
    return `${when}: ${group.legs.length} leg(s) at ${odds}${group.bookingCode ? ` → ${group.bookingCode.code}` : ''}`;
  });
  const startedNote = data.started.length ? ` ${data.started.length} started leg(s) were left out.` : '';
  return `Split ${code} into ${data.groups.length} slip(s) by ${span}; ${made} new SportyBet code(s) created.${startedNote}\n${lines.join('\n')}\nNo bet was placed.`;
}

/* --------------------------------------------------------------- helpers */

function fetchWithTimeout(input, init = {}, timeoutMs = 10_000) {
  return fetch(input, {
    ...init,
    signal: init.signal || AbortSignal.timeout(timeoutMs),
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function rateLimitError(message) {
  const response = json({ error: message }, 429);
  response.headers.set('retry-after', '60');
  return response;
}

function rateLimitUnavailable(message) {
  const response = json({ error: message }, 503);
  response.headers.set('retry-after', '60');
  return response;
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function sameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true; // non-browser client
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

async function readBody(request, limit = MAX_RESEARCH_BODY) {
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > limit) {
    throw new Error('Request body too large');
  }
  if (!request.body) return {};

  const reader = request.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => {});
        throw new Error('Request body too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    throw new Error('Invalid JSON request body');
  }
  if (!text.trim()) return {};

  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON request body');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Request body must be a JSON object');
  }
  return value;
}

/* ----------------------------------------------------------------- routes */

const LOGO_FALLBACK_LEAGUES = {
  // ESPN does not publish Ukrainian domestic teams, but European feeds list clubs such as Shakhtar.
  ukraine: ['ucl', 'uel'],
};

async function logoIndex(key) {
  const cacheKey = `logos:${key}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;
  let teams = [];
  try {
    teams = (await espnTeamList(key)) || [];
  } catch {
    /* no logos */
  }
  if (!teams.length) {
    const fallbacks = LOGO_FALLBACK_LEAGUES[key] || [];
    teams = (
      await Promise.all(
        fallbacks.map(async (fallbackKey) => {
          try {
            return (await espnTeamList(fallbackKey)) || [];
          } catch {
            return [];
          }
        }),
      )
    ).flat();
  }
  // Nothing was listed for this league: transparently no crests are known.
  // That is a fact about ESPN, not about the feed, so it is not memoised as an
  // empty index and it must never be read as "this league has no crests".
  if (!teams.length) return null;
  const index = teams
    .map((team) => ({
      keys: nameKeys(team.displayName),
      logo: team.logo || team.logos?.[0]?.href || null,
    }))
    .filter((row) => row.logo && row.keys.length);
  memoSet(cacheKey, index, 6 * 3600 * 1000);
  return index;
}

function logoFor(team, index) {
  if (!team || team.logo || !index.length) return team;
  const keys = nameKeys(team.name);
  let best = null;
  let bestScore = 0;
  for (const row of index) {
    let score = 0;
    for (const key of keys) if (row.keys.includes(key)) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = row.logo;
    }
  }
  if (bestScore >= 2) team.logo = best;
  return team;
}

async function attachLogos(events, leagueKey) {
  const index = await logoIndex(leagueKey).catch(() => null);
  // An index that could not be built says nothing about crest coverage, so the
  // caller is told it is unchecked instead of being handed a zero.
  if (!index) return { events, crestsAvailable: false };
  for (const event of events) {
    logoFor(event.home, index);
    logoFor(event.away, index);
  }
  return { events, crestsAvailable: true };
}

/* ------------------------------------------------------- league trust (§2) */

/** The leagues the default card draws from, and the explicit 23-league scope. */
const LEAGUE_SCOPES = {
  trusted: FOOTBALL_LEAGUES,
  all: [...FOOTBALL_LEAGUES, ...RESEARCH_ONLY_LEAGUES],
};

/** Only the football tiers carry a trust verdict; other sports are untouched. */
function trustCheckedLeague(key) {
  return FOOTBALL_LEAGUES.includes(key) || RESEARCH_ONLY_LEAGUES.includes(key);
}

/** A listed fixture is priced when the feed gave it a market and a book. */
function isPricedEvent(event) {
  return Boolean(event && !event.completed && event.books?.length && event.market);
}

/** The public shape of a verdict: no loader internals leak into the feed. */
function trustReport(pack) {
  const { trust } = pack;
  const row = {
    key: pack.key,
    trust: trust.trust,
    listedEvents: trust.listedEvents,
    pricedEvents: trust.pricedEvents,
    pricedShare: trust.pricedShare,
    averageMargin: trust.averageMargin,
    logoShare: trust.logoShare,
  };
  // Crest coverage is still reported, but a reader has to be able to tell a
  // league that genuinely lacks crests from one whose index was unavailable.
  if (trust.crestsChecked === false) row.crestsChecked = false;
  if (trust.failed) row.failed = trust.failed;
  return row;
}

/**
 * One league's card plus the evidence behind its verdict. Logos are resolved
 * first because crest coverage is one of the checks, and a league that fails
 * to load is reported as untrusted instead of breaking the whole feed.
 */
async function safeLeaguePack(env, leagueKey) {
  try {
    const { events, source, updated } = await loadEvents(env, leagueKey);
    const listed = events.filter((event) => !event.completed);
    const { crestsAvailable } = await attachLogos(listed, leagueKey);
    return {
      key: leagueKey,
      source,
      updated,
      trust: leagueTrust(listed, { updatedAt: updated, crestsAvailable }),
      priced: listed
        .filter(isPricedEvent)
        .map((event) => ({ ...event, leagueLabel: LEAGUES[leagueKey].label, league: leagueKey })),
    };
  } catch (error) {
    logError(`League feed failed for ${leagueKey}:`, error);
    return {
      key: leagueKey,
      source: null,
      updated: null,
      trust: {
        trust: 'untrusted',
        failed: 'feed_error',
        listedEvents: 0,
        pricedEvents: 0,
        pricedShare: 0,
        averageMargin: null,
        logoShare: 0,
        crestsChecked: false,
        stalenessMs: null,
      },
      priced: [],
    };
  }
}

async function handleOdds(url, env) {
  const key = url.searchParams.get('sport') || 'epl';
  if (key !== 'all' && !LEAGUES[key]) return json({ error: `Unknown sport "${key}"` }, 400);
  const rawLimit = url.searchParams.get('limit');
  const requestedLimit = rawLimit === null ? 12 : Number(rawLimit);
  if (key !== 'all' && (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1)) {
    return json({ error: 'Limit must be a positive whole number.' }, 400);
  }

  // Stage B: the default card is the trusted tier. Widening to the research-only
  // leagues is decided by their feeds, and the 23-league sweep stays explicit.
  const rawScope = url.searchParams.get('scope');
  if (rawScope !== null && !LEAGUE_SCOPES[rawScope]) {
    return json({ error: `Unknown scope "${rawScope}". Use scope=trusted or scope=all.` }, 400);
  }
  const requestedScope = rawScope || 'trusted';

  if (key === 'all') {
    const cacheKey = `feed:all:${requestedScope}`;
    const cached = memoGet(cacheKey);
    if (cached) return json(cached);
    try {
      const packs = await mapLimit(LEAGUE_SCOPES[requestedScope], 8, (leagueKey) => safeLeaguePack(env, leagueKey));
      // Widening means "the well-known leagues did not give us a usable card",
      // not "the user asked for everything". Research-only leagues still have to
      // pass the same checks before their fixtures can be chosen.
      let tierUsed = requestedScope;
      let gate = null;
      if (requestedScope === 'trusted') {
        gate = escalationDecision(packs);
        if (gate.widen) {
          const extra = await mapLimit(RESEARCH_ONLY_LEAGUES, 8, (leagueKey) => safeLeaguePack(env, leagueKey));
          packs.push(...extra);
          tierUsed = 'widened';
        }
      }
      // scope=all is the explicit 23-league request, so its fixtures are not
      // filtered by trust; the verdicts are still reported for every league.
      const chosen = requestedScope === 'all' ? packs : packs.filter((pack) => pack.trust.trust === 'ok');
      const seen = new Set();
      const merged = chosen
        .flatMap((pack) => pack.priced)
        // A card without a price is noise: keep only fixtures the book prices.
        .filter((event) => {
          const id = event.id || event.name;
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });
      merged.sort((a, b) => new Date(a.start || 0) - new Date(b.start || 0));
      const payload = {
        sport: 'all',
        source: 'mixed',
        multiBook: false,
        scope: {
          requested: requestedScope,
          tierUsed,
          passRate: gate ? gate.passRate : null,
          pricedTotal: gate ? gate.pricedTotal : null,
          widenReason: gate ? gate.reason : null,
          leagues: packs.map((pack) => trustReport(pack)),
        },
        listedEvents: chosen.reduce((sum, pack) => sum + pack.trust.listedEvents, 0),
        pricedEvents: merged.length,
        updated:
          merged
            .map((event) => Date.parse(event.oddsUpdated || ''))
            .filter(Number.isFinite)
            .sort((a, b) => b - a)
            .map((value) => new Date(value).toISOString())[0] || null,
        events: merged.slice(0, 240),
      };
      memoSet(cacheKey, payload, 3 * 60 * 1000);
      return json(payload);
    } catch (error) {
      logError('Multi-league feed request failed:', error);
      return json({ error: 'Could not load the multi-league feed. Please retry shortly.' }, 502);
    }
  }

  try {
    const { events, source, updated } = await loadEvents(env, key);
    const limit = Math.min(requestedLimit, 24);
    const listed = events.filter((event) => !event.completed);
    const priced = listed.filter(isPricedEvent);
    // Crest coverage is part of the verdict, so logos are resolved before it is
    // measured. A single-league request is explicit: its verdict is reported
    // rather than used to hide the fixtures that were asked for.
    const { crestsAvailable } = await attachLogos(priced, key);
    const trust = trustCheckedLeague(key) ? leagueTrust(listed, { updatedAt: updated, crestsAvailable }) : null;
    const sorted = priced.sort((a, b) => new Date(a.start || 0) - new Date(b.start || 0)).slice(0, limit);
    return json({
      sport: key,
      league: LEAGUES[key],
      source,
      multiBook: source === 'oddsapi',
      scope: trust
        ? {
            requested: 'league',
            tierUsed: RESEARCH_ONLY_LEAGUES.includes(key) ? 'widened' : 'trusted',
            passRate: null,
            pricedTotal: trust.pricedEvents,
            widenReason: null,
            leagues: [trustReport({ key, trust })],
          }
        : null,
      listedEvents: listed.length,
      pricedEvents: priced.length,
      updated,
      events: sorted,
    });
  } catch (error) {
    logError('Odds feed request failed:', error);
    return json({ error: 'Could not load odds right now. Please retry shortly.' }, 502);
  }
}

const BUILD_MARKET_IDS = new Set(['1', '10', '16', '18', '19', '20', '29', '33', '34']);
const BUILD_MARKET_PREFERENCES = new Set([
  'any',
  'draw-no-bet',
  'team-to-score',
  'three-in-a-row-no',
  'draw',
  'both-teams-card',
  'each-keeper-save',
  'shots-over',
  'shots-on-target-over',
]);
/** A counted-market slip is asked for by leg count, so it may run past the odds target cap. */
const MAX_CARD_LEGS = 50;
/** A counted slip may cover a whole day of fixtures; codes are minted in 40-leg parts. */
const MAX_COUNTED_LEGS = 200;
const BUILD_CARD_TREE_BUDGET = 60;
/** Legs have to be worth placing: no near-certainties padding the slip. */
const BUILD_MIN_LEG_PRICE = 1.2;
const BUILD_MAX_LEG_PRICE = 4.0;
const BUILD_MAX_FAIR = 0.9;
const MAX_BUILD_LEGS = 20;
// When the safe legs cannot reach the asked odds, the builder reaches for
// longer prices instead of giving up: down to a 12% chance and up to 12.00.
const BUILD_RISKY_MIN_FAIR = 0.12;
const BUILD_RISKY_MAX_LEG_PRICE = 12;
// Market-tree lookups per build. Keeps a build (feed pages + trees + the code
// itself) within a bounded number of outbound requests per invocation.
const BUILD_TREE_BUDGET = 24;
/** `accuracy` trades a little upside for legs the market genuinely expects to land. */
const BUILD_ACCURACY_MIN_FAIR = 60;
const BUILD_ACCURACY_MAX_FAIR = 0.97;
const BUILD_ACCURACY_MIN_PRICE = 1.15;
const BUILD_ACCURACY_MAX_TOTAL = 5.5;

// Youth, women's-qualifier, reserve and lower-tier markets are thin: prices
// move on little money and results data is patchy. They stay eligible but are
// priced only after senior competitions have had first call on the budget.
const UEFA_CUP_TOKENS = new Set(['champions league', 'europa league', 'conference league']);
const LEAGUE_KEY_ALIASES = { 'champions league': 'ucl', 'europa league': 'uel' };
const THIN_COMPETITION =
  /\b(women|u-?1\d|u-?2[0-3]|youth|reserves?|amateur|regional|[2-9]\. ?division|division [2-9]|liga [3-9]|oberliga|srl|simulated|esoccer)\b/i;

export function favouriteStrength(event) {
  const fair = event.market?.consensus || {};
  const strength = Math.max(fair.home || 0, fair.away || 0);
  const tracked = Boolean(LEAGUES[event.league]);
  return strength + (tracked ? 0.05 : 0) - (THIN_COMPETITION.test(event.leagueLabel || '') ? 0.3 : 0);
}

/** The catalogue entry for a market, by name first and then by known id. */
function classifyMarket(market) {
  const label = String(market?.desc || '').toLowerCase();
  const byName = MARKET_CATALOGUE.find((entry) => entry.pattern.test(label));
  if (byName) return byName;
  const byId = {
    1: 'result',
    2: 'draw-no-bet',
    10: 'double-chance',
    16: 'handicap',
    18: 'total-goals',
    20: 'team-total',
  };
  const key = byId[String(market?.id || '')];
  return key ? MARKET_CATALOGUE.find((entry) => entry.key === key) || null : null;
}

/**
 * Takes the best legs until the target is met. `minPrice` is the average price
 * the slip needs to stay short, so a target of 5 does not arrive as twenty
 * 1.02 unders.
 */
function pickForTarget(
  candidates,
  target,
  {
    minPrice = BUILD_MIN_LEG_PRICE,
    maxPrice = BUILD_MAX_LEG_PRICE,
    maxLegs = MAX_BUILD_LEGS,
    minDistinctSports = 0,
  } = {},
) {
  const usable = candidates
    .filter((row) => Number.isFinite(row.price) && row.price >= minPrice && row.price <= maxPrice)
    .sort((a, b) => b.fair - a.fair);
  const picked = [];
  const usedEvents = new Set();
  const usedFamilies = new Set();
  let combined = 1;
  const remaining = usable.slice();
  while (remaining.length && picked.length < maxLegs && combined < target) {
    let bestIndex = -1;
    let bestScore = -Infinity;
    const usedSports = new Set(picked.map((row) => row.sport).filter(Boolean));
    const needsAnotherSport = usedSports.size < minDistinctSports;
    for (let index = 0; index < remaining.length; index += 1) {
      const row = remaining[index];
      if (needsAnotherSport && usedSports.has(row.sport)) continue;
      // One leg per fixture; and a slip of four identical market types is one
      // bet wearing four hats, so a fresh market family scores better.
      if (row.eventId && usedEvents.has(row.eventId)) continue;
      const family = row.marketFamily || 'other';
      const score =
        row.fair +
        (row.resultPoints || 0) +
        (row.signPoints || 0) +
        (row.marketRole === 'core' ? 1 : 0) +
        (usedFamilies.has(family) ? 0 : 10) +
        (row.leaguePriority === 0 ? 3 : 0);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    }
    if (bestIndex < 0) break;
    const [row] = remaining.splice(bestIndex, 1);
    picked.push(row);
    combined *= row.price;
    if (row.eventId) usedEvents.add(row.eventId);
    usedFamilies.add(row.marketFamily || 'other');
  }
  return { picked, combined };
}

function buildMarketKind(market) {
  const label = outcomeKey(market.desc);
  // Period markets need half-time probabilities, which the feed does not carry.
  // Pricing a 1st-half market from full-match numbers would fake confidence.
  if (/\b(1st|first|2nd|second)\s*half\b|\bhalf[\s-]?time\b|\bht\b/.test(label)) return null;
  if (/both teams? (to )?(receive|get) a card/.test(label)) return 'both-teams-card';
  // Corners, bookings and other match statistics are not goals. "Home Team
  // Total Bookings" reads like a team total but must never be priced as one,
  // and nothing free reports these counts once the game is over.
  if (/corner|booking|card|offside|foul|shot|throw|goal ?kick|save|penalt|substitut/.test(label)) return null;
  if (/draw no bet|\bdnb\b/.test(label)) return 'draw-no-bet';
  if (
    /(any team|team).*score.*(3|three).*?(in a row|consecutively|consecutive)/.test(label) ||
    /(3|three) goals in a row/.test(label)
  )
    return 'three-in-a-row';
  if (/(team total|team goals|total goals.*(home|away)|(home|away).*total goals)/.test(label)) return 'team-goals';
  // SportyBet's team totals ("Betis Over/Under") are ids 19 and 20.
  if (['19', '20'].includes(String(market.id))) return 'team-goals';
  if (BUILD_MARKET_IDS.has(market.id)) return 'standard';
  return null;
}

function drawNoBetProbability(outcome, resultMarket, event) {
  const probabilities = marketFair(resultMarket);
  if (!probabilities) return null;
  const sides = {};
  resultMarket.outcomes.forEach((row, index) => {
    const key = outcomeKey(row.desc).replace(/[^a-z0-9]/g, '');
    if (key === 'home' || key === outcomeKey(event.home.name).replace(/[^a-z0-9]/g, ''))
      sides.home = probabilities[index];
    if (key === 'draw' || key === 'x') sides.draw = probabilities[index];
    if (key === 'away' || key === outcomeKey(event.away.name).replace(/[^a-z0-9]/g, ''))
      sides.away = probabilities[index];
  });
  const label = outcomeKey(outcome.desc).replace(/[^a-z0-9]/g, '');
  const side =
    label === 'home' || label === outcomeKey(event.home.name).replace(/[^a-z0-9]/g, '')
      ? 'home'
      : label === 'away' || label === outcomeKey(event.away.name).replace(/[^a-z0-9]/g, '')
        ? 'away'
        : null;
  return side && Number.isFinite(sides[side]) && Number.isFinite(sides.draw) ? sides[side] + sides.draw : null;
}

// Double-chance outcomes overlap, so derive their probability from the disjoint 1X2 outcomes.
function doubleChanceProbability(outcome, resultMarket) {
  const resultFair = marketFair(resultMarket);
  if (!resultFair) return null;

  const result = {};
  resultMarket.outcomes.forEach((row, index) => {
    const key = outcomeKey(row.desc).replace(/[^a-z0-9]/g, '');
    if (key === 'home' || key === '1') result.home = resultFair[index];
    if (key === 'draw' || key === 'x') result.draw = resultFair[index];
    if (key === 'away' || key === '2') result.away = resultFair[index];
  });

  const key = outcomeKey(outcome.desc).replace(/[^a-z0-9]/g, '');
  const covered = {
    homedraw: ['home', 'draw'],
    homeordraw: ['home', 'draw'],
    '1x': ['home', 'draw'],
    drawaway: ['draw', 'away'],
    draworaway: ['draw', 'away'],
    x2: ['draw', 'away'],
    homeaway: ['home', 'away'],
    homeoraway: ['home', 'away'],
    12: ['home', 'away'],
  }[key];
  if (!covered || covered.some((side) => !Number.isFinite(result[side]))) return null;
  return covered.reduce((sum, side) => sum + result[side], 0);
}

function buildMarketOptions(event, tree, preference = 'any', profile = 'standard', { risky = false } = {}) {
  const minFair = risky ? BUILD_RISKY_MIN_FAIR : 0.4;
  const maxPrice = risky ? BUILD_RISKY_MAX_LEG_PRICE : BUILD_MAX_LEG_PRICE;
  const resultMarket = tree.find((market) => market.id === '1');
  const choices = [];
  for (const market of tree) {
    const kind = buildMarketKind(market);
    if (!kind) continue;
    if (preference === 'draw-no-bet' && kind !== 'draw-no-bet') continue;
    if (preference === 'both-teams-card' && kind !== 'both-teams-card') continue;
    if (kind === 'both-teams-card' && preference !== 'both-teams-card') continue;
    // A refunded draw leaves a risky slip short of its target, and the DNB
    // chance counts that draw as safe, so long DNB prices are not risky legs.
    if (risky && preference === 'any' && kind === 'draw-no-bet') continue;
    if (preference === 'team-to-score' && kind !== 'team-goals') continue;
    if (preference === 'three-in-a-row-no' && kind !== 'three-in-a-row') continue;
    if (kind === 'three-in-a-row' && preference !== 'three-in-a-row-no') continue;
    // Totals only on usable half-step lines. A 5.5 line is a near-certainty
    // that pads a slip without adding any risk the punter meant to take.
    if (['18', '19', '20'].includes(market.id) && Number.isFinite(market.total)) {
      if (Number.isInteger(market.total)) continue;
      if (market.total < 0.5 || market.total > (profile === 'accuracy' ? BUILD_ACCURACY_MAX_TOTAL : 3.5)) continue;
    }
    if (market.id === '16' && (!Number.isFinite(market.hcp) || Math.abs((Math.abs(market.hcp) % 1) - 0.5) > 1e-9))
      continue;
    // "Team to score" means the 0.5 line; a free build may use any usable team line.
    if (
      kind === 'team-goals' &&
      (!Number.isFinite(market.total) || (preference === 'team-to-score' && market.total !== 0.5))
    )
      continue;

    const probabilities = market.id === '10' ? null : marketFair(market);
    for (const [index, outcome] of market.outcomes.entries()) {
      if (preference === 'team-to-score' && !/^over\b/i.test(outcome.desc)) continue;
      if (preference === 'three-in-a-row-no' && outcomeKey(outcome.desc) !== 'no') continue;
      if (preference === 'both-teams-card' && outcomeKey(outcome.desc) !== 'yes') continue;
      const fair =
        kind === 'draw-no-bet'
          ? resultMarket && drawNoBetProbability(outcome, resultMarket, event)
          : market.id === '10'
            ? resultMarket && doubleChanceProbability(outcome, resultMarket)
            : probabilities?.[index];
      if (!Number.isFinite(fair) || fair < minFair) continue;
      // Near-certainties are not legs. This only applies when the builder is
      // choosing freely; an explicit market request is the user's call.
      if (preference === 'any') {
        if (!Number.isFinite(outcome.odds)) continue;
        const minPrice = profile === 'accuracy' ? BUILD_ACCURACY_MIN_PRICE : BUILD_MIN_LEG_PRICE;
        const maxFair = profile === 'accuracy' ? BUILD_ACCURACY_MAX_FAIR : BUILD_MAX_FAIR;
        if (outcome.odds < minPrice || outcome.odds > maxPrice) continue;
        if (fair > maxFair) continue;
      }

      // Only legs the track record and live tracker can settle from the score.
      // "Three in a row" and cards are asked for by name and settle from other
      // sources, so they do not have to pass here.
      const selection = {
        eventId: event.id.slice('sporty:'.length),
        marketId: market.id,
        specifier: market.specifier,
        outcomeId: outcome.id,
      };
      if (
        kind !== 'three-in-a-row' &&
        kind !== 'both-teams-card' &&
        settleFromScore(selection, { home: 0, away: 0 }) === null
      )
        continue;

      choices.push({
        event: event.name,
        eventId: event.id,
        oddsUpdated: event.oddsUpdated || null,
        league: event.leagueLabel,
        kickoff: event.start,
        market: market.desc || `Market ${market.id}`,
        pick: outcome.desc,
        price: outcome.odds,
        fair: Number((fair * 100).toFixed(1)),
        probabilityType:
          kind === 'draw-no-bet' ? 'chance of avoiding a loss, including a draw refund' : 'de-vigged probability',
        marketRole: classifyMarket(market)?.role || 'core',
        marketFamily: classifyMarket(market)?.key || 'other',
        marketNote: classifyMarket(market)?.when || null,
        source: event.source,
        sportySelection: selection,
      });
    }
  }
  // Core markets win close calls; situational ones are only used when they
  // genuinely price better on that fixture.
  const scored = (choice) => choice.fair + (choice.marketRole === 'core' ? 1 : 0);
  // "Any team to score 3 goals in a row" is the market asked for by name. A
  // home-only or away-only No is a different, shorter bet, so it is kept only
  // on a fixture that does not price the any-team market.
  const marketChoices =
    preference === 'three-in-a-row-no' && choices.some((choice) => /any team/i.test(choice.market || ''))
      ? choices.filter((choice) => /any team/i.test(choice.market || ''))
      : choices;
  const perMarket = new Map();
  for (const choice of marketChoices) {
    // A risky build wants the longer outcomes of a market too (the away win,
    // not only the favourite), so it keeps every line and outcome.
    const key = risky
      ? `${choice.sportySelection?.marketId}|${choice.sportySelection?.specifier}|${choice.sportySelection?.outcomeId}|${choice.market}|${choice.pick}`
      : String(choice.sportySelection?.marketId || choice.market);
    const current = perMarket.get(key);
    if (!current || scored(choice) > scored(current)) perMarket.set(key, choice);
  }
  const ranked = [...perMarket.values()].sort((a, b) => scored(b) - scored(a));

  // Offer the fixture at more than one price level so a target can be met with
  // a few real legs instead of one cheap pick per game. The strongest option
  // always leads; the rest cover the price bands the slip may need.
  const options = [];
  if (ranked[0]) options.push(ranked[0]);
  for (const [low, high] of [
    [BUILD_MIN_LEG_PRICE, 1.5],
    [1.5, 2.0],
    [2.0, BUILD_MAX_LEG_PRICE],
    ...(risky
      ? [
          [BUILD_MAX_LEG_PRICE, 7],
          [7, BUILD_RISKY_MAX_LEG_PRICE + 0.01],
        ]
      : []),
  ]) {
    // Within a band the likeliest option wins (ranked is best-first).
    const row = ranked.find((choice) => choice.price >= low && choice.price < high && !options.includes(choice));
    if (row) options.push(row);
  }
  return risky ? options : options.slice(0, 4);
}

/**
 * Brings an overshooting slip back toward its target. Each round tries
 * dropping one leg, then swapping any one leg for an unused option from
 * another fixture, and keeps the change that lands closest at or above the
 * target (a dropped leg wins ties: fewer legs, better chance). Stops when the
 * slip is within 2% or nothing gets closer.
 */
export function tightenSlip(picked, combined, target, candidates, rounds = 6) {
  for (let round = 0; round < rounds && combined > target * 1.02; round += 1) {
    let best = null;
    const consider = (value, apply, fairGain) => {
      if (value < target - 1e-9 || value >= combined - 1e-9) return;
      if (!best || value < best.value - 1e-9 || (Math.abs(value - best.value) < 1e-9 && fairGain > best.fairGain))
        best = { value, apply, fairGain };
    };
    if (picked.length > 2) {
      picked.forEach((leg, index) =>
        consider(combined / leg.price, () => picked.splice(index, 1), Number.POSITIVE_INFINITY),
      );
    }
    const usedEvents = new Set(picked.map((row) => row.eventId).filter(Boolean));
    picked.forEach((leg, index) => {
      const base = combined / leg.price;
      for (const row of candidates) {
        if (!row.eventId || row === leg) continue;
        if (row.eventId !== leg.eventId && usedEvents.has(row.eventId)) continue;
        if (!(row.price >= BUILD_MIN_LEG_PRICE)) continue;
        consider(
          base * row.price,
          () => {
            picked[index] = row;
          },
          row.fair - leg.fair,
        );
      }
    });
    if (!best) break;
    best.apply();
    combined = best.value;
  }
  return { combined };
}

/** Match-result legs from the feed for fixtures without a SportyBet market tree. */
function feedRiskyOptions(event) {
  const sides = event.hasDraw ? ['home', 'draw', 'away'] : ['home', 'away'];
  const nativeId = event.source === 'sportybet' && /^sporty:sr:match:\d+$/.test(event.id) ? event.id.slice(7) : null;
  return sides
    .map((side) => {
      const fair = event.market?.consensus?.[side];
      const price = event.market?.best?.[side]?.price;
      if (!Number.isFinite(fair) || fair < BUILD_RISKY_MIN_FAIR || fair > BUILD_MAX_FAIR) return null;
      if (!(price >= BUILD_MIN_LEG_PRICE && price <= BUILD_RISKY_MAX_LEG_PRICE)) return null;
      return {
        event: event.name,
        eventId: event.id,
        oddsUpdated: event.oddsUpdated || null,
        league: event.leagueLabel,
        kickoff: event.start,
        market: 'Match result',
        pick: side === 'home' ? event.home.name : side === 'draw' ? 'Draw' : event.away.name,
        side,
        price,
        fair: Number((fair * 100).toFixed(1)),
        source: event.source,
        sportySelection: nativeId
          ? { eventId: nativeId, marketId: '1', specifier: null, outcomeId: { home: '1', draw: '2', away: '3' }[side] }
          : null,
      };
    })
    .filter(Boolean);
}

/**
 * Reaches the target from longer prices. Every leg count is tried with each
 * leg at or above the average price it needs; of the sets that reach the
 * target, the one most likely to win (product of the legs' chances) is kept.
 */
export function pickRiskyForTarget(candidates, target, maxLegs = MAX_BUILD_LEGS) {
  let best = null;
  for (let legs = 2; legs <= maxLegs; legs += 1) {
    const average = target ** (1 / legs);
    if (average > BUILD_RISKY_MAX_LEG_PRICE) continue;
    for (const slack of [1, 0.9, 0.8]) {
      const attempt = pickForTarget(candidates, target, {
        minPrice: Math.max(average * slack, BUILD_MIN_LEG_PRICE),
        maxPrice: BUILD_RISKY_MAX_LEG_PRICE,
        maxLegs: legs,
      });
      if (attempt.combined < target) continue;
      const chance = attempt.picked.reduce((product, row) => product * (row.fair / 100), 1);
      if (!best || chance > best.chance + 1e-12) best = { ...attempt, chance };
    }
  }
  return best;
}

const MULTISPORT_PRIMARY_LEAGUES = [
  'epl',
  'laliga',
  'seriea',
  'bundesliga',
  'ligue1',
  'ucl',
  'uel',
  'nba',
  'nfl',
  'mlb',
  'nhl',
];

const BUILD_SPORT_LABELS = {
  soccer: 'Football',
  basketball: 'Basketball',
  football: 'American football',
  baseball: 'Baseball',
  hockey: 'Hockey',
};

function chooseBuildShortlist(candidates, target, minDistinctSports) {
  let closest = null;
  for (let legs = 2; legs <= MAX_BUILD_LEGS; legs += 1) {
    const floor = Math.min(Math.max(target ** (1 / legs), BUILD_MIN_LEG_PRICE), 2.5);
    const attempt = pickForTarget(candidates, target, {
      minPrice: floor,
      maxPrice: BUILD_MAX_LEG_PRICE,
      maxLegs: legs,
      minDistinctSports,
    });
    const sports = new Set(attempt.picked.map((row) => row.sport).filter(Boolean));
    if (sports.size < minDistinctSports) continue;
    if (!closest || attempt.combined > closest.combined) closest = attempt;
    if (attempt.combined >= target) return attempt;
  }
  return closest;
}

async function collectMultiSportCandidates(
  env,
  keys,
  bookable,
  marketPreference,
  tier,
  treeBudget = BUILD_TREE_BUDGET,
) {
  const packs = await mapLimit(keys, 8, async (key) => {
    try {
      const { events } = await loadEventsCached(env, key);
      return events
        .filter(bookable)
        .map((event) => ({ ...event, league: key, leagueLabel: event.leagueLabel || LEAGUES[key].label }));
    } catch (error) {
      logError(`Multi-sport build feed unavailable for ${key}:`, error);
      return [];
    }
  });
  const byId = new Map();
  for (const event of packs.flat()) if (!byId.has(event.id)) byId.set(event.id, event);
  const pool = [...byId.values()].filter((event) => !THIN_COMPETITION.test(event.leagueLabel || ''));
  const treeEligible = new Set(
    pool
      .filter((event) => event.source === 'sportybet' && /^sporty:sr:match:\d+$/.test(event.id))
      .sort((a, b) => favouriteStrength(b) - favouriteStrength(a))
      .slice(0, treeBudget)
      .map((event) => event.id),
  );
  const eventChoices = await mapLimit(
    pool.slice().sort((a, b) => favouriteStrength(b) - favouriteStrength(a)),
    6,
    async (event) => {
      const league = LEAGUES[event.league];
      const sport = league.sport;
      const nativeEventId =
        event.source === 'sportybet' && /^sporty:sr:match:\d+$/.test(event.id)
          ? event.id.slice('sporty:'.length)
          : null;
      const bookmakerCount = Number(event.market?.occurrence) || 0;
      const minimumMargin = event.source === 'sportybet' ? 0.18 : 0.12;
      if (!event.market || event.market.averageMargin > minimumMargin) return [];
      if (bookmakerCount < 2 && !(event.source === 'sportybet' && tier === 0)) return [];

      if (nativeEventId && treeEligible.has(event.id)) {
        try {
          const tree = await sportyEventTree(nativeEventId);
          const options = buildMarketOptions(event, tree, marketPreference);
          const qualified = options
            .filter((row) => row.fair >= 55 && row.fair <= BUILD_MAX_FAIR * 100)
            .map((row) => ({
              ...row,
              sport,
              sportLabel: BUILD_SPORT_LABELS[sport] || sport,
              leaguePriority: tier,
              bookmakerCount,
            }));
          if (qualified.length) return qualified;
        } catch (error) {
          logError('Multi-sport SportyBet market lookup failed:', error);
        }
      }

      if (marketPreference !== 'any') return [];
      const sides = event.hasDraw ? ['home', 'draw', 'away'] : ['home', 'away'];
      let bestSide = null;
      for (const side of sides) {
        const fair = event.market.consensus?.[side];
        const price = event.market.best?.[side]?.price;
        if (!Number.isFinite(fair) || !Number.isFinite(price)) continue;
        if (fair < 0.55 || fair > BUILD_MAX_FAIR || price < BUILD_MIN_LEG_PRICE || price > BUILD_MAX_LEG_PRICE)
          continue;
        if (!bestSide || fair > bestSide.fair) {
          bestSide = {
            side,
            fair,
            price,
            name: side === 'home' ? event.home.name : side === 'draw' ? 'Draw' : event.away.name,
          };
        }
      }
      if (!bestSide) return [];
      return [
        {
          event: event.name,
          eventId: event.id,
          oddsUpdated: event.oddsUpdated || null,
          league: event.leagueLabel,
          kickoff: event.start,
          market: sport === 'soccer' ? 'Match result' : 'Moneyline',
          pick: bestSide.name,
          side: bestSide.side,
          price: bestSide.price,
          fair: Number((bestSide.fair * 100).toFixed(1)),
          probabilityType: 'multi-bookmaker de-vigged probability',
          marketRole: 'core',
          marketFamily: 'result',
          source: event.source,
          sport,
          sportLabel: BUILD_SPORT_LABELS[sport] || sport,
          leaguePriority: tier,
          bookmakerCount,
          lineShop: Boolean(event.market.lineShop),
          sportySelection: null,
        },
      ];
    },
  );
  return { pool, candidates: eventChoices.flat(), treeLookups: treeEligible.size };
}

async function buildAcrossSports({
  env,
  target,
  startDay,
  endDay,
  bookable,
  marketPreference,
  profile = 'standard',
  leagueTokens = [],
  excludedEventIds = new Set(),
  requestedSport,
}) {
  const allSports = requestedSport === 'all';
  const primaryKeys = allSports
    ? MULTISPORT_PRIMARY_LEAGUES
    : LEAGUES[requestedSport]
      ? [requestedSport]
      : Object.keys(LEAGUES).filter((key) => LEAGUES[key].sport === requestedSport);
  if (!primaryKeys.length) return json({ error: `No supported leagues are configured for "${requestedSport}".` }, 400);

  const primary = await collectMultiSportCandidates(env, primaryKeys, bookable, marketPreference, 0);
  let pool = primary.pool;
  let candidates = primary.candidates;
  if (allSports) {
    // SportyBet's own NBA prices can go on a code; ESPN's cannot.
    const native = await nbaCandidates(env, startDay, endDay).catch(() => null);
    if (native?.rows.length) {
      candidates = [...candidates.filter((row) => !String(row.eventId).startsWith('espn:nba:')), ...native.rows];
    }
  }
  let best = chooseBuildShortlist(candidates, target, allSports ? 2 : 1);

  if (allSports && (!best || best.combined < target)) {
    const primarySet = new Set(MULTISPORT_PRIMARY_LEAGUES);
    const secondaryKeys = [...FOOTBALL_LEAGUES, ...RESEARCH_ONLY_LEAGUES].filter((key) => !primarySet.has(key));
    const secondary = await collectMultiSportCandidates(
      env,
      secondaryKeys,
      bookable,
      marketPreference,
      1,
      Math.max(0, BUILD_TREE_BUDGET - primary.treeLookups),
    );
    pool = [...pool, ...secondary.pool];
    candidates = [...candidates, ...secondary.candidates];
    best = chooseBuildShortlist(candidates, target, 2);
  }

  // Some days the feed carries priced events for one sport only. That is still
  // a real slip, so build it from that sport and say so, instead of refusing.
  if (allSports && (!best || !best.picked.length)) best = chooseBuildShortlist(candidates, target, 1);

  if (!best || !best.picked.length) {
    const requested = allSports
      ? 'across at least two sports'
      : `for ${BUILD_SPORT_LABELS[requestedSport] || requestedSport}`;
    return json(
      {
        error: `I couldn't find upcoming ${requested} with priced markets that meet the quality checks. I won't fill the slip with unsupported or weak picks. ${allSports ? 'Add ODDS_API_KEY in Vercel for broader multi-bookmaker coverage, or choose a specific sport.' : 'Try another date or add ODDS_API_KEY in Vercel for more bookmaker coverage.'}`,
      },
      404,
    );
  }

  const picked = best.picked;
  const sports = [...new Set(picked.map((row) => row.sport).filter(Boolean))];
  const singleSport = allSports && sports.length < 2;

  // An all-sports ask can land on football only. Build that slip through the
  // normal football path so it carries the same alternatives, trimming, ledger
  // record and booking code as any football build, instead of the thinner
  // cross-sport result.
  if (allSports && singleSport && sports[0] === 'soccer') {
    const football = await buildFootballSlip({
      env,
      target,
      startDay,
      endDay,
      bookable,
      marketPreference,
      profile,
      leagueTokens,
      excludedEventIds,
    });
    if (football.status === 200 && football.body.picks.length) {
      return json({
        ...football.body,
        sport: 'football',
        sportLabel: 'Football',
        note: `Only one sport had priced events in this window (Football), so every leg is Football. ${football.body.note}`,
      });
    }
  }

  const combined = best.combined;
  const reachedTarget = combined >= target;
  const sportLabel = allSports
    ? [...new Set(picked.map((row) => row.sportLabel))].join(' + ')
    : BUILD_SPORT_LABELS[LEAGUES[requestedSport]?.sport] || requestedSport;
  // An all-sports ask can land on football only. That slip can still carry a
  // sporty code when every leg has a verified SportyBet market and outcome.
  let bookingCode = null;
  let bookingCodeMessage =
    'No native SportyBet code was created: the selected sports and markets are not all verified as SportyBet-bookable.';
  if (picked.every((row) => row.sportySelection)) {
    try {
      bookingCode = await createSportyBetBookingCode(picked.map((row) => row.sportySelection));
      bookingCodeMessage = 'Native SportyBet booking code created.';
    } catch (error) {
      logError('SportyBet booking code creation failed:', error);
      bookingCodeMessage = String(error?.message || 'SportyBet could not create the booking code.');
    }
  }
  const note = [
    !reachedTarget ? 'Target not reached; no weaker picks were added to force the odds higher.' : '',
    allSports
      ? singleSport
        ? `Only one sport had priced events in this window (${sportLabel}), so every leg is ${sportLabel}.`
        : 'The shortlist includes picks from more than one sport.'
      : '',
    'Non-football picks use moneyline prices only. Market prices are not guarantees, and recent form or injury coverage is not available for every sport.',
  ]
    .filter(Boolean)
    .join(' ');

  return json({
    target,
    combined: Number(combined.toFixed(2)),
    reachedTarget,
    picks: picked,
    // The feed calls football "soccer"; the rest of the app calls it football.
    sport: singleSport ? (sports[0] === 'soccer' ? 'football' : sports[0]) : requestedSport,
    sportLabel,
    startDay,
    endDay,
    fixtures: pool.length,
    considered: candidates.length,
    bookingCode,
    bookingCodeMessage,
    note,
  });
}

// A slip the punter shaped by hand: only the book's own selection ids travel,
// so the code is minted from real SportyBet markets and nothing else.
async function handleRebuild(request) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request, MAX_SLIP_BODY);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const rows = Array.isArray(body.selections) ? body.selections : [];
  if (!rows.length || rows.length > MAX_SHARE_SELECTIONS) {
    return json({ error: `Keep between 1 and ${MAX_SHARE_SELECTIONS} legs on a slip` }, 400);
  }
  const selections = [];
  for (const row of rows) {
    const eventId = String(row?.eventId || '');
    const marketId = String(row?.marketId || '');
    const outcomeId = String(row?.outcomeId || '');
    if (!/^[A-Za-z0-9:_-]{3,64}$/.test(eventId)) {
      return json({ error: 'One of the legs is not a SportyBet fixture' }, 400);
    }
    if (!/^\d{1,6}$/.test(marketId) || !/^[A-Za-z0-9._-]{1,32}$/.test(outcomeId)) {
      return json({ error: 'One of the legs is not a SportyBet market' }, 400);
    }
    selections.push({
      eventId,
      marketId,
      specifier: row?.specifier ? String(row.specifier).slice(0, 64) : null,
      outcomeId,
    });
  }
  try {
    const bookingCode = await createSportyBetBookingCode(selections);
    return json({ bookingCode, legs: selections.length, selections });
  } catch (error) {
    // The book may have moved one leg since the builder quoted it. Drop exactly
    // the refused legs, mint again, and tell the punter what came off.
    const rejected = Array.isArray(error?.rejectedIndexes) ? error.rejectedIndexes.slice(0, selections.length) : [];
    if (rejected.length && rejected.length < selections.length) {
      const kept = selections.filter((_, index) => !rejected.includes(index));
      try {
        const bookingCode = await createSportyBetBookingCode(kept);
        return json({
          bookingCode,
          legs: kept.length,
          selections: kept,
          dropped: rejected,
          note: `SportyBet had moved ${rejected.length} leg(s); the code was created without them.`,
        });
      } catch (retryError) {
        logError('SportyBet rebuild retry failed:', retryError);
        return json({ error: String(retryError?.message || 'SportyBet could not create the booking code.') }, 422);
      }
    }
    logError('SportyBet rebuild failed:', error);
    return json({ error: String(error?.message || 'SportyBet could not create the booking code.') }, 422);
  }
}

/* ------------------------------------------------- editor: re-price a slip */

/**
 * A saved conversation keeps only what the punter can see: the fixture, the
 * market's name, the pick's name and the price it was quoted at. Provider
 * selection ids are never stored, so reopening the editor asks SportyBet what
 * those legs are worth now and rebuilds the ids the booking code needs.
 *
 * A leg whose market or pick has disappeared stays on the slip, marked
 * unavailable, instead of being quietly re-pointed at a different outcome.
 */
async function handleReprice(request) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request, MAX_SLIP_BODY);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const rows = Array.isArray(body.legs) ? body.legs : [];
  if (!rows.length || rows.length > MAX_SHARE_SELECTIONS) {
    return json({ error: `Re-price between 1 and ${MAX_SHARE_SELECTIONS} legs` }, 400);
  }
  const safer = body.safer === true;
  const legs = rows.map((row) => ({
    eventId: String(row?.eventId || ''),
    market: String(row?.market || '').slice(0, 80),
    pick: String(row?.pick || '').slice(0, 80),
    // Kept for the team-name result markets, so a relabelled tree can still be
    // resolved through the fixture's own sides.
    event: String(row?.event || '').slice(0, 120),
  }));
  const nativeId = (eventId) => {
    const id = eventId.startsWith('sporty:') ? eventId.slice('sporty:'.length) : eventId;
    return /^sr:match:\d{3,}$/.test(id) ? id : null;
  };

  // The safer twin keeps each fixture but swaps in its most likely priced
  // outcome, within a band that excludes both longshots and near-certainties
  // the book will not offer a usable price on.
  const trees = new Map();
  const repriced = [];
  // Read together first, so a long slip does not wait for one match at a time.
  await mapLimit([...new Set(legs.map((leg) => nativeId(leg.eventId)).filter(Boolean))], 6, (id) =>
    sportyEventTree(id).catch(() => null),
  );
  for (const leg of legs) {
    const id = nativeId(leg.eventId);
    if (!id) {
      repriced.push({ found: false, reason: 'That leg is not a SportyBet fixture any more' });
      continue;
    }
    let tree = trees.get(id);
    if (!tree) {
      try {
        tree = await sportyEventTree(id);
      } catch {
        // The book drops the odd request in a burst; one retry separates a
        // transient miss from a market that really is gone.
        try {
          await new Promise((resolve) => setTimeout(resolve, PAUSES.reprice));
          tree = await sportyEventTree(id);
        } catch {
          repriced.push({
            found: false,
            retryable: true,
            reason: 'SportyBet did not return this fixture’s markets',
          });
          continue;
        }
      }
      trees.set(id, tree);
    }
    // Same rule as the accuracy builder, in its wider mode; a leg that is
    // already the safest pick is simply re-priced.
    const exact = ticketMarket(tree, { market: leg.market, selection: leg.pick, event: leg.event });
    const matched = safer
      ? saferPick({ eventId: leg.eventId, event: leg.event, market: leg.market, pick: leg.pick }, tree, {
          mode: 'mostLikely',
        }) || exact
      : exact;
    if (!matched) {
      repriced.push({ found: false, reason: 'That market or pick is no longer listed' });
      continue;
    }
    const { market, outcome } = matched;
    const probabilities = marketFair(market);
    const selection = (row) => ({
      eventId: id,
      marketId: market.id,
      specifier: market.specifier ?? null,
      outcomeId: row.id,
    });
    const fairOf = (row) => {
      const index = market.outcomes.indexOf(row);
      return Number.isFinite(probabilities?.[index]) ? Number((probabilities[index] * 100).toFixed(1)) : null;
    };
    repriced.push({
      found: true,
      safer,
      eventId: `sporty:${id}`,
      market: market.desc || leg.market,
      pick: outcome.desc,
      price: outcome.odds,
      fair: fairOf(outcome),
      oddsUpdated: memoTimestamp(`sportytree:${id}`) || null,
      sportySelection: selection(outcome),
      alternatives: market.outcomes
        .filter((row) => row !== outcome)
        .slice(0, 6)
        .map((row) => ({
          market: market.desc || leg.market,
          pick: row.desc,
          price: row.odds,
          fair: fairOf(row),
          sportySelection: selection(row),
        })),
    });
  }
  const found = repriced.filter((leg) => leg.found);
  return json({
    legs: repriced,
    safer,
    repriced: found.length,
    missing: repriced.length - found.length,
    // The joint chance the whole slip wins, from the fair probabilities of the
    // picks actually returned — the number that makes "safer" concrete.
    joint: found.length
      ? Number((found.reduce((total, leg) => total * (Number(leg.fair) / 100 || 0), 1) * 100).toFixed(1))
      : null,
  });
}

/**
 * Adds the streak rules to each leg. The chance stays the book's own; only the
 * order in which games are taken changes. Form is read for games with one big
 * club, because whether that club is scoring decides the leg.
 */
async function rankStreakLegs(candidates, pool, env) {
  const priced = new Set(candidates.map((row) => row.eventId));
  const events = pool.filter((event) => priced.has(event.id));
  const needForm = events
    .filter((event) => formSide(event) && contextKeysFor(event).length)
    .slice(0, STREAK_LIMITS.formLookups);
  const contexts = new Map();
  await mapLimit(needForm, 4, async (event) => {
    contexts.set(event.id, await fetchMatchContext(event, { corners: false }).catch(() => null));
  });
  // A rule that the settled record shows does not help is switched off.
  const rulePoints = await streakRulePointsFor(env);
  const reads = new Map(events.map((event) => [event.id, streakRead(event, contexts.get(event.id))]));
  return candidates.map((row) => {
    const read = reads.get(row.eventId);
    if (!read?.note && !read?.rule) return row;
    const points = read.rule ? (rulePoints[read.rule] ?? read.points) : read.points;
    return {
      ...row,
      streakPoints: points,
      streakRule: read.rule || null,
      streakGoals: read.goals ?? null,
      marketNote: read.note,
    };
  });
}

async function handleBuild(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }

  const requestedStart = String(body.startDay || body.day || '').slice(0, 10);
  const requestedEnd = String(body.endDay || requestedStart).slice(0, 10);
  const marketPreference = String(body.marketPreference || 'any');
  if (!BUILD_MARKET_PREFERENCES.has(marketPreference)) {
    return json({ error: 'Choose a supported market preference' }, 400);
  }
  const minChanceRaw = Number(body.minChance);
  const minChanceGiven = body.minChance !== undefined && body.minChance !== null && body.minChance !== '';
  if (minChanceGiven && !(Number.isFinite(minChanceRaw) && minChanceRaw >= 1 && minChanceRaw <= 99)) {
    return json({ error: 'Give a minimum chance between 1% and 99%' }, 400);
  }
  const minChance = minChanceGiven ? minChanceRaw : null;
  const countedPreference = COUNTED_MARKETS[marketPreference] || null;
  const askedLegs = Math.min(Math.max(Math.floor(Number(body.legs) || 0), 0), MAX_COUNTED_LEGS);
  const legs = askedLegs >= 2 || (askedLegs && marketPreference === 'draw') ? askedLegs : 0;
  // A minimum-chance counted build takes every leg at or above the floor
  // instead of guessing a leg count, so it has no odds target either.
  const chanceCard = Boolean(minChance && countedPreference && !legs);
  // A leg-count ask has no odds target: every leg is the market asked for.
  const target = legs || chanceCard ? 1.2 : Number(body.target);
  if (!(target >= 1.2 && target <= 5000)) {
    return json({ error: 'Give a target price between 1.20 and 5,000' }, 400);
  }
  const profile = body.profile === 'accuracy' ? 'accuracy' : 'standard';
  const leagueTokens = Array.isArray(body.leagues)
    ? [
        ...new Set(
          body.leagues
            .map((value) =>
              String(value || '')
                .toLowerCase()
                .trim(),
            )
            .filter(Boolean),
        ),
      ].slice(0, 8)
    : [];
  const excludedEventIds = new Set(
    (Array.isArray(body.excludeEventIds) ? body.excludeEventIds : []).map((value) => String(value)).slice(0, 60),
  );

  const validDay = (value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  };
  const startDay = requestedStart || lagosDay();
  const endDay = requestedEnd || startDay;
  if (!validDay(startDay) || !validDay(endDay) || endDay < startDay) {
    return json({ error: 'Choose a valid start and end date for the build' }, 400);
  }
  const dayCount = (Date.parse(`${endDay}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) / 86_400_000 + 1;
  if (dayCount > 7) return json({ error: 'A build can cover at most 7 days' }, 400);

  // Only fixtures that can still be booked: a leg that has kicked off cannot
  // go on a pre-match code.
  const bookable = (event) =>
    !event.completed &&
    event.market &&
    event.start &&
    Date.parse(event.start) > Date.now() + 5 * 60 * 1000 &&
    lagosDay(Date.parse(event.start)) >= startDay &&
    lagosDay(Date.parse(event.start)) <= endDay;

  const requestedSport = String(body.sport || 'football').toLowerCase();
  const sportAliases = {
    soccer: 'football',
    basketball: 'nba',
    'american football': 'nfl',
    baseball: 'mlb',
    hockey: 'nhl',
  };
  const buildSport = chanceCard ? 'football' : sportAliases[requestedSport] || requestedSport;
  if (buildSport !== 'football') {
    if (buildSport !== 'all' && !['nba', 'nfl', 'mlb', 'nhl'].includes(buildSport)) {
      return json({ error: `Unsupported build sport "${requestedSport}"` }, 400);
    }
    if (buildSport === 'nba') {
      const nba = await buildNbaSlip({ env, startDay, endDay, target, legs, excludedEventIds });
      if (nba) return json(nba.body, nba.status);
    }
    return buildAcrossSports({
      env,
      target,
      startDay,
      endDay,
      bookable,
      marketPreference,
      profile,
      leagueTokens,
      excludedEventIds,
      requestedSport: buildSport,
    });
  }

  if (marketPreference === 'draw') {
    const draws = await buildDrawSlip({
      env,
      startDay,
      endDay,
      legs: legs || (target > 1.2 ? 0 : DRAW_LIMITS.legs),
      target,
      minChance,
      excludedEventIds,
    });
    return json(draws.body, draws.status);
  }

  if (marketPreference === 'both-teams-card') {
    const list = await buildCardList({ env, startDay, endDay, legs, minChance, excludedEventIds });
    if (list) return json(list.body, list.status);
  }

  const football = await buildFootballSlip({
    env,
    target,
    startDay,
    endDay,
    bookable,
    marketPreference,
    profile,
    leagueTokens,
    excludedEventIds,
    legs,
    minChance,
  });

  return json(football.body, football.status);
}

/* ---------------------------------------------- NBA on SportyBet's prices */

const ESPN_NBA = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';

async function espnNba(path, ttlMs) {
  const cacheKey = `nba:${path}`;
  const held = memoGet(cacheKey);
  if (held) return held;
  const res = await fetchWithTimeout(`${ESPN_NBA}/${path}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`ESPN NBA ${res.status}`);
  const payload = await res.json();
  memoSet(cacheKey, payload, ttlMs);
  return payload;
}

/** ESPN's NBA games for a run of Lagos days. A night in the US falls on the
 * next Lagos morning, so its schedule starts a day earlier. */
async function nbaSchedule(startDay, endDay) {
  const days = [];
  for (let day = addIsoDays(startDay, -1); day <= endDay && days.length < 9; day = addIsoDays(day, 1)) days.push(day);
  const loaded = await mapLimit(days, 4, (day) =>
    espnNba(`scoreboard?dates=${day.replaceAll('-', '')}`, 5 * 60_000).catch((error) => {
      logError('NBA schedule failed:', error);
      return null;
    }),
  );
  return { games: loaded.flatMap((payload) => readNbaGames(payload)), complete: loaded.every(Boolean) };
}

/** NBA games SportyBet has on sale now, and when the list was read. */
async function sportyNbaGames(env) {
  const { at, raws } = await sportyList(env, 'nba');
  return { at, raws: raws.filter((raw) => Number(raw.estimateStartTime) > Date.now() + 5 * 60_000) };
}

const NBA_MORNING_MS = 8 * 60 * 60_000;
const lagosMidnight = (day) => Date.parse(`${day}T00:00:00Z`) - LAGOS_OFFSET_MS;

/** Checked picks for every NBA game on sale. "Tonight" in Lagos runs into the
 * next morning, so a day's games are those before 8am the day after. */
async function nbaCandidates(env, startDay, endDay) {
  const from = startDay === lagosDay() ? Date.now() : lagosMidnight(startDay) + NBA_MORNING_MS;
  const to = lagosMidnight(endDay) + 86_400_000 + NBA_MORNING_MS;
  const [{ at, raws }, schedule, injuries] = await Promise.all([
    sportyNbaGames(env),
    nbaSchedule(startDay, addIsoDays(endDay, 1)),
    espnNba('injuries', 15 * 60_000)
      .then(readNbaInjuries)
      .catch((error) => {
        logError('NBA injuries failed:', error);
        return null;
      }),
  ]);
  const within = (ms) => ms >= from && ms < to;
  const games = raws.filter((raw) => within(Number(raw.estimateStartTime)));
  const rows = games.flatMap((raw) => {
    const start = new Date(Number(raw.estimateStartTime)).toISOString();
    const second =
      findNbaGame(schedule.games, { home: raw.homeTeamName, away: raw.awayTeamName, start })?.second || null;
    const missing = (name) => (injuries ? injuries(name).slice(0, 6) : []);
    const news = injuries
      ? {
          checked: true,
          source: 'ESPN',
          url: 'https://www.espn.com/nba/injuries',
          home: missing(raw.homeTeamName),
          away: missing(raw.awayTeamName),
          against: false,
        }
      : { checked: false, reason: 'The injury list could not be read.' };
    return nbaOptions(raw, second).map((option) => ({
      event: `${raw.homeTeamName} vs ${raw.awayTeamName}`,
      eventId: `sporty:${raw.eventId}`,
      league: 'NBA',
      kickoff: start,
      market: option.market,
      pick: option.pick,
      price: option.odds,
      oddsUpdated: new Date(at).toISOString(),
      fair: Number((option.chance * 100).toFixed(1)),
      probabilityType: second ? `lowest of SportyBet and ${second.book}` : 'SportyBet price only',
      marketRole: 'core',
      marketFamily: option.sportySelection.marketId === '219' ? 'result' : 'handicap',
      source: 'sportybet',
      sport: 'basketball',
      sportLabel: BUILD_SPORT_LABELS.basketball || 'NBA',
      leaguePriority: 0,
      bookmakerCount: second ? 2 : 1,
      sportySelection: option.sportySelection,
      news,
    }));
  });
  return {
    rows,
    games: games.length,
    compared: new Set(rows.filter((row) => row.bookmakerCount > 1).map((row) => row.eventId)).size,
    scheduled: schedule.games.filter((game) => game.state === 'pre' && within(Date.parse(game.start))).length,
  };
}

/** An NBA slip with its own SportyBet code. Null when SportyBet has no NBA
 * game open, so the caller can fall back to other bookmakers' prices. */
async function buildNbaSlip({ env, startDay, endDay, target, legs, excludedEventIds }) {
  let found;
  try {
    found = await nbaCandidates(env, startDay, endDay);
  } catch (error) {
    logError('NBA prices failed:', error);
    return null;
  }
  if (!found.games) return null;
  const allowed = found.rows.filter((row) => !excludedEventIds.has(row.eventId));
  const wanted = Math.min(legs || MAX_BUILD_LEGS, MAX_BUILD_LEGS);
  const choose = (rows) => {
    if (!legs) return chooseBuildShortlist(rows, target, 1)?.picked || [];
    const best = new Map();
    // The likeliest pick from each game, then the likeliest games.
    for (const row of rows)
      if (!best.has(row.eventId) || row.fair > best.get(row.eventId).fair) best.set(row.eventId, row);
    return [...best.values()].sort((a, b) => b.fair - a.fair).slice(0, wanted);
  };
  // Games a second bookmaker has priced come first; the rest only fill in.
  const compared = allowed.filter((row) => row.bookmakerCount > 1);
  const multiply = (rows) => rows.reduce((total, row) => total * row.price, 1);
  let picked = choose(compared);
  if (legs ? picked.length < wanted : multiply(picked) < target) {
    const used = new Set(picked.map((row) => row.eventId));
    picked = legs
      ? [...picked, ...choose(allowed.filter((row) => !used.has(row.eventId)))].slice(0, wanted)
      : choose(allowed);
  }
  if (!picked.length) {
    return {
      status: 404,
      body: {
        error: `SportyBet has ${found.games} NBA game(s) open, but none has a pick that passes the checks: at least 55% likely, and close to what a second bookmaker says.`,
      },
    };
  }
  picked.sort((a, b) => a.kickoff.localeCompare(b.kickoff));
  const combined = multiply(picked);
  let bookingCode = null;
  let bookingCodeMessage = 'Native SportyBet booking code created.';
  try {
    bookingCode = await createSportyBetBookingCode(picked.map((row) => row.sportySelection));
  } catch (error) {
    logError('NBA slip booking failed:', error);
    bookingCodeMessage = String(error?.message || 'SportyBet could not create the booking code.');
  }
  const worth = slipWorth(
    picked.map((row) => ({ odds: row.price, chance: row.fair / 100, sportId: 'sr:sport:2' })),
    await sportyBonusPlan(),
  );
  const alone = picked.filter((row) => row.bookmakerCount < 2).length;
  const closed = Math.max(0, found.scheduled - found.games);
  return {
    status: 200,
    body: {
      worth: worthNumbers(worth, 100),
      newsChecked: picked.filter((row) => row.news.checked).length,
      target: legs ? Number(combined.toFixed(2)) : target,
      legsRequested: legs || null,
      marketPreference: 'any',
      profile: 'accuracy',
      sport: 'nba',
      sportLabel: 'NBA',
      reachedTarget: legs ? picked.length >= wanted : combined >= target,
      winChance: Number((worth.chance * 100).toPrecision(3)),
      day: startDay === endDay ? startDay : null,
      startDay,
      endDay,
      combined: Number(combined.toFixed(2)),
      picks: picked,
      considered: found.rows.length,
      fixtures: found.games,
      bookingCode,
      bookingCodeMessage,
      gamesNotOpen: closed,
      note: `SportyBet's own NBA prices, each compared with a second bookmaker and using the lower chance.${alone ? ` ${alone} pick(s) had no second price yet, so they rest on SportyBet alone.` : ''}${closed ? ` ${closed} more NBA game(s) in this window are not open on SportyBet yet.` : ''} Recent form is not used: it is already in the price. NBA picks are not scored in the track record yet.`,
    },
  };
}

/** Which scheduled NBA games SportyBet has opened. */
async function handleGamesOpen(env) {
  const startDay = lagosDay();
  const endDay = addIsoDays(startDay, 2);
  try {
    const [{ raws }, schedule] = await Promise.all([sportyNbaGames(env), nbaSchedule(startDay, endDay)]);
    const open = raws.map((raw) => ({
      home: raw.homeTeamName,
      away: raw.awayTeamName,
      start: new Date(Number(raw.estimateStartTime)).toISOString(),
    }));
    const games = schedule.games
      .filter((game) => game.state === 'pre' && Date.parse(game.start) > Date.now() + 5 * 60_000)
      .map(({ home, away, start }) => ({
        event: `${home} vs ${away}`,
        start,
        open: Boolean(findNbaGame(open, { home, away, start })),
      }))
      .sort((a, b) => a.start.localeCompare(b.start));
    return json({ sport: 'NBA', games, open: games.filter((game) => game.open).length, complete: schedule.complete });
  } catch (error) {
    logError('Games-open check failed:', error);
    return json({ error: listErrorText(error) }, 502);
  }
}

/* ------------------------------------------------------------ draw finder */

const RESULT_DAYS = 28;
const RESULT_TTL_SECONDS = 40 * 86_400;

const resultsKey = (day) => `sport-analyst:cache:results:v1:${day}`;

/** Saved results for one Lagos day, or null when they were never collected. */
async function savedResults(env, day) {
  const cacheKey = `results:${day}`;
  const held = memoGet(cacheKey);
  if (held) return held;
  const store = storeFromEnv(env);
  const rows = store?.getJson ? await store.getJson(resultsKey(day)).catch(() => null) : null;
  if (!Array.isArray(rows)) return null;
  memoSet(cacheKey, rows, 6 * 60 * 60_000);
  return rows;
}

/** Collects one day of finished matches from SportyBet's own results. */
async function collectResults(env, day) {
  const start = Date.parse(`${day}T00:00:00Z`) - LAGOS_OFFSET_MS;
  const events = await fetchSportyResults(start, start + 86_400_000);
  const rows = resultRows(events).filter((row) => !THIN_COMPETITION.test(row[4]));
  if (!rows.length) throw new Error(`SportyBet sent no results for ${day}`);
  memoSet(`results:${day}`, rows, 6 * 60 * 60_000);
  const store = storeFromEnv(env);
  if (store?.setJsonEx) await store.setJsonEx(resultsKey(day), rows, RESULT_TTL_SECONDS);
}

const formDays = () => {
  const today = lagosDay();
  return Array.from({ length: RESULT_DAYS }, (_, index) => addIsoDays(today, -(index + 1)));
};

/** The daily job collects a few missing days, slowly. Reading four weeks at
 * once takes over 90 requests, which is what made SportyBet limit the site. */
const RESULT_DAYS_A_RUN = 6;
async function collectMissingResults(env, pauseMs = PAUSES.resultDays) {
  let collected = 0;
  for (const day of formDays()) {
    if (collected >= RESULT_DAYS_A_RUN) break;
    if (await savedResults(env, day)) continue;
    if (collected) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    try {
      await collectResults(env, day);
      collected += 1;
    } catch (error) {
      logError('Past results failed:', error);
      break;
    }
  }
  return collected;
}

/** Recent form for every league SportyBet covers, from the days collected so
 * far. Background only, so nobody waits for it. */
async function recentFormBook(env) {
  const rows = (await mapLimit(formDays(), 6, (day) => savedResults(env, day))).filter(Boolean);
  return { book: formBook(rows), matches: rows.flat().length, days: rows.length };
}

/** Every draw on sale from startDay to endDay, likeliest first. */
async function drawPool(env, startDay, endDay) {
  const { at, raws, partial = false } = await sportyList(env, 'football');
  const soon = Date.now() + 5 * 60_000;
  const options = [];
  for (const raw of raws) {
    const kickoff = Number(raw.estimateStartTime);
    if (!(kickoff > soon) || lagosDay(kickoff) < startDay || lagosDay(kickoff) > endDay) continue;
    const category = raw.sport?.category;
    const league = [category?.name, category?.tournament?.name].filter(Boolean).join(' · ');
    // Small leagues stay in: that is where draws are priced likeliest.
    if (THIN_COMPETITION.test(league) || isVirtualRow(raw, league)) continue;
    const option = drawOption(raw, league);
    if (option) options.push({ ...option, at });
  }
  return Object.assign(rankDraws(options), { partial });
}

const drawPick = (option, extra = {}) => ({
  eventId: `sporty:${option.eventId}`,
  event: `${option.home} vs ${option.away}`,
  home: option.home,
  away: option.away,
  league: option.league,
  kickoff: option.kickoff,
  sport: 'football',
  source: 'sportybet',
  market: '1X2',
  pick: 'Draw',
  price: option.odds,
  oddsUpdated: new Date(option.at).toISOString(),
  fair: Number((option.chance * 100).toFixed(1)),
  probabilityType: 'de-vigged probability',
  sportySelection: { eventId: option.eventId, marketId: '1', specifier: null, outcomeId: '2' },
  ...extra,
});

const drawFixture = (option) => ({
  eventId: option.eventId,
  event: `${option.home} vs ${option.away}`,
  home: option.home,
  away: option.away,
  league: option.league,
  kickoff: option.kickoff,
  market: {
    home: Number(option.homeChance.toFixed(4)),
    draw: Number(option.chance.toFixed(4)),
    away: Number(option.awayChance.toFixed(4)),
    over25: option.under25 ? Number((1 - option.under25).toFixed(4)) : null,
    btts: null,
  },
});

/** The matches likeliest to see both teams carded, to be added by hand: a bet
 * SportyBet has stopped selling. Null when it is selling it, so the ordinary
 * builder can make a code. */
async function buildCardList({ env, startDay, endDay, legs, minChance, excludedEventIds }) {
  let raws;
  let partial;
  try {
    ({ raws, partial } = await sportyList(env, 'cards'));
  } catch (error) {
    logError('Card prices failed:', error);
    return { status: 502, body: { error: listErrorText(error) } };
  }
  const soon = Date.now() + 5 * 60_000;
  const matches = raws.filter((raw) => {
    const kickoff = Number(raw.estimateStartTime);
    const league = [raw.sport?.category?.name, raw.sport?.category?.tournament?.name].filter(Boolean).join(' · ');
    return kickoff > soon && lagosDay(kickoff) >= startDay && lagosDay(kickoff) <= endDay && !isVirtualRow(raw, league);
  });
  if (matches.some(sellsBothCarded)) return null;
  const pool = matches
    .map((raw) =>
      cardOption(raw, [raw.sport?.category?.name, raw.sport?.category?.tournament?.name].filter(Boolean).join(' · ')),
    )
    .filter((option) => option && !excludedEventIds.has(`sporty:${option.eventId}`))
    .sort((a, b) => b.chance - a.chance);
  const enough = pool.filter((option) => !minChance || option.chance * 100 >= minChance);
  if (!enough.length) {
    const best = pool.length ? ` The likeliest is ${Math.round(pool[0].chance * 100)}%.` : '';
    return {
      status: 404,
      body: {
        error: pool.length
          ? `No match reaches a ${minChance}% chance of both teams getting a card on those days.${best}`
          : 'No match on those days has card prices yet. SportyBet adds them a few days ahead, mostly for English football.',
      },
    };
  }
  const chosen = enough
    .slice(0, Math.min(legs || (minChance ? CARD_LIMITS.maxLegs : CARD_LIMITS.legs), CARD_LIMITS.maxLegs))
    .sort((a, b) => a.kickoff.localeCompare(b.kickoff));
  const picks = await withTeamNews(
    env,
    chosen.map((option) => ({
      eventId: `sporty:${option.eventId}`,
      event: `${option.home} vs ${option.away}`,
      home: option.home,
      away: option.away,
      league: option.league,
      kickoff: option.kickoff,
      sport: 'football',
      market: COUNTED_MARKETS['both-teams-card'].label,
      pick: 'Yes',
      price: null,
      fair: Number((option.chance * 100).toFixed(1)),
      probabilityType: "both teams' card prices on SportyBet, multiplied",
      why: cardReasons(option),
    })),
  );
  const chance = chosen.reduce((total, option) => total * option.chance, 1);
  return {
    status: 200,
    body: {
      byHand: true,
      worth: null,
      newsChecked: picks.filter((pick) => pick.news.checked).length,
      target: null,
      legsRequested: legs || null,
      minChance: minChance || null,
      marketLabel: COUNTED_MARKETS['both-teams-card'].label,
      marketPreference: 'both-teams-card',
      profile: 'accuracy',
      sport: 'football',
      reachedTarget: !legs || picks.length >= legs,
      riskyFallback: false,
      winChance: Number((chance * 100).toPrecision(3)),
      day: startDay === endDay ? startDay : null,
      startDay,
      endDay,
      combined: Number((1 / chance).toFixed(2)),
      picks,
      considered: pool.length,
      fixtures: pool.length,
      leagues: [],
      requestedLeagues: [],
      bookingCode: null,
      bookingCodes: [],
      bookingCodeMessage:
        'SportyBet does not sell this bet, so there is no code. Add these games yourself on a bookmaker that does: on Bet9ja open the match, find "Both teams least Cards" and pick 1.',
      note: `The ${picks.length} likeliest of ${pool.length} matches with card prices. Each team's chance of a card comes from SportyBet; multiplied together they are likely a little low, because a strict referee books both sides.${partial ? ` ${PARTIAL_NOTE}` : ''}`,
    },
  };
}

/** How many of a day's likeliest draws go on the record, picked or not. */
const DRAWS_LOGGED = 20;

async function buildDrawSlip({ env, startDay, endDay, legs, target, minChance, excludedEventIds }) {
  let pool;
  try {
    pool = await drawPool(env, startDay, endDay);
  } catch (error) {
    logError('Draw prices failed:', error);
    return { status: 502, body: { error: listErrorText(error) } };
  }
  const excluded = new Set([...excludedEventIds].map((id) => id.replace(/^sporty:/, '')));
  const options = pool.filter(
    (option) => !excluded.has(option.eventId) && (!minChance || option.chance * 100 >= minChance),
  );
  if (!options.length) {
    const floor =
      minChance && pool.length
        ? ` at ${minChance}% or better; the likeliest is ${Math.round(pool[0].chance * 100)}%`
        : '';
    return { status: 404, body: { error: `No draw is on sale on SportyBet for those days${floor}.` } };
  }
  const wanted = Math.min(legs || DRAW_LIMITS.maxLegs, DRAW_LIMITS.maxLegs);
  const chosen = [];
  let product = 1;
  for (const option of options) {
    if (chosen.length >= wanted || (!legs && product >= target)) break;
    chosen.push(option);
    product *= option.odds;
  }

  const [form, plan] = await Promise.all([recentFormBook(env), sportyBonusPlan()]);
  const describe = async (rows) =>
    (
      await withTeamNews(
        env,
        rows.map((option) => drawPick(option)),
      )
    ).map((pick, index) => ({
      ...pick,
      why: drawReasons(rows[index], form.book),
    }));

  // A leg SportyBet refuses is replaced by the next likeliest draw.
  let bookingCode = null;
  let bookingCodeMessage = 'SportyBet could not create the booking code.';
  let replaced = 0;
  let spare = chosen.length;
  for (let round = 0; round < 4 && chosen.length; round += 1) {
    try {
      bookingCode = await createSportyBetBookingCode(chosen.map((option) => drawPick(option).sportySelection));
      bookingCodeMessage = `Native SportyBet booking code created.${replaced ? ` SportyBet closed ${replaced} pick(s) while the code was being made; the next likeliest took their place.` : ''}`;
      break;
    } catch (error) {
      const rejected = Array.isArray(error?.rejectedIndexes) ? error.rejectedIndexes : [];
      if (!rejected.length) {
        logError('Draw slip booking failed:', error);
        bookingCodeMessage = String(error?.message || 'SportyBet could not create the booking code.');
        break;
      }
      for (const index of [...rejected].sort((a, b) => b - a)) {
        const next = options[spare];
        spare += 1;
        replaced += 1;
        if (next) chosen[index] = next;
        else chosen.splice(index, 1);
      }
    }
  }
  if (!chosen.length) return { status: 502, body: { error: 'SportyBet closed every one of those draws. Try again.' } };

  const picks = (await describe(chosen)).sort((a, b) => a.kickoff.localeCompare(b.kickoff));
  const worth = slipWorth(
    chosen.map((option) => ({
      odds: option.odds,
      chance: option.chance,
      sportId: 'sr:sport:1',
      tournamentId: option.tournamentId,
    })),
    plan,
  );
  const logged = [...new Set([...chosen, ...pool.slice(0, DRAWS_LOGGED)])];
  await recordToLedger(env, {
    source: 'draws',
    code: bookingCode?.code || null,
    picks,
    candidates: logged.map((option) => drawPick(option)),
    fixtures: logged.map(drawFixture),
  });
  const newsChecked = picks.filter((pick) => pick.news.checked).length;
  const average = picks.reduce((total, pick) => total + pick.fair, 0) / picks.length;
  const reachedTarget = legs ? chosen.length >= Math.min(legs, DRAW_LIMITS.maxLegs) : worth.odds >= target;
  const formNote = form.matches
    ? `Recent results come from ${form.matches.toLocaleString('en')} matches on ${form.days} of the last ${RESULT_DAYS} days and are background only: in a test on 38,733 past matches, picking teams that had been drawing did no better than chance, while the bookmaker's draw price held up.`
    : 'Recent results have not been collected yet, so only the prices are shown. They are background only: in a test on 38,733 past matches they did not improve the picks.';
  return {
    status: 200,
    body: {
      worth: worthNumbers(worth, 100),
      newsChecked,
      target: legs ? Number(worth.odds.toFixed(2)) : target,
      legsRequested: legs || null,
      minChance: minChance || null,
      marketLabel: 'Draw',
      marketPreference: 'draw',
      profile: 'accuracy',
      sport: 'football',
      reachedTarget,
      riskyFallback: false,
      winChance: Number((worth.chance * 100).toPrecision(3)),
      day: startDay === endDay ? startDay : null,
      startDay,
      endDay,
      combined: Number(worth.odds.toFixed(2)),
      picks,
      considered: pool.length,
      fixtures: pool.length,
      leagues: [],
      requestedLeagues: [],
      bookingCode,
      bookingCodes: [],
      bookingCodeMessage,
      note: `The ${picks.length} likeliest draws out of ${pool.length} matches in ${new Set(pool.map((option) => option.league)).size} leagues. Each one lands about ${Math.round(average)}% of the time, so expect roughly ${((average / 100) * picks.length).toFixed(1)} of the ${picks.length} to come in. ${formNote} Team news was checked for ${newsChecked} of ${picks.length}; small leagues have no news source.${pool.partial ? ` ${PARTIAL_NOTE}` : ''}`,
    },
  };
}

/** Puts the day's likeliest draws on the record whether or not anyone asks, so
 * the finder is judged on every day and not only the days it was used. */
async function logDailyDraws(env) {
  const day = lagosDay();
  const options = (await drawPool(env, day, day)).slice(0, DRAWS_LOGGED);
  if (!options.length) return 0;
  await recordToLedger(env, {
    source: 'draws-daily',
    code: null,
    picks: options.slice(0, DRAW_LIMITS.legs).map((option) => drawPick(option)),
    candidates: options.map((option) => drawPick(option)),
    fixtures: options.map(drawFixture),
  });
  return options.length;
}

/* ------------------------------------------- planning a slip from a stake */

const BONUS_URL = 'https://www.sportybet.com/api/ng/promotion/v2/bonus/plans/valid';

/** SportyBet's current win-bonus plan, or null when it cannot be read. */
async function sportyBonusPlan() {
  const cached = memoGet('sporty:bonusplan');
  if (cached) return cached.plan;
  let plan = null;
  try {
    const res = await fetchWithTimeout(BONUS_URL, { headers: SPORTYBET_HEADERS });
    if (!res.ok) throw new Error(`SportyBet bonus ${res.status}`);
    plan = readBonusPlan(await res.json());
  } catch (error) {
    logError('SportyBet bonus plan failed:', error);
  }
  memoSet('sporty:bonusplan', { plan }, plan ? 60 * 60_000 : 2 * 60_000);
  return plan;
}

const NEWS_SECONDS = 30 * 60;
const NEWS_RETRY_SECONDS = 5 * 60;

/** Team news, kept in this instance and in the shared store, so the pages are
 * read about twice an hour however many people are building slips. */
function newsReader(env) {
  const store = storeFromEnv(env);
  const reader = memoGet('teamnews:reader');
  if (reader?.store === store) return reader.news;
  const news = createTeamNews({
    fetchText: async (url) => {
      const res = await fetchWithTimeout(url, {
        headers: { accept: 'text/html', 'user-agent': SPORTYBET_HEADERS['user-agent'] },
      });
      if (!res.ok) throw new Error(`${res.status}`);
      return res.text();
    },
    cache: {
      get: async (key) => {
        const held = memoGet(`teamnews:${key}`);
        if (held) return held;
        const shared = store?.getJson ? await store.getJson(`sport-analyst:cache:news:${key}`).catch(() => null) : null;
        if (shared?.teams) memoSet(`teamnews:${key}`, shared, 10 * 60_000);
        return shared?.teams ? shared : null;
      },
      set: async (key, value, failed) => {
        const seconds = failed ? NEWS_RETRY_SECONDS : NEWS_SECONDS;
        memoSet(`teamnews:${key}`, value, seconds * 1000);
        if (store?.setJsonEx) {
          await store
            .setJsonEx(`sport-analyst:cache:news:${key}`, value, seconds)
            .catch((error) => logError('Team news cache write failed:', error));
        }
      },
    },
    onError: logError,
  });
  memoSet('teamnews:reader', { store, news }, 24 * 60 * 60_000);
  return news;
}

/** Adds team news to priced picks. A pick needs home, away (or an event name)
 * and its league label. */
async function withTeamNews(env, rows) {
  const news = newsReader(env);
  return Promise.all(
    rows.map(async (row) => {
      const [home, away] = row.home ? [row.home, row.away] : String(row.event || '').split(' vs ');
      return {
        ...row,
        news: newsForPick(row.sportySelection, await news.forMatch({ home, away, league: row.league })),
      };
    }),
  );
}

const PLAN_PAYOUT = { min: 1.5, max: 50_000 };
/** With this many games covered by team news, the planner uses only those. */
const PLAN_MIN_COVERED = 30;

/** Every usable pick in the window, with the team news already read. */
async function planPool(env, startDay, endDay) {
  const { at, raws } = await sportyList(env, 'football');
  const cacheKey = `plan:${at}:${startDay}:${endDay}`;
  const cached = memoGet(cacheKey);
  if (cached) return cached;
  const soon = Date.now() + 10 * 60_000;
  const games = [];
  for (const raw of raws) {
    const kickoff = Number(raw.estimateStartTime);
    if (!(kickoff > soon) || lagosDay(kickoff) < startDay || lagosDay(kickoff) > endDay) continue;
    const category = raw.sport?.category;
    const league = [category?.name, category?.tournament?.name].filter(Boolean).join(' · ');
    if (THIN_COMPETITION.test(league) || isVirtualRow(raw, league)) continue;
    const options = planOptions(raw, { league });
    if (options.length) games.push({ league, options });
  }
  const withNews = games.filter((game) => newsLeague(game.league));
  let covered = withNews.length >= PLAN_MIN_COVERED;
  let options = await withTeamNews(
    env,
    (covered ? withNews : games).flatMap((game) => game.options),
  );
  // A news page can fail to load. Then the wider list is used, and says so.
  if (covered && new Set(options.filter((row) => row.news.checked).map((row) => row.eventId)).size < PLAN_MIN_COVERED) {
    covered = false;
    options = await withTeamNews(
      env,
      games.flatMap((game) => game.options),
    );
  }
  const pool = {
    games: games.length,
    covered,
    options: options.filter((row) => !row.news.against && (!covered || row.news.checked)),
  };
  memoSet(cacheKey, pool, 2 * 60_000);
  return pool;
}

const planPick = (row) => ({
  event: row.event,
  eventId: row.eventId,
  league: row.league,
  kickoff: row.kickoff,
  market: row.market,
  pick: row.pick,
  label: row.label,
  price: row.odds,
  fair: Number((row.chance * 100).toFixed(1)),
  news: row.news,
  sportySelection: row.sportySelection,
});

const worthNumbers = (worth, stake) => ({
  legs: worth.legs,
  odds: Number(worth.odds.toFixed(2)),
  chance: worth.chance,
  bonusRate: worth.bonus.rate,
  bonusLegs: worth.bonus.qualifying,
  payout: Number(worth.payout.toFixed(2)),
  pays: Math.floor(stake * worth.payout),
  bonusPays: Math.floor(stake * worth.bonus.extra),
  worth: Number(worth.worth.toFixed(1)),
});

const legWorth = (leg) => ({
  odds: leg.odds || 1,
  chance: leg.marketProbability || (leg.odds ? 0.95 / leg.odds : 1),
  sportId: leg.sportId,
  tournamentId: leg.tournamentId,
});

const cleanDay = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : null);

/**
 * Slips for a stake and the amount wanted back, or for the same payout as a
 * code. Nothing is booked here: the answer is a few slips with their real
 * chances, and /api/plan/code books the one chosen.
 */
async function handlePlan(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request, 16 * 1024);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const stake = Number(body.stake ?? 100);
  if (!(stake >= 1 && stake <= 1_000_000)) return json({ error: 'Give a stake between ₦1 and ₦1,000,000.' }, 400);
  const plan = await sportyBonusPlan();

  let original = null;
  let payout = Number(body.win) / stake;
  if (body.code) {
    const code = extractBookingCode(String(body.code)).toUpperCase();
    if (!CODE_SHAPE.test(code)) return json({ error: 'Paste a SportyBet code or share link.' }, 400);
    const resolved = await resolveSportyCode(code).catch(() => null);
    if (!resolved?.ok) return json({ error: resolved?.message || 'SportyBet could not be reached. Try again.' }, 404);
    const worth = slipWorth(resolved.legs.map(legWorth), plan);
    original = { code, ...worthNumbers(worth, stake) };
    payout = worth.payout;
  }
  if (!(payout >= PLAN_PAYOUT.min && payout <= PLAN_PAYOUT.max)) {
    return json(
      {
        error: `The payout has to be between ${PLAN_PAYOUT.min} and ${PLAN_PAYOUT.max.toLocaleString('en')} times the stake.`,
      },
      400,
    );
  }

  const today = lagosDay();
  const startDay = [cleanDay(body.startDay) || today, today].sort().at(-1);
  const latest = addIsoDays(startDay, 6);
  const endDay = [cleanDay(body.endDay) || latest, latest].sort()[0];
  if (endDay < startDay) return json({ error: 'Choose an end date after the start date.' }, 400);
  const excluded = new Set(
    (Array.isArray(body.excludeEventIds) ? body.excludeEventIds : [])
      .slice(0, 300)
      .map((id) => String(id).replace(/^sporty:/, '')),
  );

  let pool;
  try {
    pool = await planPool(env, startDay, endDay);
  } catch (error) {
    logError('Plan prices failed:', error);
    return json({ error: listErrorText(error) }, 502);
  }
  const options = pool.options.filter((row) => !excluded.has(row.sportySelection.eventId));
  const search = (wanted, minChance) => fewestGames(slipsForPayout(options, wanted, { plan, minChance }));
  const found = [
    { id: 'likely', slip: search(payout, PLAN_LIMITS.likely) },
    { id: 'fewer', slip: search(payout, PLAN_LIMITS.longest) },
    // What a tenth of the money would take, for a sense of the trade.
    ...(payout >= 20 ? [{ id: 'smaller', slip: search(payout / 10, PLAN_LIMITS.likely) }] : []),
  ].filter((row) => row.slip);
  const signature = (slip) =>
    slip.picks
      .map((row) => `${row.sportySelection.eventId}|${row.sportySelection.marketId}|${row.sportySelection.outcomeId}`)
      .sort()
      .join();
  const seen = new Set();
  const slips = found
    .filter(({ slip }) => !seen.has(signature(slip)) && seen.add(signature(slip)))
    .map(({ id, slip }) => ({
      id,
      ...worthNumbers(slip, stake),
      picks: slip.picks.map(planPick).sort((a, b) => a.kickoff.localeCompare(b.kickoff)),
    }));
  if (!slips.some((slip) => slip.id !== 'smaller')) {
    return json(
      {
        error: `No slip of up to ${PLAN_LIMITS.maxLegs} sensible picks reaches that payout from ${startDay} to ${endDay}. Try more days or a smaller win.`,
      },
      404,
    );
  }
  return json({
    stake,
    payout: Number(payout.toFixed(2)),
    startDay,
    endDay,
    games: pool.games,
    newsOnly: pool.covered,
    bonusRead: Boolean(plan),
    original,
    slips,
  });
}

/** Books one planned slip, and writes its picks to the track record. */
async function handlePlanCode(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request, 8 * 1024);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const rows = Array.isArray(body.selections) ? body.selections : [];
  if (!rows.length || rows.length > PLAN_LIMITS.maxLegs) return json({ error: 'That slip cannot be booked.' }, 400);
  const selections = rows.map((row) => ({
    eventId: String(row?.eventId || ''),
    marketId: String(row?.marketId || ''),
    specifier: row?.specifier ? String(row.specifier).slice(0, 64) : null,
    outcomeId: String(row?.outcomeId || ''),
  }));
  if (
    selections.some(
      (row) => !/^sr:match:\d{1,20}$/.test(row.eventId) || !/^\d{1,6}$/.test(row.marketId) || !row.outcomeId,
    ) ||
    new Set(selections.map((row) => row.eventId)).size !== selections.length
  ) {
    return json({ error: 'That slip cannot be booked.' }, 400);
  }
  let bookingCode;
  try {
    bookingCode = await createSportyBetBookingCode(selections);
  } catch (error) {
    logError('Planned slip booking failed:', error);
    // Dropping a leg would change what the slip pays, so it is planned again.
    return json({ error: 'SportyBet has changed or closed one of these picks. Make the plan again.' }, 409);
  }
  // Read the code back: its prices are the ones that count.
  const [resolved, plan] = await Promise.all([
    resolveSportyCode(bookingCode.code).catch(() => null),
    sportyBonusPlan(),
  ]);
  if (!resolved?.ok) return json({ bookingCode, slip: null });
  const legs = resolved.legs;
  await recordToLedger(env, {
    source: 'plan',
    code: bookingCode.code,
    picks: legs.map((leg) => ({
      event: `${leg.home} vs ${leg.away}`,
      eventId: `sporty:${leg.eventId}`,
      kickoff: leg.kickoff,
      market: leg.market,
      pick: leg.selection,
      price: leg.odds,
      fair: legWorth(leg).chance * 100,
      sportySelection: leg.sourceSelection,
    })),
    fixtures: legs.map((leg) => ({
      eventId: leg.eventId,
      event: `${leg.home} vs ${leg.away}`,
      home: leg.home,
      away: leg.away,
      league: [leg.country, leg.league].filter(Boolean).join(' · '),
      kickoff: leg.kickoff,
    })),
  });
  const stake = Number(body.stake) >= 1 ? Number(body.stake) : 100;
  return json({ bookingCode, slip: worthNumbers(slipWorth(legs.map(legWorth), plan), stake) });
}

/* ------------------------------------------------------- checking my slips */

const MAX_CHECK_CODES = 12;

/** Open slips side by side: worth, shared matches, prices and team news. */
/** Moving to a new phone. The copy arrives locked and leaves locked. */
async function handleSync(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  const store = storeFromEnv(env);
  if (!store) return json({ error: 'Saving needs the site database, which this copy does not have.' }, 503);
  try {
    const body = await readBody(request, MAX_SYNC_DATA + 1000);
    const sync = createSync({ store });
    if (body.action === 'load') return json(await sync.load(body.id));
    if (body.action === 'remove') return json(await sync.remove(body.id));
    if (body.action !== 'save') return json({ error: 'Not found' }, 404);
    return json(await sync.save(body, request.headers.get('CF-Connecting-IP') || 'unknown-client'));
  } catch (error) {
    if (error.status) return json({ error: error.message }, error.status);
    if (/too large/i.test(error.message)) {
      return json({ error: 'There is too much to save. Delete some old chats first.' }, 413);
    }
    logError('Sync failed:', error);
    return json({ error: 'That could not be saved just now. Try again in a minute.' }, 502);
  }
}

async function handleSlipsCheck(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const codes = [
    ...new Set(
      (Array.isArray(body.codes) ? body.codes : []).map((code) => extractBookingCode(String(code)).toUpperCase()),
    ),
  ].filter((code) => CODE_SHAPE.test(code));
  if (!codes.length) return json({ error: 'Add a SportyBet code first.' }, 400);
  if (codes.length > MAX_CHECK_CODES) return json({ error: `Check up to ${MAX_CHECK_CODES} slips at a time.` }, 400);
  const plan = await sportyBonusPlan();
  const news = newsReader(env);
  const slips = await mapLimit(codes, 3, async (code) => {
    let resolved;
    try {
      resolved = await resolveSportyCode(code);
    } catch (error) {
      logError('Slip check lookup failed:', error);
      return { code, error: 'SportyBet could not be reached.', retry: true, legs: [] };
    }
    if (!resolved.ok) return { code, error: resolved.message, legs: [] };
    const legs = await Promise.all(
      resolved.legs.map(async (leg) => {
        const started = Date.parse(leg.kickoff) <= Date.now();
        const league = [leg.country, leg.league].filter(Boolean).join(' · ');
        const football = leg.sportId === 'sr:sport:1';
        return {
          eventId: leg.eventId,
          event: `${leg.home} vs ${leg.away}`,
          league,
          kickoff: leg.kickoff,
          label: `${leg.market}: ${leg.selection}`,
          price: leg.odds,
          chance: leg.marketProbability,
          selection: leg.sourceSelection,
          started,
          open: !started && leg.open,
          result: leg.result,
          news:
            started || !football
              ? null
              : newsForPick(leg.sourceSelection, await news.forMatch({ home: leg.home, away: leg.away, league })),
        };
      }),
    );
    const kickoffs = legs
      .map((leg) => leg.kickoff)
      .filter(Boolean)
      .sort();
    const status = legs.some((leg) => leg.result === 'lost')
      ? 'lost'
      : legs.every((leg) => ['won', 'void'].includes(leg.result))
        ? 'won'
        : legs.some((leg) => leg.started)
          ? 'running'
          : 'waiting';
    return {
      code,
      status,
      firstKickoff: kickoffs[0] || null,
      lastKickoff: kickoffs.at(-1) || null,
      // Prices settle or go live after kickoff, so worth is a pre-match number.
      worth: status === 'waiting' ? worthNumbers(slipWorth(resolved.legs.map(legWorth), plan), 100) : null,
      legs,
    };
  });
  // My slips asks for one more look an hour before kickoff, page open or not.
  const watch = body.watch === true && kickoffWatch(env);
  if (watch) {
    try {
      const phone = cleanSubscription(body.subscription);
      await watch.add(
        slips
          .filter((slip) => slip.status === 'waiting')
          .map((slip) => {
            const streakLegs = slip.legs.filter((leg) => isStreakMarket(leg.selection?.marketId));
            const ahead = slip.legs.filter((leg) => !leg.started);
            return {
              code: slip.code,
              starts: slip.firstKickoff,
              prices: Object.fromEntries(slip.legs.map((leg) => [leg.eventId, leg.price])),
              streak: streakLegs.length
                ? {
                    chance: slip.worth?.chance ?? null,
                    odds: Number(ahead.reduce((total, leg) => total * (leg.price || 1), 1).toFixed(2)),
                    riskiest: [...ahead]
                      .filter((leg) => leg.chance > 0)
                      .sort((a, b) => a.chance - b.chance)
                      .slice(0, 2)
                      .map((leg) => ({ event: leg.event, pick: leg.label, chance: leg.chance })),
                  }
                : null,
            };
          }),
        phone && (await subscriptionId(phone)),
      );
      for (const slip of slips) slip.recheck = slip.status === 'won' ? null : await watch.result(slip.code);
    } catch (error) {
      logError('Kickoff watch failed:', error);
    }
  }
  const open = slips.filter((slip) => ['waiting', 'running'].includes(slip.status));
  return json({
    slips,
    overlaps: slipOverlaps(
      open.map((slip) => ({ code: slip.code, legs: slip.legs.filter((leg) => leg.result === 'pending') })),
    ),
    checkedAt: new Date().toISOString(),
  });
}

// The football builder: the wide SportyBet feed and the tracked leagues, the
// market trees, the quality floor, trimming, alternatives and the ledger.
async function buildFootballSlip({
  env,
  target,
  startDay,
  endDay,
  bookable,
  marketPreference,
  profile,
  leagueTokens,
  excludedEventIds,
  legs = 0,
  minChance = null,
}) {
  // The wide SportyBet feed covers the complete date window in one bounded scan.
  let wide = [];
  let wideFailed = false;
  try {
    wide = (await fetchSportyFootballRange(env, startDay, endDay)).filter(bookable);
  } catch (error) {
    wideFailed = true;
    logError('SportyBet wide football feed failed:', error);
  }
  let tracked = [];
  if (wide.length < 12) {
    const packs = await Promise.all(
      FOOTBALL_LEAGUES.map(async (key) => {
        try {
          const { events } = await loadEventsCached(env, key);
          return events.map((event) => ({ ...event, leagueLabel: LEAGUES[key].label, league: key }));
        } catch {
          return [];
        }
      }),
    );
    tracked = packs.flat().filter(bookable);
  }
  const byId = new Map();
  for (const event of [...tracked, ...wide]) if (!byId.has(event.id)) byId.set(event.id, event);
  const leagueMatches = (event) => {
    if (!leagueTokens.length) return true;
    const label = `${event.leagueLabel || ''} ${LEAGUES[event.league]?.label || ''}`.toLowerCase();
    return leagueTokens.some((token) => {
      if (Boolean(LEAGUES[token]) && event.league === token) return true;
      // "Champions League" in the UEFA sense, not the AFC or CAF version.
      if (UEFA_CUP_TOKENS.has(token)) return label.includes(`uefa ${token}`);
      if (LEAGUE_KEY_ALIASES[token] && event.league === LEAGUE_KEY_ALIASES[token]) return true;
      return label.includes(token);
    });
  };
  const pool = [...byId.values()].filter(
    (event) =>
      leagueMatches(event) &&
      !isVirtualGame(event) &&
      !excludedEventIds.has(String(event.id)) &&
      !excludedEventIds.has(String(event.id).replace(/^sporty:/, '')),
  );
  if (!pool.length) {
    const when = startDay === endDay ? startDay : `${startDay} through ${endDay}`;
    const scope = leagueTokens.length ? ` in ${leagueTokens.join(', ')}` : '';
    if (wideFailed) {
      return {
        status: 502,
        body: { error: `SportyBet did not send its match list${scope} from ${when}. Try again in a moment.` },
      };
    }
    return {
      status: 404,
      body: { error: `No football fixtures left to book${scope} from ${when}. Try a later date.` },
    };
  }

  const streakMode = marketPreference === 'three-in-a-row-no';
  let marketTreeFailures = 0;
  const fixtureContexts = new Map();
  // What each fixture offered, kept so a risky pass needs no new fetches.
  const pricedFixtures = [];
  // A card slip takes its odds from the one market feed, and a streak slip
  // does the same: the feed carries the whole streak market in a few pages,
  // while one market-tree fetch per game trips SportyBet's rate limiter on
  // the live host. Neither spends market-tree budget it would not use.
  const counted = legs || minChance ? COUNTED_MARKETS[marketPreference] || null : null;
  const cardMode = Boolean(counted);
  const treeBudget = marketPreference === 'both-teams-card' ? BUILD_CARD_TREE_BUDGET : BUILD_TREE_BUDGET;
  const eventChoices =
    cardMode || streakMode
      ? []
      : await mapLimit(
          // Market trees are one fetch each, so spend them on the fixtures where the
          // book is most decided (strongest de-vigged favourite), not the earliest.
          pool
            .slice()
            .sort((a, b) => favouriteStrength(b) - favouriteStrength(a))
            .slice(0, treeBudget),
          6,
          async (event) => {
            const nativeEventId =
              event.source === 'sportybet' && /^sporty:sr:match:\d+$/.test(event.id)
                ? event.id.slice('sporty:'.length)
                : null;
            if (nativeEventId) {
              try {
                const tree = await sportyEventTree(nativeEventId);
                const marketEvent = {
                  ...event,
                  oddsUpdated: memoTimestamp(`sportytree:${nativeEventId}`) || event.oddsUpdated,
                };
                fixtureContexts.set(nativeEventId, fixtureMarketContext(event, tree));
                pricedFixtures.push({ event: marketEvent, tree });
                const options = buildMarketOptions(marketEvent, tree, marketPreference, profile);
                if (options.length) return options;
              } catch (error) {
                marketTreeFailures += 1;
                logError('SportyBet build market lookup failed:', error);
              }
            }
            if (marketPreference !== 'any') return [];
            pricedFixtures.push({ event, tree: null });

            const sides = event.hasDraw ? ['home', 'draw', 'away'] : ['home', 'away'];
            let bestSide = null;
            for (const side of sides) {
              const fair = event.market.consensus[side];
              if (!Number.isFinite(fair)) continue;
              if (!bestSide || fair > bestSide.fair) {
                bestSide = {
                  side,
                  fair,
                  name: side === 'home' ? event.home.name : side === 'draw' ? 'Draw' : event.away.name,
                  price: event.market.best[side]?.price ?? null,
                };
              }
            }
            if (!bestSide || !bestSide.price || bestSide.fair < 0.4) return [];
            return [
              {
                event: event.name,
                eventId: event.id,
                oddsUpdated: event.oddsUpdated || null,
                league: event.leagueLabel,
                kickoff: event.start,
                market: 'Match result',
                pick: bestSide.name,
                side: bestSide.side,
                price: bestSide.price,
                fair: Number((bestSide.fair * 100).toFixed(1)),
                lineShop: event.market.lineShop,
                source: event.source,
                sportySelection:
                  event.source === 'sportybet' && /^sporty:sr:match:\d+$/.test(event.id)
                    ? {
                        eventId: event.id.slice('sporty:'.length),
                        marketId: '1',
                        specifier: null,
                        outcomeId: { home: '1', draw: '2', away: '3' }[bestSide.side],
                      }
                    : null,
              },
            ];
          },
        );
  // Several priced options per fixture; the picker still allows only one leg
  // per game so the slip is not correlated with itself.
  let candidates = eventChoices.flat();
  if (streakMode) {
    const poolById = new Map(pool.map((event) => [event.id, event]));
    const guide = marketGuideFor('Any Team To Score 3 or More Goals in a Row');
    candidates = [];
    for (const row of await fetchSportyStreakRows(startDay, endDay, legs)) {
      const event = poolById.get(row.id);
      if (!event || isOpenBigMatch(event)) continue;
      if (!Number.isFinite(row.price) || !(row.price > 1)) continue;
      if (!Number.isFinite(row.fair) || row.fair < 40) continue;
      candidates.push({
        event: event.name,
        eventId: event.id,
        oddsUpdated: event.oddsUpdated || null,
        league: event.leagueLabel,
        kickoff: event.start,
        market: row.marketLabel,
        pick: row.outcomeName,
        price: row.price,
        fair: row.fair,
        probabilityType: 'de-vigged probability',
        marketRole: 'request-only',
        marketFamily: 'three-in-a-row',
        marketNote: guide?.when || null,
        source: 'sportybet',
        sportySelection: {
          eventId: row.id.slice('sporty:'.length),
          marketId: row.marketId,
          specifier: row.specifier ?? null,
          outcomeId: row.outcomeId,
        },
      });
    }
    candidates = await rankStreakLegs(candidates, pool, env);
    // Compare the fitted streak model with the book's No chance when it is ready.
    const streakModel = await ledgerStreakModel(env);
    if (streakModel?.fitted) {
      candidates = candidates.map((row) => {
        const event = poolById.get(row.eventId);
        const chance = streakModelChance(streakModel, {
          goals: row.streakGoals,
          home: event?.home?.name || null,
          away: event?.away?.name || null,
          league: row.league || null,
        });
        if (chance === null) return row;
        const no = /\bno\b/i.test(String(row.pick || ''));
        const bookNo = no ? row.fair : 100 - row.fair;
        return { ...row, streakModelChance: chance, streakValue: chance - bookNo >= 5 };
      });
    }
  }
  let countedNote = '';
  if (counted) {
    const countedRows = await fetchSportyMarketRange(startDay, endDay, counted.id, counted.side).catch((error) => {
      logError('SportyBet counted market feed failed:', error);
      countedNote = ` The market feed could not be read: ${String(error?.message || error).slice(0, 120)}.`;
      return [];
    });
    const soon = Date.now() + 5 * 60 * 1000;
    candidates = countedRows
      .filter(
        (row) =>
          Number.isFinite(row.fair) &&
          Date.parse(row.start) > soon &&
          !isVirtualGame(row) &&
          !excludedEventIds.has(row.id) &&
          !excludedEventIds.has(String(row.id).replace(/^sporty:/, '')) &&
          leagueMatches({ ...row, league: null }),
      )
      .map((row) => ({
        event: row.name,
        eventId: row.id,
        oddsUpdated: null,
        league: row.leagueLabel,
        kickoff: row.start,
        market: row.marketLabel,
        pick: counted.side === 'over' ? row.outcomeName : 'Yes',
        price: row.price,
        fair: row.fair,
        probabilityType: 'de-vigged probability',
        marketRole: 'situational',
        marketFamily: counted.family,
        marketNote: counted.note,
        source: 'sportybet',
        sportySelection: {
          eventId: row.id.slice('sporty:'.length),
          marketId: row.marketId,
          specifier: row.specifier ?? null,
          outcomeId: row.outcomeId,
        },
      }));
    // The market feed sometimes lists fixtures without the market block, which
    // depends on the caller's network. The per-fixture market tree is the
    // reliable source for those fixtures.
    const fromTree = async (event) => {
      const nativeId =
        event.source === 'sportybet' && /^sporty:sr:match:\d+$/.test(event.id)
          ? event.id.slice('sporty:'.length)
          : null;
      if (!nativeId) return [];
      const tree = await sportyEventTree(nativeId).catch(() => null);
      if (!tree) return [];
      return tree
        .filter((market) => String(market.id) === String(counted.id))
        .map((market) => {
          const outcomes = market.outcomes || [];
          const index = outcomes.findIndex((outcome) =>
            counted.side === 'over' ? /^over\b/.test(outcomeKey(outcome.desc)) : outcomeKey(outcome.desc) === 'yes',
          );
          const outcome = outcomes[index];
          if (!outcome || !(outcome.odds > 1)) return null;
          const fair = marketFair(market)?.[index];
          if (!Number.isFinite(fair)) return null;
          if (!(event.start && Date.parse(event.start) > soon)) return null;
          return {
            event: event.name,
            eventId: event.id,
            oddsUpdated: event.oddsUpdated || null,
            league: event.leagueLabel,
            kickoff: event.start,
            market: market.desc,
            pick: outcome.desc,
            price: outcome.odds,
            fair: Number((fair * 100).toFixed(1)),
            probabilityType: 'de-vigged probability',
            marketRole: 'situational',
            marketFamily: counted.family,
            marketNote: counted.note,
            source: 'sportybet',
            sportySelection: {
              eventId: nativeId,
              marketId: String(market.id),
              specifier: market.specifier ?? null,
              outcomeId: String(outcome.id),
            },
          };
        })
        .filter(Boolean);
    };
    if (counted.side === 'over') {
      // Over/Under lines are only worth a leg at 1.20 or more, and the safest
      // such line on each game is the one the builder takes first.
      candidates = candidates.filter((row) => row.price >= BUILD_MIN_LEG_PRICE);
      const priced = new Set(candidates.map((row) => row.eventId));
      const missing = [...pool]
        .filter((event) => !priced.has(event.id) && event.start && Date.parse(event.start) > soon)
        .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
        .slice(0, 200);
      if (missing.length) {
        const extra = await mapLimit(missing, 10, (event) => fromTree(event));
        candidates = candidates.concat(extra.flat().filter((row) => row.price >= BUILD_MIN_LEG_PRICE));
      }
    } else if (!candidates.length) {
      const byKickoff = [...pool].sort((a, b) => Date.parse(a.start || 0) - Date.parse(b.start || 0));
      const extra = await mapLimit(byKickoff.slice(0, 200), 10, (event) => fromTree(event));
      candidates = extra
        .flat()
        .filter((row) => !excludedEventIds.has(row.eventId) && leagueMatches({ ...row, league: null }));
    }
    if (!candidates.length && !countedNote) {
      countedNote = ` The market feed listed ${countedRows.length} fixture(s) with this option and no market tree priced it in this window.`;
    }
  }

  // A minimum chance is a hard floor: only legs at or above it go on the slip.
  if (counted && minChance) {
    candidates = candidates.filter((row) => Number.isFinite(row.fair) && row.fair >= minChance);
  }
  // With a chance floor and no named leg count, take every game that clears
  // the floor (one leg per game, strongest first), up to the card-slip cap.
  const chanceMode = Boolean(counted && minChance && !legs);
  if (chanceMode && !candidates.length) {
    const label = counted.label ? counted.label.toLowerCase() : 'counted market';
    return {
      status: 404,
      body: {
        error: `No upcoming ${label} legs were priced at ${minChance}% or higher in this window. Try a lower minimum chance or another date.`,
      },
    };
  }

  // A market the punter asked for by name is their call, so the anti-junk
  // floor only applies when the builder is choosing freely.
  const freeChoice = marketPreference === 'any';
  // Team news comes before any choice. A pick that needs a side missing
  // several regulars is left out while there is anything else to choose.
  const withoutDepleted = (rows) => {
    const kept = freeChoice ? rows.filter((row) => !row.news.against) : rows;
    return kept.length ? kept : rows;
  };
  candidates = withoutDepleted(await withTeamNews(env, candidates));
  const learned = await resultPoints(env);
  // Bet types only compete when the builder chooses freely; warning signs are
  // about the match, so they count whatever bet was asked for.
  candidates = candidates.map((row) => ({
    ...row,
    resultPoints: (freeChoice && learned.types.get(marketKey(row.market))) || 0,
    signPoints: signPoints(signRow(row, fixtureContexts.get(row.sportySelection?.eventId)), learned.signs),
  }));
  // Walk the plausible leg counts and take the fewest that reach the target
  // while every leg still clears the quality floor, so a 5-odds ask is a short
  // slip rather than eight 1.20s. If no count clears the floor, fall back to
  // the one that lands closest to the target.
  const MIN_AVERAGE_FAIR = profile === 'accuracy' ? BUILD_ACCURACY_MIN_FAIR : 55;
  let best = null;
  let closest = null;
  if (!chanceMode) {
    for (let legs = 2; legs <= MAX_BUILD_LEGS; legs += 1) {
      const floor = freeChoice
        ? Math.min(
            Math.max(target ** (1 / legs), profile === 'accuracy' ? BUILD_ACCURACY_MIN_PRICE : BUILD_MIN_LEG_PRICE),
            2.5,
          )
        : 0;
      const attempt = pickForTarget(candidates, target, {
        minPrice: floor,
        maxPrice: freeChoice ? BUILD_MAX_LEG_PRICE : Infinity,
        maxLegs: legs,
      });
      if (attempt.combined < target) continue;
      const excess = attempt.combined / target;
      if (!closest || excess < closest.excess - 1e-9) closest = { ...attempt, excess };
      if (best) continue;
      const averageFair = attempt.picked.reduce((sum, row) => sum + row.fair, 0) / attempt.picked.length;
      if (averageFair >= MIN_AVERAGE_FAIR) best = attempt;
    }
    best = best || closest;
    if (!best) {
      best = pickForTarget(candidates, target, {
        minPrice: freeChoice ? BUILD_MIN_LEG_PRICE : 0,
        maxPrice: freeChoice ? BUILD_MAX_LEG_PRICE : Infinity,
        maxLegs: MAX_BUILD_LEGS,
      });
    }
  }
  // An asked leg count is the contract, not an odds target: take the likeliest
  // exact market from each fixture, one leg per game, up to the count asked.
  let picked;
  let combined;
  if (legs) {
    const onePerEvent = new Map();
    const rank = (row) => row.fair + (row.streakPoints || 0) + (row.signPoints || 0);
    for (const row of [...candidates].sort((a, b) => rank(b) - rank(a))) {
      if (row.eventId && !onePerEvent.has(row.eventId)) onePerEvent.set(row.eventId, row);
    }
    picked = [...onePerEvent.values()].slice(0, legs);
    combined = picked.reduce((product, row) => product * row.price, 1);
  } else if (chanceMode) {
    const onePerEvent = new Map();
    const rank = (row) => row.fair + (row.signPoints || 0);
    for (const row of [...candidates].sort((a, b) => rank(b) - rank(a))) {
      if (row.eventId && !onePerEvent.has(row.eventId)) onePerEvent.set(row.eventId, row);
    }
    picked = [...onePerEvent.values()].slice(0, MAX_CARD_LEGS);
    combined = picked.reduce((product, row) => product * row.price, 1);
  } else {
    picked = best.picked;
    combined = best.combined;
    ({ combined } = tightenSlip(picked, combined, target, candidates));
  }

  // The safe legs ran out before the asked odds. The punter asked for that
  // price, so build it from longer prices (still one leg per fixture) and
  // choose the set with the best chance of landing, flagging the risk.
  let riskyFallback = false;
  let riskyCandidates = [];
  if (combined < target && !legs && !chanceMode) {
    riskyCandidates = pricedFixtures.flatMap(({ event, tree }) =>
      tree ? buildMarketOptions(event, tree, marketPreference, profile, { risky: true }) : feedRiskyOptions(event),
    );
    riskyCandidates = withoutDepleted(await withTeamNews(env, riskyCandidates));
    const risky = pickRiskyForTarget(riskyCandidates, target);
    if (risky) {
      picked = risky.picked;
      ({ combined } = tightenSlip(picked, risky.combined, target, riskyCandidates));
      riskyFallback = true;
    }
  }
  // Goals-model review: the app's usual form-based goals model reads each picked
  // leg. The book de-vig stays the headline chance; the model is a flag. A leg
  // the model strongly disputes is swapped for another priced leg on the same
  // fixture that the model does not dispute.
  const treesByEvent = new Map();
  for (const { event, tree } of pricedFixtures) if (tree) treesByEvent.set(String(event.id), tree);
  const eventsByEvent = new Map(pool.map((event) => [String(event.id), event]));
  const swapPool = [...candidates, ...riskyCandidates];
  const selectionKey = (choice) =>
    [
      String(choice?.sportySelection?.marketId ?? ''),
      String(choice?.sportySelection?.outcomeId ?? ''),
      String(choice?.sportySelection?.specifier ?? ''),
    ].join('|');
  const reviewed = await mapLimit(picked, 4, async (row) => {
    const event = eventsByEvent.get(String(row.eventId));
    if (!event || !contextKeysFor(event).length) return row;
    const context = await fetchMatchContext(event, { corners: false }).catch(() => null);
    if (!context) return row;
    const consensus = resultConsensus(treesByEvent.get(String(event.id)), event);
    const read = goalModelRead(row, event, context, consensus);
    if (!read.model) return row;
    const annotated = { ...row, model: read.model, modelNote: read.note };
    if (!read.disputed) return annotated;
    const options = swapPool
      .filter(
        (candidate) =>
          candidate.eventId === row.eventId &&
          Number.isFinite(Number(candidate.price)) &&
          selectionKey(candidate) !== selectionKey(row),
      )
      .map((candidate) => ({ candidate, read: goalModelRead(candidate, event, context, consensus) }))
      .filter(({ read: optionRead }) => !optionRead.disputed)
      .sort((a, b) => b.candidate.fair - a.candidate.fair);
    const best = options[0];
    if (!best) return annotated;
    return {
      ...best.candidate,
      model: best.read.model,
      modelNote: best.read.note,
      modelSwapped: {
        market: row.market,
        pick: row.pick,
        price: row.price,
        fair: row.fair,
        model: read.model,
        note: read.note,
      },
    };
  });
  const goalModelSwaps = reviewed.filter((row) => row.modelSwapped);
  picked = reviewed;
  if (goalModelSwaps.length) combined = picked.reduce((product, row) => product * row.price, 1);

  for (const row of picked) row.risky = row.fair < 40 || row.price > BUILD_MAX_LEG_PRICE;
  // Only call it a risky slip when a leg actually is one.
  riskyFallback = riskyFallback && picked.some((row) => row.risky);
  let winChance = picked.length ? picked.reduce((chance, row) => chance * (row.fair / 100), 1) : 0;
  let reachedTarget = combined >= target;

  // A leg can be swapped for another priced outcome on the same fixture, so the
  // manual editor never has to guess what the book is offering.
  const alternativeFor = (row) => {
    const seen = new Set();
    return candidates
      .filter((candidate) => {
        if (candidate.eventId !== row.eventId || !candidate.price) return false;
        const signature = `${candidate.sportySelection?.marketId || candidate.market}:${candidate.sportySelection?.outcomeId || candidate.pick}`;
        if (seen.has(signature)) return false;
        if (
          candidate.sportySelection?.marketId === row.sportySelection?.marketId &&
          candidate.sportySelection?.outcomeId === row.sportySelection?.outcomeId
        )
          return false;
        seen.add(signature);
        return true;
      })
      .sort((a, b) => b.fair - a.fair)
      .slice(0, 3)
      .map((candidate) => ({
        market: candidate.market,
        pick: candidate.pick,
        price: candidate.price,
        fair: candidate.fair,
        sportySelection: candidate.sportySelection || null,
      }));
  };

  let bookingCode = null;
  let bookingCodes = [];
  let bookingCodeMessage;
  const droppedPicks = [];
  const removedPicks = [];
  const addedPicks = [];
  const unsupportedBooks = ['Bet9ja', 'BetKing', 'GokaBet', '1xBet'];
  const nativeEligible = picked.length > 0 && picked.every((row) => row.sportySelection);
  if (!nativeEligible) {
    const unsupported = picked.filter((row) => !row.sportySelection).length;
    bookingCodeMessage = `SportyBet code not created: ${unsupported} selected leg(s) do not have a verified SportyBet event and outcome mapping. ${unsupportedBooks.join(', ')} codes still cannot be minted.`;
  } else {
    // A SportyBet share code holds up to MAX_SHARE_SELECTIONS legs here, so a
    // longer slip is split into several codes in kickoff order. An asked leg
    // count is kept: a leg the book refuses is replaced by the next best
    // unused game at once, and only a slip with no spare is left shorter.
    const timed = picked
      .map((row, index) => ({ row, index, at: Date.parse(row.kickoff || '') }))
      .sort((a, b) => (Number.isFinite(a.at) && Number.isFinite(b.at) ? a.at - b.at : 0) || a.index - b.index)
      .map((entry) => entry.row);
    const usedEvents = new Set(picked.map((row) => row.eventId).filter(Boolean));
    const spareRows =
      legs || chanceMode
        ? [...candidates]
            .filter((row) => row.sportySelection && !usedEvents.has(row.eventId))
            .sort((a, b) => b.fair - a.fair)
        : [];
    let spareIndex = 0;
    const takeReplacements = (count, refusedEvents) => {
      const out = [];
      while (out.length < count && spareIndex < spareRows.length) {
        const row = spareRows[spareIndex];
        spareIndex += 1;
        if (!row || usedEvents.has(row.eventId) || refusedEvents.has(row.eventId)) continue;
        usedEvents.add(row.eventId);
        out.push(row);
      }
      return out;
    };
    for (let start = 0; start < timed.length; start += MAX_SHARE_SELECTIONS) {
      let rows = timed.slice(start, start + MAX_SHARE_SELECTIONS);
      let dropped = [];
      let replaced = [];
      let code = null;
      let errorText = null;
      for (let attempt = 0; attempt < 6 && rows.length; attempt += 1) {
        try {
          code = await createSportyBetBookingCode(rows.map((row) => row.sportySelection));
          errorText = null;
          break;
        } catch (error) {
          const rejected = Array.isArray(error?.rejectedIndexes) ? error.rejectedIndexes : [];
          if (rejected.length && rejected.length < rows.length) {
            const dropSet = new Set(rejected);
            const bounced = rows.filter((_, index) => dropSet.has(index));
            removedPicks.push(...bounced);
            const refusedEvents = new Set(bounced.map((row) => row.eventId).filter(Boolean));
            const replacements = takeReplacements(bounced.length, refusedEvents);
            replaced = replaced.concat(bounced.slice(0, replacements.length));
            addedPicks.push(...replacements);
            droppedPicks.push(...bounced.slice(replacements.length));
            dropped = dropped.concat(bounced.slice(replacements.length));
            rows = rows.filter((_, index) => !dropSet.has(index)).concat(replacements);
            continue;
          }
          errorText = String(error?.message || 'SportyBet could not create this code.').slice(0, 200);
          break;
        }
      }
      if (!code && !errorText) errorText = 'SportyBet refused too many legs to retry this code.';
      const kickoffs = rows.map((row) => Date.parse(row.kickoff || '')).filter(Number.isFinite);
      bookingCodes.push({
        code: code?.code || null,
        url: code?.url || null,
        legs: rows.length,
        combined: Number(rows.reduce((product, row) => product * row.price, 1).toFixed(2)),
        from: kickoffs.length ? new Date(Math.min(...kickoffs)).toISOString() : null,
        to: kickoffs.length ? new Date(Math.max(...kickoffs)).toISOString() : null,
        dropped: dropped.map((row) => ({ event: row.event, market: row.market, pick: row.pick })),
        replaced: replaced.map((row) => ({ event: row.event, market: row.market, pick: row.pick })),
        ...(errorText ? { error: errorText } : {}),
      });
    }
    const madeCode = bookingCodes.find((entry) => entry.code);
    bookingCode = madeCode ? { code: madeCode.code, url: madeCode.url } : null;
    if (bookingCode) {
      const made = bookingCodes.filter((entry) => entry.code).length;
      const droppedCount = bookingCodes.reduce((sum, entry) => sum + entry.dropped.length, 0);
      const replacedCount = bookingCodes.reduce((sum, entry) => sum + entry.replaced.length, 0);
      const failed = bookingCodes.find((entry) => entry.error);
      const refusedNote = !(droppedCount + replacedCount)
        ? ''
        : !droppedCount
          ? ` SportyBet refused ${replacedCount} leg(s); each was replaced by the next best game so the slip keeps ${timed.length} legs.`
          : !replacedCount
            ? ` SportyBet refused ${droppedCount} leg(s); they were left out of the codes and the slip.`
            : ` SportyBet refused ${droppedCount + replacedCount} leg(s); ${replacedCount} were replaced by the next best game and ${droppedCount} were left out of the codes and the slip.`;
      bookingCodeMessage = `${made > 1 ? `${made} SportyBet booking codes created (split because one code holds ${MAX_SHARE_SELECTIONS} legs).` : 'Native SportyBet booking code created.'}${refusedNote}${failed ? ` One code failed: ${failed.error}` : ''} ${unsupportedBooks.join(', ')} codes still cannot be minted.`;
    } else {
      const failed = bookingCodes.find((entry) => entry.error);
      if (failed) logError('SportyBet booking code creation failed:', failed.error);
      bookingCodeMessage = `${failed?.error || 'SportyBet could not create the booking code.'} ${unsupportedBooks.join(', ')} codes still cannot be minted.`;
    }
  }

  // A leg SportyBet refused while minting a code is gone from the slip too, so
  // the picks and the numbers shown with them match the codes above. A refused
  // leg with a spare is swapped for that game, and the swap is in the code.
  if (removedPicks.length || addedPicks.length) {
    const removedSet = new Set(removedPicks);
    picked = picked.filter((row) => !removedSet.has(row)).concat(addedPicks);
    combined = picked.reduce((product, row) => product * row.price, 1);
    winChance = picked.length ? picked.reduce((chance, row) => chance * (row.fair / 100), 1) : 0;
    reachedTarget = combined >= target;
    riskyFallback = riskyFallback && picked.some((row) => row.risky);
  }
  const picks = picked.map((row) => ({
    ...row,
    sport: row.sport || 'football',
    alternatives: alternativeFor(row),
  }));

  // Every priced option goes to the ledger, picked or not, with its fixture's
  // wider market. Fixtures priced only from the feed get feed-level context.
  for (const event of pool) {
    const nativeId = String(event.id || '').replace(/^sporty:/, '');
    if (!fixtureContexts.has(nativeId)) fixtureContexts.set(nativeId, fixtureMarketContext(event, null));
  }
  if (streakMode) await addGoalContext(picked, eventsByEvent, fixtureContexts);
  await recordToLedger(env, {
    source: 'build',
    code: bookingCode,
    picks: picked,
    candidates: [...candidates, ...riskyCandidates],
    fixtures: [...fixtureContexts.values()],
    target,
    marketPreference,
  });

  const leagueCounts = new Map();
  for (const pick of picks) {
    const label = pick.league || pick.sportLabel || 'Other';
    leagueCounts.set(label, (leagueCounts.get(label) || 0) + 1);
  }
  const leagueBreakdown = [...leagueCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([league, legs]) => ({ league, legs }));

  // A draw-no-bet pick can be refunded, which this sum has no room for.
  const priced = picked.length && bookingCodes.length <= 1 && !picked.some((row) => /refund/.test(row.probabilityType));
  const worth = priced
    ? worthNumbers(
        slipWorth(
          picked.map((row) => ({
            odds: row.price,
            chance: row.fair / 100,
            sportId: 'sr:sport:1',
            tournamentId: eventsByEvent.get(String(row.eventId))?.tournamentId || null,
          })),
          await sportyBonusPlan(),
        ),
        100,
      )
    : null;
  const newsChecked = picked.filter((row) => row.news?.checked).length;
  const newsNote = !picked.length
    ? ''
    : newsChecked === picked.length
      ? ' Team news was checked for every game.'
      : ` Team news was checked for ${newsChecked} of ${picked.length} games; the rest are in competitions with no news source, or a source that could not be read.`;

  const streakValuePicks = picked
    .filter((row) => row.streakValue)
    .map((row) => ({
      event: row.event,
      pick: row.pick,
      price: row.price,
      bookChance: row.fair,
      modelChance: row.streakModelChance,
    }));
  const body = {
    streakModel: marketPreference === 'three-in-a-row-no' ? streakValuePicks : undefined,
    worth,
    newsChecked,
    target: legs || chanceMode ? Number(combined.toFixed(2)) : target,
    legsRequested: legs && legs < MAX_COUNTED_LEGS ? legs : (chanceMode || legs ? picked.length : 0) || null,
    minChance: counted && minChance ? minChance : null,
    minChanceRequested: chanceMode,
    marketLabel: legs || chanceMode ? picked[0]?.market || null : null,
    marketPreference,
    profile,
    sport: 'football',
    reachedTarget,
    riskyFallback,
    winChance: Number((winChance * 100).toFixed(2)),
    learnedFrom: [...learned.types.keys(), ...Object.keys(learned.signs)],
    day: startDay === endDay ? startDay : null,
    startDay,
    endDay,
    combined: Number(combined.toFixed(2)),
    picks,
    considered: candidates.length,
    fixtures: pool.length,
    leagueBreakdown,
    leagues: leagueTokens,
    requestedLeagues: leagueTokens,
    bookingCode,
    bookingCodes,
    bookingCodeMessage,
    note: `The builder compares SportyBet match result, double chance, draw-no-bet, half-point handicaps, team-to-score, half-step goal totals, both-teams-to-score and win-to-nil markets where available, choosing at most one option per fixture. It only uses the exact "three goals in a row — no" market when explicitly requested, and the exact "both teams to receive a card", "each goalkeeper 1+ save in each half", "Shots Over/Under" or "Shots on Target Over/Under" Over market only when that market is asked for. Probabilities are bookmaker-derived and are not guarantees.${bookingCodes.length > 1 ? ` The ${picked.length}-leg slip was split into ${bookingCodes.filter((entry) => entry.code).length} SportyBet code(s) of up to ${MAX_SHARE_SELECTIONS} legs each.` : ''}${riskyFallback ? ` The safer legs could not reach ${target} odds, so this slip uses longer prices to hit your target; legs marked risky have under a 40% chance or are priced above 4.00, and the slip's chance at the book's prices is about ${(winChance * 100).toFixed(winChance < 0.01 ? 2 : 1)}%.` : ''}${reachedTarget ? '' : ` The target was not reached within the ${MAX_BUILD_LEGS}-leg limit; the result uses the closest available set.`}${marketPreference !== 'any' && !picked.length ? ' No matching priced selection was available for that market preference.' : ''}${goalModelSwaps.length ? ` The goals model strongly disputed ${goalModelSwaps.length} picked leg(s); each was swapped for another priced leg on the same fixture (${goalModelSwaps.map((row) => `${row.event}: was ${row.modelSwapped.market} ${row.modelSwapped.pick}`).join('; ')}).` : ''}${marketTreeFailures ? ` Full market data was unavailable for ${marketTreeFailures} fixture(s); those fell back to match-result prices.` : ''}${countedNote}${newsNote}`,
  };
  return { status: 200, body };
}

// Slip links are ours to own: the client gets a same-origin path, and this
// worker decides where a code actually goes. That keeps the bookie URL out of
// the browser and lets the hand-off change without a front-end release.
function sportyBetSlipPath(code) {
  return `/go/sportybet/${encodeURIComponent(String(code).toUpperCase())}`;
}

function sportyBetSlipTarget(code) {
  return `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(String(code).toUpperCase())}`;
}

/** Maps the outcomes a share response marks unavailable back to the indices of
 * the selections that were posted, so the caller can drop just those legs. */
function rejectedSelectionIndexes(selections, candidates) {
  const indexes = new Set();
  for (const candidate of candidates) {
    const eventId = candidate?.eventId ? String(candidate.eventId) : null;
    const outcomeId = String(candidate?.outcomeId ?? candidate?.id ?? '');
    // An event flagged as unavailable as a whole names no outcome, so every
    // selection belonging to it has to go.
    if (!outcomeId) {
      if (!eventId) continue;
      selections.forEach((selection, index) => {
        if (String(selection.eventId) === eventId) indexes.add(index);
      });
      continue;
    }
    const marketId = candidate?.marketId ? String(candidate.marketId) : null;
    selections.forEach((selection, index) => {
      if (String(selection.outcomeId) !== outcomeId) return;
      if (eventId && String(selection.eventId) !== eventId) return;
      if (marketId && String(selection.marketId) !== marketId) return;
      indexes.add(index);
    });
  }
  return [...indexes];
}

async function createSportyBetBookingCode(selections) {
  const res = await fetchWithTimeout('https://www.sportybet.com/api/ng/orders/share?throwInvalidEvent=true', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json;charset=UTF-8',
      origin: 'https://www.sportybet.com',
      referer: 'https://www.sportybet.com/ng/',
      clientid: 'web',
      'user-agent': SPORTYBET_HEADERS['user-agent'],
    },
    body: JSON.stringify({ selections, shareType: 1 }),
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`SportyBet rejected the slip (HTTP ${res.status}).`);

  const data = payload?.data || {};
  const unavailable = Array.isArray(data.unavailableOutcomes) ? data.unavailableOutcomes : [];
  const canonicalSelections = data.ticket?.selections;
  const selectionSignature = (row) =>
    [row.eventId, row.marketId, row.outcomeId, row.specifier ?? ''].map(String).join('|');
  const requestedSignatures = selections.map(selectionSignature).sort();
  const canonicalSignatures = Array.isArray(canonicalSelections)
    ? canonicalSelections.map(selectionSignature).sort()
    : [];
  // The book sometimes answers 10000 with a ticket missing a selection rather
  // than naming it in unavailableOutcomes, so the difference is the only record
  // of which leg it quietly dropped.
  const missingFromTicket = [];
  if (Array.isArray(canonicalSelections)) {
    const present = new Set(canonicalSignatures);
    selections.forEach((selection, index) => {
      if (!present.has(selectionSignature(selection))) missingFromTicket.push(index);
    });
  }
  const completeTicket =
    Array.isArray(canonicalSelections) &&
    canonicalSelections.length === selections.length &&
    requestedSignatures.every((signature, index) => signature === canonicalSignatures[index]);
  const outcomeUnavailable =
    Array.isArray(data.outcomes) &&
    data.outcomes.some((outcome) => String(outcome.bookingStatus || '').toLowerCase() === 'unavailable');
  const shareCode = String(data.shareCode || '').trim();
  const unavailableAtResponse = Array.isArray(payload?.unavailableOutcomes) ? payload.unavailableOutcomes : [];
  if (
    payload?.bizCode !== 10000 ||
    !shareCode ||
    !completeTicket ||
    payload?.isAvailable === false ||
    data.isAvailable === false ||
    unavailable.length ||
    unavailableAtResponse.length ||
    outcomeUnavailable
  ) {
    // A booked event can come back flagged unavailable, sometimes as a whole
    // and sometimes per market, so each one is expanded into the outcomes it
    // actually carries before being matched back to a posted selection.
    const bookedUnavailable = [];
    for (const entry of Array.isArray(data.outcomes) ? data.outcomes : []) {
      if (String(entry.bookingStatus || '').toLowerCase() !== 'unavailable') continue;
      const booked = (Array.isArray(entry.markets) ? entry.markets : []).flatMap((market) =>
        (Array.isArray(market.outcomes) ? market.outcomes : []).map((outcome) => ({
          eventId: entry.eventId,
          marketId: market.id,
          outcomeId: outcome.id,
        })),
      );
      if (booked.length) bookedUnavailable.push(...booked);
      else bookedUnavailable.push({ eventId: entry.eventId });
    }
    const rejectedCandidates = [...unavailable, ...unavailableAtResponse, ...bookedUnavailable];
    const rejectedIndexes = [
      ...new Set([...rejectedSelectionIndexes(selections, rejectedCandidates), ...missingFromTicket]),
    ].sort((a, b) => a - b);
    const error = new Error(
      'SportyBet could not make every selected outcome available. Refresh the prices and try again.',
    );
    // The caller decides whether to rebuild a smaller code or report the refusals.
    if (rejectedIndexes.length) error.rejectedIndexes = rejectedIndexes;
    throw error;
  }

  return {
    code: shareCode,
    url: sportyBetSlipPath(shareCode),
  };
}

/* ------------------------------------------------------- trim: option swaps */

/**
 * A booking code only returns the market that sat on the ticket, so a safer
 * side has to be priced from the fixture's own market tree. Cached for a
 * minute: prices move, but not inside one trim.
 */
/** SportyBet's markets as the editors read them. */
function marketTree(raw) {
  return raw
    .map((market) => {
      const spec = String(market.specifier || '');
      const total = (spec.match(/total=([0-9.]+)/) || [])[1];
      const hcp = (spec.match(/hcp=(-?[0-9.]+)/) || [])[1];
      const rawOutcomes = Array.isArray(market.outcomes) ? market.outcomes : [];
      const outcomes = rawOutcomes
        .map((row) => ({ id: String(row.id || ''), desc: String(row.desc || ''), odds: toDecimal(row.odds) }))
        .filter((row) => row.id && row.desc && row.odds && row.odds > 1);
      return {
        id: String(market.id),
        specifier: market.specifier ?? null,
        desc: String(market.desc || ''),
        total: total === undefined ? null : Number(total),
        hcp: hcp === undefined ? null : Number(hcp),
        outcomes,
        // Missing status fields count as open, as the other readers treat them.
        active:
          Number(market.status ?? 0) === 0 && rawOutcomes.every((row) => Number(row.isActive ?? row.active ?? 1) === 1),
        complete: outcomes.length === rawOutcomes.length,
      };
    })
    .filter((market) => market.complete && market.outcomes.length >= 2);
}

/** One match's markets. The live host shares its address with other apps, so
 * SportyBet sometimes answers with its rate-limit message; a single match waits
 * and asks again. Long slips are read with readTrees, which keeps going. */
async function sportyEventTree(eventId, { attempts = 3 } = {}) {
  const key = `sportytree:${eventId}`;
  const cached = memoGet(key);
  if (cached) return cached;

  let raw = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempts > 1 && Date.now() < treesPausedUntil) throw new SportyLimitError();
    const res = await fetchWithTimeout(`${SPORTYBET_BASE}/event?productId=3&eventId=${encodeURIComponent(eventId)}`, {
      headers: SPORTYBET_HEADERS,
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`SportyBet markets ${res.status}`);
    const payload = await res.json().catch(() => null);
    raw = payload?.data?.markets;
    if (Array.isArray(raw) && raw.length) break;
    raw = null;
    if (!isRateLimited(payload)) throw new Error('no market tree returned');
    if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
  }
  if (!raw) {
    // Three refusals: the matches still waiting give up at once, because more
    // requests would only make the limit last longer.
    if (attempts > 1) treesPausedUntil = Date.now() + RATE_PAUSE_MS;
    throw new SportyLimitError();
  }

  const markets = marketTree(raw);
  memoSet(key, markets, 60_000);
  return markets;
}

/** How long a slip's matches may take to read, and how gently. Tests shorten it. */
export const TREE_READS = { forMs: 35_000, together: 3, pauseMs: 1200, savedSeconds: 600 };

const LEAGUES_PER_LIST = 4;

/** The wanted markets of every match in a few leagues, in one request. */
async function leagueTrees(sportId, tournamentIds, marketIds) {
  const res = await fetchWithTimeout(
    `${SPORTYBET_BASE}/pcEvents`,
    {
      method: 'POST',
      headers: { ...SPORTYBET_HEADERS, 'content-type': 'application/json;charset=UTF-8' },
      body: JSON.stringify([{ sportId, marketId: marketIds.join(','), tournamentId: [tournamentIds] }]),
    },
    20_000,
  );
  if (!res.ok) throw new Error(`SportyBet leagues ${res.status}`);
  const payload = await res.json().catch(() => null);
  if (isRateLimited(payload)) throw new SportyLimitError();
  const events = (Array.isArray(payload?.data) ? payload.data : []).flatMap((league) => league?.events || []);
  return events
    .filter((event) => event?.eventId && event.markets)
    .map((event) => [event.eventId, marketTree(event.markets)]);
}

/**
 * The markets of every match on a slip, for editing it. SportyBet limits the
 * live host after about twenty match pages, so the slip's leagues are read
 * first: a few requests that carry the same prices for every match. Any match
 * not on those lists is read by its own page. Refused requests are made again
 * until the time is up, and what was read is saved, so pressing the button again
 * carries on. Only markets an edit can use are kept; a page has a thousand.
 * Returns { trees, waiting }, where a tree is null when SportyBet has none.
 */
async function readTrees(env, legs, { code = null, markets = EDIT_MARKETS } = {}) {
  // Without a code there is nothing to carry on from, so nothing is saved.
  const store = code ? storeFromEnv(env) : null;
  const storeKey = `sport-analyst:cache:trees:v1:${code}`;
  const saved = store?.setJsonEx ? await store.getJson(storeKey).catch(() => null) : null;
  const trees = new Map(saved?.packed ? await unpackList(saved.packed).catch(() => []) : []);
  const own = new Map(legs.map((leg) => [leg.eventId, String(leg.sourceSelection?.marketId || '')]));
  const until = Date.now() + TREE_READS.forMs;
  const before = trees.size;
  const needed = legs.filter((leg) => !trees.has(leg.eventId) && leg.tournamentId && leg.sportId);
  const lists = [];
  for (const sportId of new Set(needed.map((leg) => leg.sportId))) {
    const rows = needed.filter((leg) => leg.sportId === sportId);
    const leagues = [...new Set(rows.map((leg) => leg.tournamentId))];
    const marketIds = [...new Set([...markets, ...rows.map((leg) => own.get(leg.eventId)).filter(Boolean)])];
    for (let at = 0; at < leagues.length; at += LEAGUES_PER_LIST) {
      lists.push(() => leagueTrees(sportId, leagues.slice(at, at + LEAGUES_PER_LIST), marketIds));
    }
  }
  // Two goes at each list; a match page is the fallback for whatever is left.
  await mapLimit(lists, TREE_READS.together, async (read) => {
    for (let attempt = 0; attempt < 2 && Date.now() < until; attempt += 1) {
      try {
        for (const [id, tree] of await read()) if (own.has(id) && tree.length) trees.set(id, tree);
        return;
      } catch (error) {
        logError('SportyBet league list failed:', error);
        await new Promise((resolve) => setTimeout(resolve, TREE_READS.pauseMs));
      }
    }
  });
  let waiting = [...own.keys()].filter((id) => !trees.has(id));
  while (waiting.length && Date.now() < until) {
    const refused = [];
    await mapLimit(waiting, TREE_READS.together, async (id) => {
      if (Date.now() >= until) return refused.push(id);
      try {
        const tree = await sportyEventTree(id, { attempts: 1 });
        trees.set(id, code ? tree.filter((market) => markets.has(market.id) || market.id === own.get(id)) : tree);
      } catch (error) {
        if (!error?.limited) return trees.set(id, null);
        refused.push(id);
        await new Promise((resolve) => setTimeout(resolve, TREE_READS.pauseMs));
      }
    });
    waiting = refused;
  }
  if (store?.setJsonEx && trees.size > before) {
    // A match that could not be read is tried again next time.
    const read = [...trees].filter(([, tree]) => tree);
    await store
      .setJsonEx(storeKey, { packed: await packList(read) }, TREE_READS.savedSeconds)
      .catch((error) => logError('Match page cache write failed:', error));
  }
  return { trees, waiting };
}

function outcomeKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchingOutcome(market, selection) {
  const wanted = outcomeKey(selection);
  if (!wanted) return null;
  return (
    market.outcomes.find((row) => outcomeKey(row.desc) === wanted) ||
    market.outcomes.find((row) => {
      const key = outcomeKey(row.desc);
      return key && (key.startsWith(wanted) || wanted.startsWith(key));
    }) ||
    null
  );
}

// A saved slip stores only the market and pick names, so a re-price has to find
// them again in a tree the book may have relabelled since. Matching stays
// literal: a market is the same market when its name is equal or the stored
// name is a prefix of it ("Match result" -> "Match result - Juventus").
function marketNamed(market, wanted) {
  const desc = outcomeKey(market.desc);
  if (!desc) return false;
  return desc === wanted || desc.startsWith(`${wanted} `) || /^[\s:,-]/.test(desc.slice(wanted.length));
}

const RESULT_MARKET = /^(1x2|match result|full time result)\b/;

/** The side a team-name pick stands for, from the fixture string the client
 * keeps with the leg ("Hapoel Be`er Sheva FC vs Juventus"). */
function sideFromFixture(event, pick) {
  const teams = String(event || '').split(/\s+(?:vs?\.?|v)\s+/i);
  if (teams.length !== 2) return null;
  const key = outcomeKey(pick);
  if (!key) return null;
  if (outcomeKey(teams[0]) === key) return 'Home';
  if (outcomeKey(teams[1]) === key) return 'Away';
  return null;
}

function ticketMarket(tree, leg) {
  const selection = leg.selection ?? leg.pick;
  const id = leg.marketId ? String(leg.marketId) : null;
  if (id) {
    for (const market of tree.filter((node) => node.id === id)) {
      const outcome = matchingOutcome(market, selection);
      if (outcome) return { market, outcome };
    }
  }
  const wanted = outcomeKey(leg.market);
  if (wanted) {
    // Exact market name first, then a market whose name contains it (the book
    // labels some trees "Match result - <team>" and keeps the plain name on
    // others), so the pick is never matched in the wrong family by accident.
    const exact = tree.filter((market) => outcomeKey(market.desc) === wanted);
    for (const market of exact) {
      const outcome = matchingOutcome(market, selection);
      if (outcome) return { market, outcome };
    }
    const near = tree
      .filter((market) => marketNamed(market, wanted))
      .sort((a, b) => outcomeKey(a.desc).length - outcomeKey(b.desc).length);
    for (const market of near) {
      const outcome = matchingOutcome(market, selection);
      if (outcome) return { market, outcome };
    }
  }
  // A result market saved with team-name outcomes ("Match result · Juventus")
  // is the same bet as that team's side of the 1X2 when the book relabels the
  // tree. Only resolve it through the fixture's own team names.
  const plain = outcomeKey(selection);
  const side =
    sideFromFixture(leg.event, selection) ||
    (['home', 'draw', 'away'].includes(plain) ? plain[0].toUpperCase() + plain.slice(1) : null);
  if (side) {
    for (const market of tree.filter((node) => RESULT_MARKET.test(outcomeKey(node.desc)))) {
      const outcome = matchingOutcome(market, side);
      if (outcome) return { market, outcome };
    }
  }
  return null;
}

/* ------------------------------------------------- closest market swaps */

/**
 * Groups a market description into a family so an unavailable pick can be
 * compared with markets that mean something similar. Anything unrecognised
 * stays out: a wrongly named substitute is worse than no suggestion.
 */
function marketFamily(desc) {
  const text = String(desc || '').toLowerCase();
  if (/multigoal|multi goal/.test(text)) return 'multigoal';
  if (/both teams to score|btts/.test(text)) return 'btts';
  if (/corner/.test(text)) return 'corners';
  if (/card|booking/.test(text)) return 'cards';
  if (/double chance/.test(text)) return 'doubleChance';
  if (/handicap/.test(text)) return 'handicap';
  if (/team total|team goals/.test(text)) return 'teamTotal';
  if (/total|over\/under|goals/.test(text)) return 'total';
  if (/1x2|match result|winner|to win|moneyline/.test(text)) return 'result';
  return 'other';
}

/** Families that answer a sufficiently similar question to swap between. */
const MARKET_GROUPS = {
  total: 'goals',
  teamTotal: 'goals',
  multigoal: 'goals',
  result: 'result',
  doubleChance: 'result',
  handicap: 'result',
  btts: 'btts',
  corners: 'corners',
  cards: 'cards',
};

/** Every side a pick names, so a combo like "Home Under" is not read as a
 * plain home pick with the total silently ignored. */
const PICK_SIDES = [
  ['home', /\bhome\b|^1$/],
  ['away', /\baway\b|^2$/],
  ['draw', /\bdraw\b|^x$/],
  ['over', /\bover\b/],
  ['under', /\bunder\b/],
  ['yes', /\byes\b/],
  ['no', /\bno\b/],
];

function pickSides(text) {
  const value = String(text || '').toLowerCase();
  return PICK_SIDES.filter(([, pattern]) => pattern.test(value)).map(([side]) => side);
}

function selectionDirection(text) {
  const value = String(text || '').toLowerCase();
  if (/\bover\b/.test(value)) return 'over';
  if (/\bunder\b/.test(value)) return 'under';
  if (/\byes\b/.test(value)) return 'yes';
  if (/\bno\b/.test(value)) return 'no';
  if (/\bdraw\b|^x$/.test(value)) return 'draw';
  if (/\bhome\b|^1$/.test(value)) return 'home';
  if (/\baway\b|^2$/.test(value)) return 'away';
  if (/\d+\s*-\s*\d+/.test(value)) return 'range';
  return null;
}

/** The goal line a pick sits on, when it names one. */
function goalsLine(text) {
  const value = String(text || '');
  const line = value.match(/(?:over|under)\s*(\d+(?:\.\d+)?)/i);
  if (line) return Number(line[1]);
  const range = value.match(/(\d+)\s*-\s*(\d+)/);
  if (range) return (Number(range[1]) + Number(range[2])) / 2;
  return null;
}

/**
 * Closest real replacements for a leg the destination will not carry. Prices
 * come from the fixture's own market tree, so nothing here is invented: when
 * the tree holds no comparable market the leg simply has no alternatives.
 */
function closestSelections(leg, tree, limit = 4) {
  if (!Array.isArray(tree) || !tree.length) return [];
  const marketText = String(leg.market || '');
  const selectionText = String(leg.selection || '');
  const family = marketFamily(marketText) === 'other' ? marketFamily(selectionText) : marketFamily(marketText);
  const group = MARKET_GROUPS[family] || family;
  const direction = selectionDirection(selectionText) || selectionDirection(marketText);
  // The coupon key carries the line ("S_HOU@3.5") while the selection text can
  // be only "Home Under", so both sources are read before ranking.
  const sides = pickSides(selectionText);
  const line = Number.isFinite(leg.line) ? leg.line : goalsLine(`${selectionText} ${marketText}`);
  const candidates = [];

  for (const market of tree) {
    const candidateFamily = marketFamily(market.desc);
    const candidateGroup = MARKET_GROUPS[candidateFamily] || candidateFamily;
    const sameMarket = Boolean(marketText) && outcomeKey(market.desc) === outcomeKey(marketText);
    let base;
    if (candidateFamily === family) base = 50;
    else if (sameMarket) base = 40;
    else if (candidateGroup === group && group !== 'other') base = 26;
    else continue;
    const linePenalty =
      Number.isFinite(market.total) && line !== null ? Math.min(Math.abs(market.total - line) * 8, 40) : 0;
    for (const outcome of market.outcomes) {
      const candidateSides = pickSides(outcome.desc);
      const matched = sides.filter((side) => candidateSides.includes(side)).length;
      const conflicts = sides.length ? candidateSides.filter((side) => !sides.includes(side)).length : 0;
      const pickMatch = sides.length > 0 && matched === sides.length && conflicts === 0;
      const sameLine = line !== null && Number.isFinite(market.total) && Math.abs(market.total - line) < 1e-9;
      const candidateDirection = selectionDirection(outcome.desc);
      let score = base - linePenalty + matched * 12 - conflicts * 9;
      if (direction && candidateDirection === direction) score += 18;
      else if (direction && candidateDirection) score -= 8;
      if (score < 30 && !pickMatch) continue;
      // The same bet first, then the same sides, then the same market, then
      // merely related prices. Price only breaks ties inside a tier, so an
      // equivalent pick can never be buried under a cheaper, different bet.
      let tier;
      if (pickMatch && (line === null || sameLine)) tier = 0;
      else if (pickMatch) tier = 1;
      else if (sameMarket) tier = 2;
      else if (candidateFamily === family) tier = 3;
      else tier = 4;
      let reason;
      if (tier === 0) reason = 'Same pick';
      else if (tier === 1) reason = 'Same pick, different line';
      else if (tier === 2) reason = 'Same market';
      else if (candidateFamily !== family) reason = 'Related goals market';
      else if (conflicts > 0) reason = 'Same market, other side';
      else reason = 'Same market, same side';
      candidates.push({
        market: market.desc || marketText || 'Market',
        selection: outcome.desc,
        odds: outcome.odds,
        marketId: market.id,
        outcomeId: outcome.id,
        specifier: market.specifier ?? null,
        reason,
        tier,
        score,
      });
    }
  }

  const seen = new Set();
  return candidates
    .sort((a, b) => a.tier - b.tier || b.score - a.score || a.odds - b.odds)
    .filter((row) => {
      const key = `${row.marketId}:${row.outcomeId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit)
    .map(({ score, tier, ...row }) => row);
}

/** De-vigged probabilities for every outcome in one market tree node. */
function marketFair(market) {
  const total = market.outcomes.reduce((sum, row) => sum + 1 / row.odds, 0);
  if (!(total > 0)) return null;
  return market.outcomes.map((row) => 1 / row.odds / total);
}

/* -------------------------------------- odds-generation rules (spec §4-§6) */

/**
 * Thresholds for choosing between result, goals and corners. One block so a
 * rule change is a single edit and a single test, not a hunt through callers.
 */
export const ODDS_RULES = Object.freeze({
  // League trust (spec §2.1-§2.2). A league failing any check is excluded from
  // the default card, and the trusted tier is widened to the research-only
  // leagues only when these thresholds say the trusted card was unusable.
  TRUST_MIN_PRICED_SHARE: 0.5,
  TRUST_MIN_PRICED_EVENTS: 1,
  TRUST_MAX_MARGIN: 0.1,
  TRUST_MIN_LOGO_SHARE: 0.5,
  TRUST_MAX_STALENESS_MS: 30 * 60 * 1000,
  TRUST_MIN_PASS_RATE: 0.6,
  TRUST_MIN_PRICED_TOTAL: 3,
  SURE_MIN_FAIR: 0.58,
  SURE_MIN_GAP: 0.12,
  STRAIGHT_MIN_PRICE: 1.2,
  STRAIGHT_MAX_PRICE: 4,
  STRAIGHT_MAX_FAIR: 0.9,
  TOTAL_MIN_LINE: 0.5,
  TOTAL_MAX_LINE: 3.5,
  CORNERS_MIN_FAIR: 0.42,
  CORNERS_MAX_FAIR: 0.6,
  CORNERS_MIN_PRICE: 1.6,
  CORNERS_MAX_PRICE: 2.6,
  CORNERS_MIN_ADVANTAGE: 0.03,
  CORNERS_LINE_TOLERANCE: 1.5,
});

/**
 * Trust verdict for one league's feed (spec §2.1). Pure: it reads the events the
 * feed just returned plus the timestamp they were cached at, and names the first
 * check that fails. A league with no verdict of its own is untrusted, never
 * assumed good, and a feed error is reported by the caller as `feed_error`.
 */
export function leagueTrust(
  events = [],
  { updatedAt = null, now = Date.now(), rules = ODDS_RULES, crestsAvailable = true } = {},
) {
  const listed = (Array.isArray(events) ? events : []).filter((event) => event && !event.completed);
  const priced = listed.filter(isPricedEvent);
  const pricedShare = listed.length ? priced.length / listed.length : 0;
  const margins = priced.map((event) => event.market?.averageMargin).filter((value) => Number.isFinite(value));
  const averageMargin = margins.length
    ? Number((margins.reduce((sum, value) => sum + value, 0) / margins.length).toFixed(4))
    : null;
  const withCrests = priced.filter((event) => event.home?.logo && event.away?.logo).length;
  const logoShare = priced.length ? withCrests / priced.length : 0;
  const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN;
  const stalenessMs = Number.isFinite(updatedMs) ? Math.max(0, now - updatedMs) : null;

  // The first failing check is the one reported: "untrusted" alone would leave
  // the reader guessing whether it was the prices, the crests or the clock.
  let failed = null;
  if (priced.length < rules.TRUST_MIN_PRICED_EVENTS) failed = 'no_priced_events';
  else if (pricedShare + 1e-9 < rules.TRUST_MIN_PRICED_SHARE) failed = 'priced_coverage';
  else if (averageMargin === null || averageMargin > rules.TRUST_MAX_MARGIN + 1e-9) failed = 'price_quality';
  // Crest coverage is only enforceable when the logo index actually loaded.
  // A missing team list is an ESPN outage, not a fact about the league, so it
  // is reported as unchecked rather than used to drop an otherwise sound card.
  else if (crestsAvailable && logoShare + 1e-9 < rules.TRUST_MIN_LOGO_SHARE) failed = 'crest_coverage';
  else if (stalenessMs === null || stalenessMs > rules.TRUST_MAX_STALENESS_MS) failed = 'stale_feed';

  return {
    trust: failed ? 'untrusted' : 'ok',
    failed,
    listedEvents: listed.length,
    pricedEvents: priced.length,
    pricedShare: Number(pricedShare.toFixed(4)),
    averageMargin,
    logoShare: Number(logoShare.toFixed(4)),
    crestsChecked: crestsAvailable,
    stalenessMs,
  };
}

/**
 * Whether the trusted card is usable (spec §2.2). Widening is a statement about
 * the feed we just read, not about the user's appetite: a thin pass rate or too
 * few priced fixtures across the leagues that did pass.
 */
export function escalationDecision(reports = [], rules = ODDS_RULES) {
  const rows = Array.isArray(reports) ? reports : [];
  const verdictOf = (row) => row?.trust?.trust ?? row?.trust;
  const pricedOf = (row) => row?.trust?.pricedEvents ?? row?.pricedEvents ?? 0;
  const passing = rows.filter((row) => verdictOf(row) === 'ok');
  const passRate = rows.length ? passing.length / rows.length : 0;
  const pricedTotal = passing.reduce((sum, row) => sum + (Number.isFinite(pricedOf(row)) ? pricedOf(row) : 0), 0);
  // An on-the-threshold rate is enough: 9 of 15 is 0.6 exactly, not 0.5999.
  const lowPassRate = passRate + 1e-9 < rules.TRUST_MIN_PASS_RATE;
  const thinCard = pricedTotal < rules.TRUST_MIN_PRICED_TOTAL;
  return {
    widen: lowPassRate || thinCard,
    reason: lowPassRate ? 'trusted_pass_rate' : thinCard ? 'trusted_priced_total' : null,
    passRate: Number(passRate.toFixed(4)),
    pricedTotal,
  };
}

/** The line a market is priced on, from its specifier or its description. */
function marketLine(market) {
  if (Number.isFinite(market.total)) return market.total;
  const spec = String(market.specifier || '');
  const specLine = spec.match(/total=(-?[0-9.]+)/);
  if (specLine) return Number(specLine[1]);
  return goalsLine(market.desc);
}

/**
 * Every priced option on one fixture that odds generation may choose from:
 * result, half-step goal totals and corner totals. Whole goal lines are left
 * out because they can void, and 4.5+ lines because they are near-certainties
 * that pad a slip instead of taking a risk.
 */
export function oddsCandidates(event, tree, rules = ODDS_RULES) {
  if (!Array.isArray(tree)) return [];
  const eventId = event?.id ?? null;
  const eventName = event?.name ?? null;
  const rows = [];
  const push = (market, outcome, fair, family, side, line) => {
    rows.push({
      eventId,
      event: eventName,
      family,
      side,
      subject: 'match',
      line,
      period: periodOf(market.desc),
      marketId: market.id,
      market: market.desc || null,
      outcomeId: outcome.id,
      specifier: market.specifier ?? null,
      pick: outcome.desc,
      price: Number(outcome.odds),
      fair: Number(fair.toFixed(4)),
    });
  };

  for (const market of tree) {
    const fair = marketFair(market);
    if (!fair) continue;
    // A full-match suggestion must never be priced from a half or an interval.
    if (periodOf(market.desc) !== 'full') continue;
    const family = marketFamily(market.desc);
    if (family === 'result') {
      market.outcomes.forEach((outcome, index) => {
        const side = selectionDirection(outcome.desc);
        if (side === 'home' || side === 'away' || side === 'draw') {
          push(market, outcome, fair[index], 'result', side, null);
        }
      });
      continue;
    }
    if (family === 'total') {
      const line = marketLine(market);
      if (!Number.isFinite(line) || line < rules.TOTAL_MIN_LINE || line > rules.TOTAL_MAX_LINE) continue;
      if (Number.isInteger(line)) continue;
      market.outcomes.forEach((outcome, index) => {
        const side = selectionDirection(outcome.desc);
        if (side === 'over' || side === 'under') push(market, outcome, fair[index], 'totals', side, line);
      });
      continue;
    }
    if (family === 'corners') {
      const line = marketLine(market);
      if (!Number.isFinite(line)) continue;
      market.outcomes.forEach((outcome, index) => {
        const side = selectionDirection(outcome.desc);
        if (side === 'over' || side === 'under') push(market, outcome, fair[index], 'corners', side, line);
      });
    }
  }
  return rows;
}

/**
 * Chooses between the strongest straight pick and a corner fallback.
 *
 * "Not sure" is measured, not felt: the best result/goals pick must reach 58%
 * fair and lead the next disjoint outcome by 12 points. Only when that fails is
 * corners considered, and it must be priced, supported by corner evidence, sit
 * near the evidence-implied total, and beat the straight pick by 3 points.
 */
export function chooseMarket(candidates = [], { cornerEvidence = null, rules = ODDS_RULES } = {}) {
  const usable = (Array.isArray(candidates) ? candidates : []).filter(
    (row) => row && Number.isFinite(row.fair) && Number.isFinite(row.price) && row.period === 'full',
  );
  const straight = usable.filter(
    (row) =>
      (row.family === 'result' || row.family === 'totals') &&
      row.price >= rules.STRAIGHT_MIN_PRICE &&
      row.price <= rules.STRAIGHT_MAX_PRICE &&
      row.fair <= rules.STRAIGHT_MAX_FAIR,
  );
  const pct = (value) => `${Math.round(value * 100)}%`;

  if (!straight.length) {
    return {
      path: 'undecidable',
      trigger: 'no_market',
      isSure: false,
      reason: 'No priced result or goals market sits inside the usable price band.',
      bestStraight: null,
      corners: { evaluated: false, accepted: false, rejected: 'no_straight_market' },
      pick: null,
    };
  }

  const ordered = [...straight].sort((a, b) => b.fair - a.fair || a.price - b.price);
  const best = ordered[0];
  const secondFair = ordered.length > 1 ? ordered[1].fair : 0;
  const gap = best.fair - secondFair;
  // The epsilon absorbs binary rounding at the boundary (0.58 - 0.46 is
  // 0.11999999999999994 in floating point), so an on-the-line pick is sure.
  const isSure = best.fair >= rules.SURE_MIN_FAIR && gap + 1e-9 >= rules.SURE_MIN_GAP;

  if (isSure) {
    return {
      path: 'straight',
      trigger: 'clear_favourite',
      isSure: true,
      reason: `${best.pick || best.market} is ${pct(best.fair)} fair, ${pct(gap)} clear of the next outcome.`,
      bestStraight: best,
      corners: { evaluated: false, accepted: false, rejected: 'straight_pick_is_sure' },
      pick: best,
    };
  }

  const cornerRows = usable
    .filter(
      (row) =>
        row.family === 'corners' &&
        Number.isFinite(row.line) &&
        row.fair >= rules.CORNERS_MIN_FAIR &&
        row.fair <= rules.CORNERS_MAX_FAIR &&
        row.price >= rules.CORNERS_MIN_PRICE &&
        row.price <= rules.CORNERS_MAX_PRICE,
    )
    .sort((a, b) => b.fair - a.fair || a.price - b.price);
  const corners = { evaluated: true, accepted: false, rejected: null, line: null, impliedTotal: null, fair: null };

  if (!cornerRows.length) {
    corners.rejected = 'no_priced_corner_total';
  } else {
    const corner = cornerRows[0];
    corners.line = corner.line;
    corners.fair = corner.fair;
    const impliedTotal = Number(cornerEvidence?.impliedTotal);
    if (!Number.isFinite(impliedTotal)) {
      corners.rejected = 'no_corner_evidence';
    } else {
      corners.impliedTotal = Number(impliedTotal.toFixed(2));
      if (Math.abs(corner.line - impliedTotal) > rules.CORNERS_LINE_TOLERANCE) {
        corners.rejected = 'line_off_evidence';
      } else if (corner.fair + 1e-9 < best.fair + rules.CORNERS_MIN_ADVANTAGE) {
        // The epsilon keeps an advantage that lands exactly on the threshold
        // from being rejected by binary rounding (0.55 + 0.03 > 0.58).
        corners.rejected = 'no_advantage';
      } else {
        corners.accepted = true;
        return {
          path: 'corners',
          trigger: 'corners_fallback',
          isSure: false,
          reason: `No straight pick reached ${pct(rules.SURE_MIN_FAIR)}; ${corner.pick || 'corners'} is ${pct(
            corner.fair,
          )} against ${best.pick || best.market} at ${pct(best.fair)}.`,
          bestStraight: best,
          corners,
          pick: corner,
        };
      }
    }
  }

  return {
    path: 'straight',
    trigger: 'no_clear_favourite',
    isSure: false,
    reason: `Nothing is clearly favoured (best straight pick ${pct(best.fair)}, ${pct(
      gap,
    )} clear); corners were not a stronger price.`,
    bestStraight: best,
    corners,
    pick: best,
  };
}

/* ----------------------------- structured conversion envelope */

const CONVERSION_SCHEMA_VERSION = 1;

/** Canonical family names for the envelope, mapped from the swap families. */
const ENVELOPE_FAMILIES = {
  result: { family: 'result', label: 'Match result (1X2)' },
  doubleChance: { family: 'double_chance', label: 'Double chance' },
  handicap: { family: 'handicap', label: 'Handicap' },
  total: { family: 'totals', label: 'Total goals' },
  teamTotal: { family: 'totals', label: 'Team total goals' },
  multigoal: { family: 'goal_bounds', label: 'Goal bounds' },
  btts: { family: 'btts', label: 'Both teams to score' },
  corners: { family: 'corners', label: 'Corners' },
  cards: { family: 'cards', label: 'Cards and bookings' },
  other: { family: 'other', label: 'Unclassified' },
};

const ENVELOPE_SIDES = new Set(['home', 'away', 'draw', 'over', 'under', 'yes', 'no']);

function sideOf(sides) {
  // A team total names both an owner and a direction; the direction is the
  // side, and the owner belongs in selection.subject.
  const direction = sides.find((side) => side === 'over' || side === 'under' || side === 'yes' || side === 'no');
  return direction || sides.find((side) => ENVELOPE_SIDES.has(side)) || 'none';
}

/** whole lines can push, half lines cannot, quarter lines split the stake. */
function lineKindOf(value) {
  if (!Number.isFinite(value)) return null;
  if (Number.isInteger(value)) return 'whole';
  const fraction = Math.abs(value % 1);
  if (Math.abs(fraction - 0.5) < 1e-9) return 'half';
  if (Math.abs(fraction - 0.25) < 1e-9 || Math.abs(fraction - 0.75) < 1e-9) return 'quarter';
  return 'half';
}

/** Which slice of the match a market covers. */
function periodOf(label) {
  const text = String(label || '').toLowerCase();
  if (/1st half|first half|half[- ]time|\bht\b/.test(text)) return 'h1';
  if (/2nd half|second half/.test(text)) return 'h2';
  if (/\b\d{1,3}\s*(?:-|to)\s*\d{1,3}\s*min|\binterval\b|\b\d{1,3}\s*minute/.test(text)) return 'interval_15';
  if (/extra time/.test(text)) return 'extra_time';
  if (/penalt/.test(text)) return 'penalties';
  return 'full';
}

/** Conditions a pick silently depends on, so they are never implicit. */
function impliesFor(text) {
  if (/win to nil|win to zero/.test(String(text || '').toLowerCase())) return ['team_clean_sheet'];
  return [];
}

/** Which team a pick belongs to: match, home or away. */
function subjectFor(leg) {
  const selection = String(leg.selection || '');
  const sides = pickSides(selection);
  if (sides.includes('home')) return 'home';
  if (sides.includes('away')) return 'away';
  const homeKey = teamTokens(leg.home).base.join(' ');
  const awayKey = teamTokens(leg.away).base.join(' ');
  const selectionKey = teamTokens(selection).base.join(' ');
  if (homeKey && selectionKey && selectionKey === homeKey) return 'home';
  if (awayKey && selectionKey && selectionKey === awayKey) return 'away';
  return 'match';
}

/** The canonical family of a decoded leg, including the families the swap
 * grouping does not name: combos, correct score and player markets. */
function canonicalMarketFamily(marketText, selectionText) {
  const market = String(marketText || '');
  const selection = String(selectionText || '');
  const text = `${market} ${selection}`;
  const sides = pickSides(text);
  const resultSide = sides.some((side) => side === 'home' || side === 'away' || side === 'draw');
  const totalSide = sides.some((side) => side === 'over' || side === 'under');
  if (resultSide && totalSide && /[&+]|over\/under|home\/away/i.test(text)) {
    return { family: 'combo', label: 'Result + total goals' };
  }
  if (/draw no bet|\bdnb\b/i.test(text)) return { family: 'draw_no_bet', label: 'Draw no bet' };
  if (/correct score|exact score|score ?cast/i.test(text)) {
    return { family: 'correct_score', label: 'Correct score' };
  }
  if (/goalscorer|anytime scorer|first scorer|last scorer|player to score|to be booked/i.test(text)) {
    return { family: 'scorer', label: 'Player markets' };
  }
  const key = marketFamily(market) === 'other' ? marketFamily(selection) : marketFamily(market);
  return ENVELOPE_FAMILIES[key] || ENVELOPE_FAMILIES.other;
}

/** What the leg schema can currently express for a family, and what it cannot. */
function supportForFamily(family) {
  if (family === 'correct_score') {
    return {
      expressible: false,
      gap: 'correct_score',
      reason: 'A scoreline needs a two-number score field the leg schema does not carry.',
    };
  }
  if (family === 'scorer') {
    return {
      expressible: false,
      gap: 'player_props',
      reason: 'Player markets need a player entity; a leg only carries fixture and market.',
    };
  }
  if (family === 'cards') {
    return {
      expressible: true,
      note: 'Settlement depends on referee data, which the research feed does not supply.',
    };
  }
  if (family === 'corners') {
    return { expressible: true, note: 'Carries only when the fixture prices a corner total.' };
  }
  if (family === 'combo') {
    return { expressible: true, note: 'Both components are kept in selection.sides.' };
  }
  if (family === 'other') {
    return {
      expressible: false,
      gap: 'unclassified',
      reason: 'The market name does not map to a known family, so only the raw text is kept.',
    };
  }
  return { expressible: true };
}

function envelopeStatus(leg, carried) {
  const text = `${leg.market || ''} ${leg.selection || ''}`;
  if (/\bvoid\b/i.test(text)) return 'void';
  if (/\bcash ?out\b/i.test(text)) return 'cashed_out';
  return carried ? 'mapped' : 'skipped';
}

function envelopeLine(value) {
  const kind = lineKindOf(value);
  return {
    value: Number.isFinite(value) ? value : null,
    kind,
    canPush: kind === 'whole',
  };
}

/**
 * One envelope per reviewed code: every leg decoded into fixture + family +
 * selection + line + period, plus the gaps the schema cannot express yet.
 */
export function conversionEnvelope({
  sourceBook = null,
  code = null,
  legs = [],
  perLeg = [],
  skipped = [],
  bookingCode = null,
  reviewedAt = new Date().toISOString(),
} = {}) {
  const statusByIndex = new Map((perLeg || []).map((row) => [row.index, row.status]));
  const reasonByIndex = new Map((skipped || []).map((row) => [row.index, row.reason]));
  const alternativesByIndex = new Map((skipped || []).map((row) => [row.index, row.alternatives || []]));
  const minted = typeof bookingCode === 'string' ? bookingCode : bookingCode?.code || null;

  const envelopeLegs = (legs || []).map((leg) => {
    const family = canonicalMarketFamily(leg.market, leg.selection);
    const sides = pickSides(`${leg.selection || ''} ${leg.market || ''}`);
    const lineValue = Number.isFinite(leg.line) ? leg.line : goalsLine(`${leg.selection || ''} ${leg.market || ''}`);
    const carried = statusByIndex.get(leg.index) === 'carried';
    const status = envelopeStatus(leg, carried);
    const alternatives = (alternativesByIndex.get(leg.index) || []).map((alt) => {
      const altFamily = canonicalMarketFamily(alt.market, alt.selection);
      const altSides = pickSides(`${alt.selection || ''} ${alt.market || ''}`);
      const altLine = Number.isFinite(alt.line) ? alt.line : goalsLine(`${alt.selection || ''} ${alt.market || ''}`);
      return {
        family: altFamily.family,
        side: sideOf(altSides),
        sides: altSides,
        line: envelopeLine(altLine),
        period: periodOf(alt.market),
        market: alt.market ?? null,
        selection: alt.selection ?? null,
        odds: alt.odds ?? null,
        marketId: alt.marketId ?? null,
        outcomeId: alt.outcomeId ?? null,
        specifier: alt.specifier ?? null,
        reason: alt.reason ?? null,
      };
    });

    return {
      legId: leg.index,
      raw: leg.selection || leg.market || null,
      fixture: {
        eventId: leg.sourceSelection?.eventId || leg.mappedEventId || null,
        home: leg.home || null,
        away: leg.away || null,
        kickoff: leg.kickoff || null,
        // The coupon gives a league name, not one of our keys, so the key stays
        // null rather than being guessed from the label.
        leagueKey: null,
        leagueLabel: leg.league || null,
      },
      market: {
        family: family.family,
        familyLabel: family.label,
        marketId: leg.sourceSelection?.marketId || null,
        specifier: leg.sourceSelection?.specifier ?? null,
        label: leg.market || null,
      },
      selection: {
        side: sideOf(sides),
        sides,
        subject: subjectFor(leg),
        outcomeKey: outcomeKey(leg.selection).replace(/[^a-z0-9]+/g, '_') || null,
        label: leg.selection || null,
      },
      line: envelopeLine(lineValue),
      period: periodOf(`${leg.market || ''} ${leg.selection || ''}`),
      odds: leg.odds ?? null,
      priceSource: 'source_book',
      quotedAt: reviewedAt,
      status,
      support: supportForFamily(family.family),
      implies: impliesFor(`${leg.market || ''} ${leg.selection || ''}`),
      reason: carried ? null : reasonByIndex.get(leg.index) || leg.skipReason || leg.mapReason || null,
      alternatives,
    };
  });

  const mapped = envelopeLegs.filter((leg) => leg.status === 'mapped');
  const eventIds = new Set(mapped.map((leg) => leg.fixture.eventId).filter(Boolean));
  let slipStructure = 'single';
  if (mapped.length > 1) {
    slipStructure = eventIds.size === 1 ? 'same_game_multi' : 'accumulator';
  }

  return {
    schemaVersion: CONVERSION_SCHEMA_VERSION,
    source: { book: sourceBook, code, reviewedAt },
    resolution: {
      matched: mapped.length,
      unmatched: envelopeLegs.length - mapped.length,
      // The fixture matcher does not report close calls, so this stays null
      // instead of claiming none were ambiguous.
      ambiguous: null,
      mintedSportybetCode: minted,
    },
    slipStructure,
    legs: envelopeLegs,
    skipped: envelopeLegs.filter((leg) => leg.status !== 'mapped'),
  };
}

/**
 * The one safer-pick rule, shared by accuracy builds and the editor's
 * "Make it safer" so the two can never disagree.
 *
 * `cover` (builds) only swaps to a market that contains the original pick and
 * only when the book leans against that pick. `mostLikely` also allows the
 * editor to step to the fixture's most likely mainstream pick when the current
 * one is already the favoured side. Both return { market, outcome, fair,
 * sourceSelection, reason } with fair as a 0..1 probability, or null.
 */
export function saferPick(leg, tree, { mode = 'cover' } = {}) {
  const wanted = { ...leg, selection: leg.selection ?? leg.pick };
  const cover = coverPick(wanted, tree);
  if (cover) return cover;
  return mode === 'mostLikely' ? mostLikelyPick(tree, wanted) : null;
}

/**
 * The safer version of a pick the book itself leans against. Returns null when
 * the pick is already the favoured side or no strictly safer market is priced.
 * Only markets whose safer option is a genuine superset are offered.
 */
function coverPick(leg, tree) {
  const found = ticketMarket(tree, leg);
  if (!found) return null;
  const { market, outcome } = found;
  const fair = marketFair(market);
  if (!fair) return null;

  const pickIndex = market.outcomes.indexOf(outcome);
  const pickFair = fair[pickIndex];
  const others = fair.filter((_, index) => index !== pickIndex);
  const best = others.length ? Math.max(...others) : 0;
  const leanedAgainst = market.id === '1' ? pickFair < best : pickFair < 0.5;
  if (!leanedAgainst) return null;

  const pick = String(outcome.desc || '');
  const lower = pick.toLowerCase();

  const offer = (targetMarket, targetOutcome, note) => {
    if (!targetMarket || !targetOutcome) return null;
    const targetFair = marketFair(targetMarket);
    const index = targetMarket.outcomes.indexOf(targetOutcome);
    return {
      market: targetMarket,
      outcome: targetOutcome,
      fair: targetFair && Number.isFinite(targetFair[index]) ? targetFair[index] : null,
      sourceSelection: {
        eventId: String(leg.eventId || ''),
        marketId: String(targetMarket.id),
        specifier: targetMarket.specifier,
        outcomeId: String(targetOutcome.id),
      },
      reason: `${pick} is ${(pickFair * 100).toFixed(0)}% on the book's own de-vig, so it is the side the price leans against. ${note}`,
    };
  };

  if (market.id === '1') {
    const side = /home/.test(lower) ? 'home' : /away/.test(lower) ? 'away' : /draw/.test(lower) ? 'draw' : null;
    const dc = tree.find((node) => node.id === '10');
    if (!dc || !side) return null;
    if (side === 'draw') {
      // Only the two lines containing the draw are supersets; "Home or Away" is not.
      const target = dc.outcomes
        .filter((row) => outcomeKey(row.desc).includes('draw'))
        .sort((a, b) => a.odds - b.odds)[0];
      return target ? offer(dc, target, 'Double chance still covers the draw, with one team added.') : null;
    }
    const wanted = side === 'home' ? 'home or draw' : 'draw or away';
    const target = dc.outcomes.find((row) => outcomeKey(row.desc) === wanted) || null;
    return target ? offer(dc, target, 'Double chance keeps the same result and cannot lose on the draw.') : null;
  }

  if (market.id === '18' || market.id === '19' || market.id === '20') {
    const line = lineNumber(pick);
    if (line === null) return null;
    const over = /^over/.test(lower);
    const family = tree.filter(
      (node) =>
        node.id === market.id &&
        Number.isFinite(node.total) &&
        (market.id === '18' || outcomeKey(node.desc) === outcomeKey(market.desc)),
    );
    const candidate = (node) => {
      const row = node.outcomes.find((out) =>
        over ? /^over/.test(outcomeKey(out.desc)) : /^under/.test(outcomeKey(out.desc)),
      );
      if (!row) return null;
      const nodeFair = marketFair(node);
      const rowFair = nodeFair ? nodeFair[node.outcomes.indexOf(row)] : 0;
      return { node, row, rowFair };
    };
    const options = family
      .filter((node) => (over ? node.total < line : node.total > line))
      .sort((a, b) => (over ? b.total - a.total : a.total - b.total))
      .map(candidate)
      .filter(Boolean);
    if (!options.length) return null;
    // Move just far enough to become the favoured side of that line.
    const target = options.find((row) => row.rowFair >= 0.5) || options[options.length - 1];
    return offer(
      target.node,
      target.row,
      `Same side on the ${over ? 'lower' : 'higher'} line (${target.node.total}) where it is the favoured side.`,
    );
  }

  if (market.id === '16') {
    const side = /home/.test(lower) ? 'home' : /away/.test(lower) ? 'away' : null;
    if (!side) return null;
    const line = Math.abs(Number.isFinite(market.hcp) ? market.hcp : lineNumber(pick));
    if (!line) return null;
    const options = tree
      .filter((node) => node.id === '16' && Number.isFinite(node.hcp) && Math.abs(node.hcp) < line)
      .sort((a, b) => Math.abs(b.hcp) - Math.abs(a.hcp))
      .map((node) => {
        const row = node.outcomes.find((out) => outcomeKey(out.desc) === side);
        if (!row) return null;
        const nodeFair = marketFair(node);
        return { node, row, rowFair: nodeFair ? nodeFair[node.outcomes.indexOf(row)] : 0 };
      })
      .filter(Boolean);
    if (!options.length) return null;
    const target = options.find((row) => row.rowFair >= 0.5) || options[options.length - 1];
    return offer(target.node, target.row, 'The handicap has been moved towards level ball.');
  }

  if (market.id === '60020' || market.id === '60021' || market.id === '60022') {
    if (!/^yes/.test(lower)) return null;
    const oneGoalShorter = { 60020: '60010', 60021: '60011', 60022: '60012' }[market.id];
    const target = tree.find((node) => node.id === oneGoalShorter);
    const row = target ? target.outcomes.find((out) => /^yes/.test(outcomeKey(out.desc))) : null;
    return row ? offer(target, row, 'The same streak one goal shorter is the safer version.') : null;
  }

  if (market.id === '29') {
    if (!/^yes/.test(lower)) return null;
    const target = tree
      .filter((node) => node.id === '18' && Number.isFinite(node.total) && node.total >= 1.5)
      .sort((a, b) => a.total - b.total)[0];
    if (!target) return null;
    const row = target.outcomes.find((node) => /^over/.test(outcomeKey(node.desc)));
    return row
      ? offer(target, row, 'Both teams scoring already forces two goals, so the goals line is the safer version.')
      : null;
  }

  if (market.id === '33' || market.id === '34') {
    if (!/^yes/.test(lower)) return null;
    const one = tree.find((node) => node.id === '1');
    const side = market.id === '33' ? 'home' : 'away';
    const row = one ? one.outcomes.find((node) => outcomeKey(node.desc) === side) : null;
    return row ? offer(one, row, 'A win to nil already contains the plain win.') : null;
  }

  return null;
}

/** The most likely priced pick across the mainstream market families, used when
 * the current pick is already the favoured side and there is nothing to cover.
 * Exotic trees also hold near-certain outcomes; a slip of those is not safer. */
function mostLikelyPick(tree, leg) {
  const SAFE_MARKET =
    /^(1x2|match result|full time result|double chance|draw no bet|over\/under|asian over\/under|both teams to score|total)/i;
  let best = null;
  for (const market of tree || []) {
    const desc = String(market.desc || '');
    if (!SAFE_MARKET.test(desc) || desc.length > 48) continue;
    const outcomes = market.outcomes || [];
    if (outcomes.length < 2) continue;
    const probabilities = marketFair(market);
    if (!probabilities) continue;
    outcomes.forEach((row, index) => {
      const fair = Number(probabilities[index]);
      const price = Number(row.odds);
      if (!Number.isFinite(fair) || !Number.isFinite(price)) return;
      if (fair < 0.55 || fair > 0.9 || price < 1.08) return;
      if (!best || fair > best.fair) best = { market, outcome: row, fair };
    });
  }
  if (!best) return null;
  return {
    ...best,
    sourceSelection: {
      eventId: String(leg?.eventId || ''),
      marketId: String(best.market.id),
      specifier: best.market.specifier ?? null,
      outcomeId: String(best.outcome.id),
    },
    reason: `${best.outcome.desc} is the most likely priced pick on this fixture (${(best.fair * 100).toFixed(0)}% on the book's own de-vig).`,
  };
}

/* ---------------------------------------------------------- edit a code */

// SportyBet's own ceiling for one slip.
const EDIT_MAX_LEGS = 50;

/** Each leg's result on a code, or null when SportyBet no longer reads it. */
async function editResults(code) {
  const res = await fetchWithTimeout(`https://www.sportybet.com/api/ng/orders/share/${encodeURIComponent(code)}`, {
    headers: SPORTYBET_HEADERS,
  }).catch(() => null);
  const payload = await res?.json().catch(() => null);
  const events = payload?.data?.outcomes;
  if (!Array.isArray(events) || !events.length) return null;
  const selections = payload.data.ticket?.selections || payload.data.ticket?.bets || [];
  const { legs } = settleShareEvents(events, selections);
  return new Map(events.map((event, index) => [String(event.eventId), legs[index].result]));
}

function editScorecard(env) {
  const store = storeFromEnv(env);
  return store?.append && store?.removeMember ? createEditScorecard({ store, readResults: editResults }) : null;
}

const percentText = (value) => Number((value * 100).toPrecision(2));

/** What the punters' settled picks say about each kind of bet; {} until enough. */
async function betLessons(env) {
  const kept = memoGet('bet:lessons');
  if (kept) return kept;
  const kinds = await tipsterService(env)
    ?.kinds()
    .catch((error) => logError('Bet kinds could not be read:', error));
  const lessons = kindLessons(kinds || {});
  memoSet('bet:lessons', lessons, 30 * 60_000);
  return lessons;
}

// Team news is worth a short wait, but an edit never fails for want of it.
const EDIT_NEWS_MS = 6000;

/** Team news for each match on a code, by match. A match with none is absent. */
async function editNews(env, legs) {
  const reader = newsReader(env);
  const found = new Map();
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, EDIT_NEWS_MS);
  });
  const read = Promise.all(
    legs
      .filter((leg) => leg.sportId === 'sr:sport:1')
      .map(async (leg) => {
        const league = [leg.country, leg.league].filter(Boolean).join(' · ');
        const news = await reader.forMatch({ home: leg.home, away: leg.away, league }).catch(() => null);
        if (news) found.set(leg.eventId, news);
      }),
  );
  await Promise.race([read, late]);
  clearTimeout(timer);
  return found;
}

const editFixture = (leg, tree) =>
  fixtureMarketContext(
    {
      id: leg.eventId,
      name: leg.event,
      home: { name: leg.home },
      away: { name: leg.away },
      leagueLabel: [leg.country, leg.league].filter(Boolean).join(' · ') || null,
      start: leg.kickoff,
    },
    tree,
  );

async function handleEdit(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }
  const code = extractBookingCode(body.code).toUpperCase();
  if (!code || !CODE_SHAPE.test(code)) return json({ error: 'Paste a SportyBet code or link.' }, 400);
  // No target keeps every match and only swaps picks.
  const target = body.target ? Number(body.target) : null;
  const { minTarget, maxTarget, startBufferMs } = EDIT_LIMITS;
  if (target !== null && !(target >= minTarget && target <= maxTarget)) {
    return json({ error: `Choose total odds between ${minTarget} and ${maxTarget.toLocaleString('en')}.` }, 400);
  }
  const sameKind = body.sameKind === true;
  const likely = body.likely === true;
  const skip = new Set((Array.isArray(body.skip) ? body.skip : []).slice(0, EDIT_MAX_LEGS).map(String));

  let resolved;
  try {
    resolved = await resolveSportyCode(code);
  } catch (error) {
    logError('Edit lookup failed:', error);
    return json({ error: 'SportyBet could not be reached. Try again shortly.' }, 502);
  }
  if (!resolved.ok) return json({ error: `SportyBet cannot read ${code}. Check it, or it may have expired.` }, 400);

  const left = [];
  const leave = (leg, reason) =>
    left.push({
      eventId: leg.eventId,
      event: leg.event,
      pick: leg.selection,
      market: leg.market,
      odds: leg.odds,
      reason,
    });
  const seen = new Set();
  const playable = resolved.legs.filter((leg) => {
    const startsIn = Date.parse(leg.kickoff) - Date.now();
    if (!leg.eventId || !leg.sourceSelection.marketId) leave(leg, 'SportyBet did not return this match.');
    else if (skip.has(String(leg.eventId))) leave(leg, 'Taken out by the check before kickoff.');
    else if (startsIn <= 0) leave(leg, 'Already kicked off.');
    else if (startsIn <= startBufferMs) leave(leg, 'Kicks off in a few minutes.');
    else if (seen.has(leg.eventId)) leave(leg, 'Second pick on the same match.');
    else {
      seen.add(leg.eventId);
      return true;
    }
    return false;
  });
  if (!playable.length) {
    return json({ error: `No match on ${code} can still be played. They have started or are about to.`, left }, 422);
  }

  const { trees, waiting } = await readTrees(env, playable, { code });
  // An edit made from the matches that happened to load would drop the others
  // without a reason the person could see.
  if (waiting.length) {
    const done = playable.length - waiting.length;
    return json(
      {
        error: `SportyBet is limiting requests right now. ${done} of ${playable.length} games are read and saved, so try again in a minute to carry on.`,
        read: done,
      },
      503,
    );
  }
  const [lessons, learned, news] = await Promise.all([betLessons(env), resultPoints(env), editNews(env, playable)]);
  const contexts = new Map(playable.map((leg) => [leg.eventId, editFixture(leg, trees.get(leg.eventId))]));
  const newsOn = (leg, pick) => newsForPick(pick.selection, news.get(leg.eventId));
  const priced = playable
    .map((leg) => {
      const tree = trees.get(leg.eventId);
      const original = tree && currentPick(leg, tree);
      if (!original) {
        leave(leg, tree ? 'This pick is no longer offered.' : 'SportyBet returned no markets for this match.');
        return null;
      }
      const options = swapOptions(leg, original, tree, {
        sameKind,
        likely,
        lessons,
        lean: (pick) => signPoints(signRow(pick, contexts.get(leg.eventId)), learned.signs) / 100,
        against: (pick) => Boolean(newsOn(leg, pick).against),
      });
      if (likely && !options.length && !isLikely(original)) {
        leave(leg, 'No likely pick on this match.');
        return null;
      }
      return { leg, original, options };
    })
    .filter(Boolean);
  if (!priced.length) {
    const error = left.some((row) => row.reason === 'No likely pick on this match.')
      ? 'None of these matches has a likely pick. Untick "Likely picks only" to edit this code.'
      : 'SportyBet is not offering any of these picks right now. Try again shortly.';
    return json({ error, left }, 422);
  }

  const rows = choosePicks(priced, { sameKind, likely });
  let pool = rows;
  let chosen = legsForTarget(pool, target, EDIT_MAX_LEGS);
  let bookingCode = null;
  let message = null;
  // The book can refuse a pick between pricing and minting. Drop what it names
  // and choose again, so the target is still met when it can be.
  for (let attempt = 0; attempt < 3 && chosen.rows.length; attempt += 1) {
    try {
      bookingCode = await createSportyBetBookingCode(chosen.rows.map((row) => row.pick.selection));
      break;
    } catch (error) {
      message = error.message;
      const refused = new Set((error.rejectedIndexes || []).map((index) => chosen.rows[index]));
      if (!refused.size) {
        logError('Edit mint failed:', error);
        break;
      }
      for (const row of refused) leave(row.leg, 'SportyBet would not accept this pick.');
      pool = pool.filter((row) => !refused.has(row));
      chosen = legsForTarget(pool, target, EDIT_MAX_LEGS);
    }
  }
  if (!bookingCode) {
    return json({ error: message || 'SportyBet did not return a code. Try again shortly.', left }, 502);
  }

  const kept = [...chosen.rows].sort((a, b) => Date.parse(a.leg.kickoff) - Date.parse(b.leg.kickoff));
  const onSlip = new Set(kept);
  for (const row of pool) {
    if (!onSlip.has(row)) leave(row.leg, target ? 'Not needed to reach your odds.' : 'Over the 50-match limit.');
  }
  const after = slipNumbers(kept.map((row) => row.pick));
  // Same matches, old picks: the only like-for-like comparison.
  const before = slipNumbers(kept.map((row) => row.original));

  const scorecard = editScorecard(env);
  const id = [...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const saved = scorecard
    ? await scorecard
        .record({ id, code, editedCode: bookingCode.code, target, sameKind, likely, rows: pool, kept })
        .catch((error) => {
          logError('Edit scorecard write failed:', error);
          return null;
        })
    : null;
  await recordToLedger(env, {
    source: 'edit',
    code: bookingCode.code,
    target,
    picks: kept
      .filter((row) => row.leg.sportId === 'sr:sport:1' && row.pick.fair !== null)
      .map((row) => ({
        event: row.leg.event,
        kickoff: row.leg.kickoff,
        market: row.pick.market,
        marketFamily: row.pick.family,
        pick: row.pick.pick,
        price: row.pick.price,
        fair: row.pick.fair,
        news: newsOn(row.leg, row.pick),
        sportySelection: row.pick.selection,
      })),
    fixtures: kept.map((row) => contexts.get(row.leg.eventId)),
  });

  const show = (pick) => ({
    market: pick.market,
    pick: pick.pick,
    kind: FAMILY_LABELS[pick.family],
    price: pick.price,
    chance: pick.fair === null ? null : Math.round(pick.fair * 100),
  });
  return json({
    id: saved ? id : null,
    code,
    target,
    likely,
    reached: chosen.reached,
    bookingCode,
    combined: after.combined,
    chance: percentText(after.chance),
    estimated: after.estimated,
    sameMatches: { combined: before.combined, chance: percentText(before.chance) },
    swaps: kept.filter((row) => row.swapped).length,
    original: {
      combined: Number(resolved.legs.reduce((total, leg) => total * (leg.odds || 1), 1).toFixed(2)),
      picks: resolved.legs.map(slipPick),
    },
    legs: kept.map((row) => ({
      eventId: row.leg.eventId,
      event: row.leg.event,
      league: row.leg.league,
      kickoff: row.leg.kickoff,
      ...show(row.pick),
      from: row.swapped ? show(row.original) : null,
      why: row.why,
    })),
    left,
  });
}

async function handleEditScore(url, env) {
  const scorecard = editScorecard(env);
  if (!scorecard) return json({ error: 'The edit scorecard needs the Upstash Redis database.' }, 503);
  const ids = [...new Set((url.searchParams.get('ids') || '').split(','))]
    .filter((id) => EDIT_ID.test(id))
    .slice(0, 20);
  // A small settle on read keeps results current between daily runs.
  await scorecard.settle({ limit: 3 }).catch((error) => logError('Edit scorecard settle failed:', error));
  return json(await scorecard.report(ids));
}

async function handleTrim(request) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }

  const code = extractBookingCode(body.code).slice(0, 24);
  const target = Number(body.target);
  // cap: true keeps the slip at or under the target ("below 20 odds") instead
  // of building up to it.
  const cap = body.cap === true;
  if (!code) return json({ error: 'Paste the code first' }, 400);
  if (!(target >= 1.2 && target <= 100000))
    return json({ error: 'Give a target combined price between 1.20 and 100,000' }, 400);

  let resolved;
  try {
    resolved = await resolveSportyCode(code);
  } catch (error) {
    logError('Slip trim lookup failed:', error);
    return json(
      {
        error: 'The bookmaker slip reader is unavailable right now. Verify the code or try again shortly.',
      },
      502,
    );
  }
  if (!resolved.ok) {
    return json(
      {
        error:
          'The SportyBet reader could not resolve this code. Verify it or paste the match names and picks into Ask.',
      },
      400,
    );
  }

  // A leg that has kicked off cannot go on a new pre-match code, and its
  // price is stale, so it is reported rather than kept.
  const hasStarted = (leg) => leg.kickoff && Date.parse(leg.kickoff) <= Date.now();
  const started = resolved.legs
    .filter(hasStarted)
    .map((leg) => leg.event)
    .filter(Boolean);
  const legs = resolved.legs
    .filter((leg) => leg.odds && leg.odds > 1 && !hasStarted(leg))
    .map((leg) => ({ ...leg, implied: 1 / leg.odds }))
    .sort((a, b) => b.implied - a.implied);
  if (!legs.length) {
    return json(
      {
        error: started.length
          ? `Every leg on ${code} has already kicked off, so there is nothing left to trim.`
          : 'This code has no priced legs to trim.',
        started,
      },
      422,
    );
  }

  // Re-price a safer option for every leg on the slip: the safer market when the
  // book leans against the pick, otherwise the fixture's most likely mainstream
  // pick. One market tree per fixture, capped at the share-code limit.
  const swapStartedAt = Date.now();
  const riskiest = new Map();
  for (const leg of legs) {
    if (!leg.eventId) continue;
    const current = riskiest.get(leg.eventId);
    if (current === undefined || leg.implied < current) riskiest.set(leg.eventId, leg.implied);
  }
  const eventIds = [...riskiest.entries()]
    .sort((a, b) => a[1] - b[1])
    .slice(0, MAX_SHARE_SELECTIONS)
    .map(([eventId]) => eventId);
  const trees = new Map();
  await mapLimit(eventIds, 4, async (eventId) => {
    try {
      trees.set(eventId, await sportyEventTree(eventId));
    } catch {
      trees.set(eventId, null);
    }
  });
  const pricedFixtures = [...trees.values()].filter(Boolean).length;

  const effective = legs
    .map((leg) => {
      const tree = leg.eventId ? trees.get(leg.eventId) : null;
      if (!tree) return leg;
      let option;
      try {
        option = saferPick(leg, tree, { mode: 'mostLikely' });
      } catch {
        option = null;
      }
      const optionOdds = Number(option?.outcome?.odds);
      // The most likely mainstream pick can be the leg's own pick, which is not a swap.
      const samePick =
        option &&
        leg.sourceSelection &&
        String(option.sourceSelection.marketId) === String(leg.sourceSelection.marketId) &&
        String(option.sourceSelection.outcomeId) === String(leg.sourceSelection.outcomeId) &&
        String(option.sourceSelection.specifier ?? '') === String(leg.sourceSelection.specifier ?? '');
      if (!option || samePick || !Number.isFinite(optionOdds) || optionOdds <= 1 || optionOdds === leg.odds) return leg;
      return {
        ...leg,
        market: option.market.desc,
        selection: option.outcome.desc,
        odds: optionOdds,
        implied: 1 / optionOdds,
        sourceSelection: option.sourceSelection,
        from: {
          market: leg.market,
          selection: leg.selection,
          odds: leg.odds,
          implied: Number((leg.implied * 100).toFixed(0)),
        },
        swapFair: option.fair,
        swapReason: option.reason,
      };
    })
    .sort((a, b) => b.implied - a.implied);

  const kept = [];
  let combined = 1;
  for (const leg of effective) {
    if (cap) {
      if (combined * leg.odds > target) continue;
    } else if (combined >= target) break;
    kept.push(leg);
    combined *= leg.odds;
  }

  const keptLegs = new Set(kept);
  const dropped = effective.filter((leg) => !keptLegs.has(leg));
  const swaps = kept.filter((leg) => leg.from);
  const weakest = dropped.slice(0, 12).map((leg) => ({
    event: leg.event,
    market: leg.from ? leg.from.market : leg.market,
    selection: leg.from ? leg.from.selection : leg.selection,
    odds: leg.from ? leg.from.odds : leg.odds,
    implied: leg.from ? leg.from.implied : Number((leg.implied * 100).toFixed(0)),
  }));

  let bookingCode = null;
  let bookingCodeMessage = 'No native code was created because the kept selections could not be verified.';
  const selections = kept.map((leg) => leg.sourceSelection);
  if (selections.length > MAX_SHARE_SELECTIONS) {
    bookingCodeMessage = `No native code was created because the kept slip exceeds the ${MAX_SHARE_SELECTIONS}-selection share limit.`;
  } else if (
    selections.length &&
    selections.every((selection) => selection?.eventId && selection?.marketId && selection?.outcomeId)
  ) {
    try {
      bookingCode = await createSportyBetBookingCode(selections);
      bookingCodeMessage =
        'A new SportyBet code was created from the kept legs. Check the refreshed slip before placing a bet.';
    } catch (error) {
      logError('Trimmed SportyBet code creation failed:', error);
      bookingCodeMessage = String(error?.message || 'SportyBet could not create the trimmed code.');
    }
  }

  const trimmed = Number(combined.toFixed(2));
  return json({
    code,
    target,
    cap,
    combined: trimmed,
    reached: cap ? kept.length > 0 && combined <= target : combined >= target,
    bookingCode,
    bookingCodeMessage,
    kept: kept.map((leg) => ({
      event: leg.event,
      market: leg.market,
      selection: leg.selection,
      odds: leg.odds,
      implied: Number((leg.implied * 100).toFixed(0)),
      swapped: Boolean(leg.from),
      from: leg.from || null,
    })),
    swapped: swaps.map((leg) => ({
      event: leg.event,
      from: { market: leg.from.market, selection: leg.from.selection, odds: leg.from.odds },
      to: {
        market: leg.market,
        selection: leg.selection,
        odds: leg.odds,
        fair: leg.swapFair,
      },
      why: leg.swapReason,
    })),
    checked: pricedFixtures,
    started,
    swapMs: Date.now() - swapStartedAt,
    dropped: dropped.length,
    avoid: weakest,
    note: cap
      ? "Legs are kept safest-first by implied probability while the combined price stays at or under the limit; a leg that would push it over is skipped. Where a pick is the side SportyBet's own de-vig leans against, the safer market on the same fixture is substituted from its live market tree; otherwise the fixture's most likely mainstream pick on the same de-vig is offered as a swap."
      : "Legs are kept safest-first by implied probability until the target is met. Where a pick is the side SportyBet's own de-vig leans against, the safer market on the same fixture is substituted from its live market tree; otherwise the fixture's most likely mainstream pick on the same de-vig is offered as a swap — those prices and swaps are listed separately from the legs that were cut.",
  });
}

async function handleResearch(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }

  const query = String(body.query || '').slice(0, 120);
  const eventId = body.eventId ? String(body.eventId) : null;
  const requested = String(body.sport || 'epl');
  // "all"/"football" search every football league we price, including the
  // research-only ones that never appear in the feed chips.
  const wide = requested === 'all' || requested === 'football';
  if (!LEAGUES[requested] && !wide) return json({ error: `Unknown sport "${requested}"` }, 400);

  const key = wide ? null : requested;
  let events;
  try {
    if (wide) {
      const packs = await mapLimit(SLIP_RESEARCH_LEAGUES, 8, async (leagueKey) => {
        try {
          const pack = await loadEventsCached(env, leagueKey);
          return (pack.events || []).map((event) => ({
            ...event,
            league: leagueKey,
            leagueLabel: event.leagueLabel || LEAGUES[leagueKey].label,
          }));
        } catch {
          return [];
        }
      });
      events = packs.flat();
    } else {
      ({ events } = await loadEvents(env, key));
    }
  } catch (error) {
    logError('Research fixture lookup failed:', error);
    return json({ error: 'Could not load fixtures right now. Please retry shortly.' }, 502);
  }

  const upcoming = events.filter((event) => !event.completed);
  const scope = wide ? 'football' : LEAGUES[key].label;
  const candidate = (event) => ({
    id: event.id,
    name: event.name,
    start: event.start,
    league: event.leagueLabel,
  });

  if (eventId) {
    const chosen = upcoming.find((event) => event.id === eventId);
    if (!chosen) return json({ error: 'Event not found in the current feed' }, 404);
    return json(await buildReport(env, chosen));
  }

  if (!query.trim()) {
    return json({ candidates: upcoming.slice(0, 10).map(candidate) });
  }

  const ranked = upcoming
    .map((event) => ({ event, score: scoreEvent(event, query) }))
    .sort((a, b) => b.score - a.score);

  const strong = ranked.filter((row) => row.score >= 0.5);
  if (!strong.length) {
    return json(
      {
        error: `No upcoming ${scope} fixture matched "${query}"`,
        candidates: upcoming.slice(0, 10).map(candidate),
      },
      404,
    );
  }

  if (strong.length > 1 && strong[0].score === strong[1].score) {
    return json({
      ambiguous: true,
      candidates: strong.slice(0, 6).map((row) => candidate(row.event)),
    });
  }

  return json(await buildReport(env, strong[0].event));
}

async function buildReport(env, event) {
  const context = await fetchMatchContext(event).catch(() => null);
  const { ai, aiError } = await aiNarrate(env, event, context);
  const sourceName =
    event.source === 'sportybet'
      ? 'SportyBet Nigeria · 1X2'
      : event.source === 'oddsapi'
        ? 'The Odds API · multi-bookmaker'
        : 'ESPN scoreboard feed';
  const sources = [{ name: sourceName, kind: 'feed' }];
  if (event.books.length) {
    sources.push({
      name: `Prices: ${[...new Set(event.books.map((b) => b.book))].join(', ')}`,
      kind: 'market',
    });
  }

  const notes = [];
  if (event.books.length <= 1) {
    notes.push('Only one bookmaker is available for this fixture, so no line-shopping edge can be measured.');
  }
  if (!event.market) {
    notes.push('No moneyline prices were published yet, so probabilities are unavailable.');
  }
  if (!aiConfigured(env)) {
    notes.push('AI narrative is off. Add GROQ_API_KEY to enable it — market numbers are computed either way.');
  }

  return {
    event,
    ai,
    aiError,
    context,
    sources,
    notes,
    generatedAt: new Date().toISOString(),
  };
}

async function handleConvert(request) {
  if (!sameOrigin(request)) return json({ error: 'Cross-origin request rejected' }, 403);
  let body;
  try {
    body = await readBody(request);
  } catch (error) {
    return json({ error: String(error.message || 'Invalid body') }, 400);
  }

  const text = String(body.text || '').slice(0, 2000);
  if (!text.trim()) return json({ error: 'Paste at least one selection' }, 400);

  const legs = [];
  const errors = [];
  const seen = new Set();

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const oddsMatch = trimmed.match(/@?\s*(\d+(?:\.\d+)?)\s*$/);
    if (!oddsMatch) {
      errors.push(`No decimal odds found in: "${trimmed.slice(0, 60)}"`);
      continue;
    }
    const odds = Number(oddsMatch[1]);
    if (!Number.isFinite(odds) || odds <= 1) {
      errors.push(`Odds must be greater than 1.00: "${trimmed.slice(0, 60)}"`);
      continue;
    }
    const selection = trimmed
      .slice(0, oddsMatch.index)
      .replace(/[-–—@|]+$/, '')
      .trim();
    if (!selection) {
      errors.push(`No selection name in: "${trimmed.slice(0, 60)}"`);
      continue;
    }
    const fingerprint = tokens(selection).sort().join(' ');
    if (fingerprint && seen.has(fingerprint)) {
      errors.push(`Duplicate selection removed: "${selection.slice(0, 60)}"`);
      continue;
    }
    if (fingerprint) seen.add(fingerprint);
    legs.push({ selection, odds, raw: trimmed });
  }

  if (!legs.length) return json({ error: 'No valid legs found', errors }, 400);

  const combined = legs.reduce((total, leg) => total * leg.odds, 1);
  const impliedProb = 1 / combined;

  return json({
    legs,
    errors,
    combined: Number(combined.toFixed(4)),
    combinedAmerican: decimalToAmerican(combined),
    impliedProb,
    fairOddsIfEven: Number((1 / impliedProb).toFixed(4)),
    note: 'Rebuilt from the prices you pasted at equivalent decimal odds. A native SportyBet booking code can be created from a researched build; Bet9ja, BetKing, GokaBet and 1xBet codes cannot be minted here.',
  });
}

/* -------------------------------------------- public read-only conversion */

// A public GET that mints a code is a real write on the bookmaker's side, so it
// is capped per client, takes no body and always says what it did.
const PUBLIC_CONVERT_PER_MINUTE = 20;
const publicConvertHits = new Map();

function publicBookSlug(value) {
  const key = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (key === 'sportybet' || key === 'sportybetng' || key === 'sb') return 'sportybet';
  if (key === 'bet9ja' || key === 'b9') return 'bet9ja';
  return null;
}

function localPublicLimit(key, max = PUBLIC_CONVERT_PER_MINUTE, windowMs = 60_000) {
  const now = Date.now();
  const hit = publicConvertHits.get(key);
  if (!hit || now - hit.start >= windowMs) {
    // Isolates are recycled, but a bounded map keeps a hot one from growing.
    if (publicConvertHits.size > 5000) publicConvertHits.clear();
    publicConvertHits.set(key, { start: now, count: 1 });
    return true;
  }
  hit.count += 1;
  return hit.count <= max;
}

async function publicConvertAllowed(env, request) {
  const client =
    request.headers.get('cf-connecting-ip') ||
    (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown-client';
  if (env.REQUIRE_RATE_LIMITING && !env.PUBLIC_RATE_LIMITER) {
    throw new Error('Public conversion rate limiter is not configured');
  }
  if (env.PUBLIC_RATE_LIMITER) {
    const { success } = await env.PUBLIC_RATE_LIMITER.limit({ key: `convert:${client}` });
    if (!success) return false;
  }
  return localPublicLimit(`convert:${client}`);
}

function htmlEscape(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
}

function publicJson(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    },
  });
}

function publicConvertPage(result, status = 200) {
  const ok = Boolean(result.ok);
  const rows = (result.legs || [])
    .map(
      (leg, index) => `<tr>
      <td>${index + 1}</td>
      <td>${htmlEscape(leg.event || '\u2014')}</td>
      <td>${htmlEscape([leg.market, leg.selection].filter(Boolean).join(' \u00b7 ') || '\u2014')}</td>
      <td class="n">${leg.odds != null ? htmlEscape(leg.odds) : '\u2014'}</td>
    </tr>`,
    )
    .join('');
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${ok ? htmlEscape(result.converted || result.source) : 'Conversion failed'} \u00b7 Sport Analyst</title>
<style>
:root{color-scheme:dark}
body{margin:0;padding:32px 20px;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;background:#0b0f14;color:#e7edf5}
main{max-width:720px;margin:0 auto}
h1{font-size:19px;margin:0 0 6px}
p{margin:8px 0;color:#a9b7c6}
.tag{display:inline-block;padding:2px 8px;border-radius:999px;background:#182231;color:#9fb3c8;font-size:12px;margin-right:6px}
.big{font-size:26px;font-weight:700;letter-spacing:.06em;color:#fff;margin:12px 0 4px}
a.btn{display:inline-block;margin-top:12px;padding:10px 16px;border-radius:8px;background:#e23b3b;color:#fff;text-decoration:none;font-weight:600}
table{width:100%;border-collapse:collapse;margin-top:18px;font-size:14px}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid #1e2a38;vertical-align:top}
th{color:#7f93a8;font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.warn{color:#f0b429}
</style></head>
<body><main>
  <h1>Sport Analyst \u00b7 read-only conversion</h1>
  <p><span class="tag">${htmlEscape(result.source || '')}</span>${result.to ? `<span class="tag">\u2192 ${htmlEscape(result.to)}</span>` : ''}${result.partial ? '<span class="tag warn">partial</span>' : ''}</p>
  ${
    ok
      ? `<div class="big">${htmlEscape(result.converted)}</div>
      <p>${htmlEscape(result.legCount ?? 0)} leg(s) \u00b7 combined ${htmlEscape(result.combined ?? '\u2014')}${(result.skipped || []).length ? ` \u00b7 ${(result.skipped || []).length} left out` : ''}</p>
      ${result.slipUrl ? `<a class="btn" href="${htmlEscape(result.slipUrl)}" rel="noopener noreferrer">Open on SportyBet \u2197</a>` : ''}`
      : '<div class="big">No code created</div>'
  }
  ${result.message ? `<p>${htmlEscape(result.message)}</p>` : ''}
  ${rows ? `<table><thead><tr><th>#</th><th>Fixture</th><th>Pick</th><th class="n">Price</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
  <p style="margin-top:22px;font-size:13px">Read-only: this page builds a fresh SportyBet share code from the source slip and never changes the source. Prices may have moved \u2014 check the destination slip before placing a bet.</p>
  <p style="font-size:13px">JSON: <a href="${htmlEscape(result.links?.json || '#')}">${htmlEscape(result.links?.json || '')}</a></p>
</main></body></html>`;
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    },
  });
}

async function handlePublicConvert(request, fromRaw, toRaw, codeRaw, wantsJson, url) {
  const from = publicBookSlug(fromRaw);
  const to = publicBookSlug(toRaw);
  const code = String(codeRaw || '').toUpperCase();
  const origin = new URL(request.url).origin;
  const path = `/convert/${String(fromRaw).toLowerCase()}-to-${String(toRaw).toLowerCase()}/${code}`;
  const links = { html: `${origin}${path}`, json: `${origin}${path}.json` };
  const base = {
    readOnly: true,
    from: from || String(fromRaw).toLowerCase(),
    to: to || String(toRaw).toLowerCase(),
    source: code,
    links,
  };
  const send = (status, payload) => (wantsJson ? publicJson(payload, status) : publicConvertPage(payload, status));

  if (!from) {
    return send(501, {
      ...base,
      ok: false,
      message: `${fromRaw} is not a supported source. SportyBet and Bet9ja booking codes can be read here today.`,
    });
  }
  if (!to || to !== 'sportybet') {
    return send(501, {
      ...base,
      ok: false,
      message: `${toRaw} cannot receive a minted code. Conversions into Bet9ja, BetKing, GokaBet and 1xBet are not integrated, so only SportyBet is a supported destination.`,
    });
  }

  // The conversion itself stays in one place: the same handler the app uses,
  // called with our own origin so the same-origin guard passes.
  let response;
  try {
    response = await handleCodeConvert(
      new Request(`${origin}/api/convert-code`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ code, target: 'sportybet', from: from || undefined }),
      }),
    );
  } catch (error) {
    logError('Public conversion failed:', error);
    return send(502, {
      ...base,
      ok: false,
      message: 'The SportyBet conversion service could not be reached. Try again shortly.',
    });
  }

  const data = await response.json().catch(() => ({}));
  const booking = data.bookingCode || null;
  const legs = Array.isArray(data.legsList) ? data.legsList : [];
  const payload = {
    ...base,
    ok: Boolean(response.ok && booking),
    converted: booking ? booking.code : null,
    slipUrl: booking ? `${origin}${booking.url}` : null,
    combined: data.combined ?? null,
    legCount: legs.length,
    legs,
    partial: Boolean(data.partial),
    perLeg: Array.isArray(data.perLeg) ? data.perLeg : [],
    skipped: data.skipped || [],
    message: data.note || data.error || null,
  };
  // ?format=json returns the structured envelope instead of the page-shaped
  // payload. The HTML page and the default JSON are unchanged.
  if (data.envelope && url && url.searchParams.get('format') === 'json') {
    return publicJson(data.envelope, payload.ok ? 200 : response.status || 422);
  }
  return send(payload.ok ? 200 : response.status || 422, payload);
}

async function route(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname.startsWith('/api/') && request.method !== 'OPTIONS') {
    if (pathname !== '/api/health' && env.REQUIRE_RATE_LIMITING && !env.API_RATE_LIMITER) {
      return rateLimitUnavailable('API rate limiting is not configured. Please try again later.');
    }

    const client = request.headers.get('CF-Connecting-IP') || 'unknown-client';
    const key = `${client}:${pathname}`;
    if (env.API_RATE_LIMITER) {
      let success;
      try {
        ({ success } = await env.API_RATE_LIMITER.limit({ key }));
      } catch (error) {
        logError('API rate limiter failed:', error);
        return rateLimitUnavailable('API rate limiting is temporarily unavailable. Please try again later.');
      }
      if (!success) {
        return rateLimitError('Too many requests. Please wait a minute and try again.');
      }
    }

    const usesAiRateLimit = [
      '/api/split',
      '/api/live/read',
      '/api/research',
      '/api/ask',
      '/api/slip',
      '/api/convert-code',
      '/api/slip-picture',
      '/api/combine',
      '/api/trim',
      '/api/edit',
      '/api/build',
      '/api/plan',
      '/api/plan/code',
      '/api/slips/check',
      '/api/rebuild',
      '/api/reprice',
    ].includes(pathname);
    if (usesAiRateLimit && env.REQUIRE_RATE_LIMITING && !env.AI_RATE_LIMITER) {
      return rateLimitUnavailable('Research rate limiting is not configured. Please try again later.');
    }
    if (usesAiRateLimit && env.AI_RATE_LIMITER) {
      let success;
      try {
        ({ success } = await env.AI_RATE_LIMITER.limit({ key }));
      } catch (error) {
        logError('Research rate limiter failed:', error);
        return rateLimitUnavailable('Research rate limiting is temporarily unavailable. Please try again later.');
      }
      if (!success) {
        return rateLimitError('The research service is busy. Please wait a minute before trying again.');
      }
    }

    // Minting is the expensive path: /api/build scans leagues and every
    // /api/edit, /api/rebuild or /api/reprice call reads SportyBet market trees. A daily
    // per-client ceiling keeps one busy tab from exhausting that budget.
    const usesMintLimit = ['/api/build', '/api/edit', '/api/plan/code', '/api/rebuild', '/api/reprice'].includes(
      pathname,
    );
    if (usesMintLimit && env.REQUIRE_RATE_LIMITING && !env.MINT_RATE_LIMITER) {
      return rateLimitUnavailable('Mint rate limiting is not configured. Please try again later.');
    }
    if (usesMintLimit && env.MINT_RATE_LIMITER) {
      let success;
      try {
        ({ success } = await env.MINT_RATE_LIMITER.limit({ key: `mint:${client}` }));
      } catch (error) {
        logError('Mint rate limiter failed:', error);
        return rateLimitUnavailable('Mint rate limiting is temporarily unavailable. Please try again later.');
      }
      if (!success) {
        return rateLimitError(
          'Today’s slip-building limit is used up. Building and re-pricing reset at midnight Lagos time.',
        );
      }
    }
  }

  if (request.method === 'OPTIONS' && pathname.startsWith('/api/')) {
    return new Response(null, {
      status: 204,
      headers: { allow: 'GET,POST,OPTIONS', 'cache-control': 'no-store' },
    });
  }

  if (pathname === '/api/health') {
    return json({
      ok: true,
      name: 'Sport Analyst',
      ai: aiConfigured(env),
      model: aiConfigured(env) ? aiModel(env) : null,
      aiChain: aiProviders(env).map((provider) => `${provider.label}: ${provider.model}`),
      rateLimiting: {
        api: Boolean(env.API_RATE_LIMITER),
        ai: Boolean(env.AI_RATE_LIMITER),
        publicConversion: Boolean(env.PUBLIC_RATE_LIMITER),
        mint: Boolean(env.MINT_RATE_LIMITER),
      },
      live: { stats: apiFootballConfigured(env), alerts: pushConfigured(env) },
      oddsProvider: 'sportybet',
      extraBooks: env.ODDS_API_KEY ? 'the-odds-api' : null,
      platforms: PLATFORMS,
      football: FOOTBALL_LEAGUES.map((k) => ({ key: k, label: LEAGUES[k].label })),
      other: Object.keys(LEAGUES)
        .filter((k) => LEAGUES[k].sport !== 'soccer')
        .map((k) => ({ key: k, label: LEAGUES[k].label })),
      leagues: Object.fromEntries(Object.entries(LEAGUES).map(([k, v]) => [k, v.label])),
    });
  }

  if (pathname === '/api/canary' && request.method === 'GET') return handleCanary(request, env);
  if (pathname === '/api/share' || pathname.startsWith('/api/share/')) return handleShare(request, env, pathname);
  if (pathname === '/api/odds' && request.method === 'GET') return handleOdds(url, env);
  if (pathname === '/api/research' && request.method === 'POST') return handleResearch(request, env);
  if (pathname === '/api/convert' && request.method === 'POST') return handleConvert(request);
  if (pathname === '/api/ask' && request.method === 'POST') return handleAsk(request, env);
  if (pathname === '/api/slip' && request.method === 'POST') return handleSlip(request, env);
  if (pathname === '/api/convert-code' && request.method === 'POST') return handleCodeConvert(request, env);
  if (pathname === '/api/slip-picture' && request.method === 'POST') return handleSlipPicture(request, env);
  if (pathname === '/api/combine' && request.method === 'POST') return handleCombine(request);
  if (pathname === '/api/trim' && request.method === 'POST') return handleTrim(request);
  if (pathname === '/api/edit' && request.method === 'POST') return handleEdit(request, env);
  if (pathname === '/api/edit/score' && request.method === 'GET') return handleEditScore(url, env);
  if (pathname === '/api/build' && request.method === 'POST') return handleBuild(request, env);
  if (pathname === '/api/plan' && request.method === 'POST') return handlePlan(request, env);
  if (pathname === '/api/plan/code' && request.method === 'POST') return handlePlanCode(request, env);
  if (pathname === '/api/games-open' && request.method === 'GET') return handleGamesOpen(env);
  if (pathname === '/api/slips/check' && request.method === 'POST') return handleSlipsCheck(request, env);
  if (pathname === '/api/sync' && request.method === 'POST') return handleSync(request, env);
  if (pathname === '/api/card-results' && request.method === 'POST') return handleCardResults(request, env);
  if (pathname === '/api/rebuild' && request.method === 'POST') return handleRebuild(request);
  if (pathname === '/api/reprice' && request.method === 'POST') return handleReprice(request);
  if (pathname === '/api/split' && request.method === 'POST') return handleSplit(request);
  if (pathname === '/api/settle' && request.method === 'POST') return handleSettle(request);
  if (pathname === '/api/live/slip' && request.method === 'GET') return handleLiveSlip(url, env);
  if (pathname === '/api/live/match' && request.method === 'GET') return handleLiveMatch(url, env);
  if (pathname === '/api/live/read' && request.method === 'POST') return handleLiveRead(request, env);
  if (pathname === '/api/live/poll' && (request.method === 'GET' || request.method === 'POST'))
    return handleLivePoll(request, env);
  if (pathname.startsWith('/api/push/')) return handlePush(request, env, pathname);
  if (
    (pathname === '/api/ledger' || pathname.startsWith('/api/ledger/')) &&
    (request.method === 'GET' || request.method === 'POST')
  )
    return handleLedger(request, env, pathname);
  if (pathname === '/api/feed' || pathname.startsWith('/api/feed/')) return handleFeed(request, env, pathname);
  if (pathname === '/api/telegram' || pathname.startsWith('/api/telegram/'))
    return handleTelegram(request, env, pathname);
  if (pathname === '/api/tipsters' || pathname.startsWith('/api/tipsters/'))
    return handleTipsters(request, env, pathname);

  if (pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);

  // Public read-only conversion: /convert/<from>-to-<to>/<CODE>, plus a .json
  // variant for assistants. GET only, capped per client, no body accepted.
  const publicConvert = pathname.match(
    /^\/convert\/([a-z0-9-]{2,20})-to-([a-z0-9-]{2,20})\/([A-Za-z0-9-]{4,24})(\.json)?$/,
  );
  if (publicConvert) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          allow: 'GET,HEAD,OPTIONS',
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET,HEAD,OPTIONS',
          'cache-control': 'no-store',
        },
      });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return publicJson({ error: 'This endpoint is read-only. Use GET.' }, 405);
    }
    let allowed;
    try {
      allowed = await publicConvertAllowed(env, request);
    } catch (error) {
      logError('Public conversion rate limiter failed:', error);
      const unavailable = publicJson(
        { error: 'Conversion rate limiting is temporarily unavailable. Please try again shortly.' },
        503,
      );
      unavailable.headers.set('retry-after', '60');
      return unavailable;
    }
    if (!allowed) {
      const limited = publicJson({ error: 'Too many conversions from this client. Wait a minute and try again.' }, 429);
      limited.headers.set('retry-after', '60');
      return limited;
    }
    return handlePublicConvert(
      request,
      publicConvert[1],
      publicConvert[2],
      publicConvert[3],
      Boolean(publicConvert[4]),
      url,
    );
  }

  // Booking-code hand-off. A slip link is /go/sportybet/<CODE> and resolves to
  // a 302 at the bookie, so the destination is never constructed in the client.
  const slipRedirect = pathname.match(/^\/go\/sportybet\/([A-Za-z0-9-]{4,24})$/);
  if (slipRedirect) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ error: 'Method not allowed' }, 405);
    }
    return new Response(null, {
      status: 302,
      headers: {
        location: sportyBetSlipTarget(slipRedirect[1]),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      },
    });
  }

  if (env.ASSETS) return env.ASSETS.fetch(request);
  return new Response('Not found', { status: 404 });
}

export default {
  async fetch(request, env) {
    try {
      return withSecurityHeaders(await route(request, env));
    } catch (error) {
      logError('Worker request failed:', error);
      return withSecurityHeaders(
        json({ error: 'The service could not complete this request. Please try again.' }, 500),
      );
    }
  },
};
