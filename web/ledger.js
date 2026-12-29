/* Prediction ledger.
 *
 * Every time the builder runs, each option it priced is written down before
 * kickoff: the SportyBet selection, price, the book's de-vigged probability,
 * the fixture's wider market (1X2, over 2.5, both teams to score) and whether
 * the option made it onto the slip. That is several dozen observations per
 * build instead of the three to six legs on the slip, and it does not only
 * contain what the builder already liked.
 *
 * Results come from SportyBet's results list (final and half-time scores),
 * and each selection is settled from the 90-minute score by the rules of its
 * market. Team form and head-to-head are added later, by the daily cron, from
 * ESPN schedules filtered to matches played before kickoff, so nothing that
 * happened after the prediction can leak into its features.
 *
 * The report scores the probabilities (Brier score, log loss, calibration);
 * the CSV export is the training and test set for a better model, which only
 * replaces the market numbers if it beats them on later fixtures.
 *
 * Storage is an append-only list per Lagos day (atomic, so concurrent builds
 * never overwrite each other) plus one results document per day that only the
 * settler writes.
 */

import { marketKey, marketLabel } from './public/market-name.js';
import { isStreakMarket, streakHappened } from './streak.js';
import { fitStreakModel } from './streak-model.js';

const KEY_PREFIX = 'sport-analyst:ledger';
const DAYS_KEY = `${KEY_PREFIX}:days`;
const SETTLE_AFTER_MS = 2.5 * 60 * 60 * 1000;
const LOOKBACK_DAYS = 10;
const DAY_MS = 86_400_000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

const logKey = (day) => `${KEY_PREFIX}:log:${day}`;
const resultsKey = (day) => `${KEY_PREFIX}:results:${day}`;

export function ledgerDay(ms) {
  return new Date(ms + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

/** [start, end) of a Lagos calendar day in epoch ms. */
export function lagosDayWindow(day) {
  const start = Date.parse(`${day}T00:00:00Z`) - LAGOS_OFFSET_MS;
  return [start, start + DAY_MS];
}

const finite = (value) => (value !== null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null);
const round = (value, places = 4) => (value === null ? null : Number(value.toFixed(places)));

export function selectionKey(selection) {
  if (!selection?.eventId) return null;
  return [selection.eventId, selection.marketId, selection.specifier ?? '', selection.outcomeId].join('|');
}

function specifierNumber(specifier, name) {
  const match = String(specifier || '').match(new RegExp(`${name}=(-?[0-9.]+)`));
  return match ? Number(match[1]) : null;
}

/**
 * Settles one SportyBet selection from a 90-minute score. Returns 'won',
 * 'lost', 'void' (a push or a draw-no-bet draw) or null for a market this
 * cannot settle from the score alone. A streak market may also need the goal
 * order, passed as score.goals.
 */
export function settleFromScore(selection, score) {
  if (!selection || !score) return null;
  const home = Number(score.home);
  const away = Number(score.away);
  if (!Number.isInteger(home) || !Number.isInteger(away)) return null;
  const outcome = String(selection.outcomeId);
  const verdict = (value) => (value > 0 ? 'won' : value < 0 ? 'lost' : 'void');
  const yes = (condition) => (outcome === '74' ? condition : outcome === '76' ? !condition : null);
  const asResult = (value) => (value === null ? null : value ? 'won' : 'lost');

  switch (String(selection.marketId)) {
    case '1':
      return asResult({ 1: home > away, 2: home === away, 3: home < away }[outcome] ?? null);
    case '10':
      return asResult({ 9: home >= away, 10: home !== away, 11: home <= away }[outcome] ?? null);
    case '11':
      if (home === away) return 'void';
      return asResult({ 4: home > away, 5: home < away }[outcome] ?? null);
    case '16': {
      const hcp = specifierNumber(selection.specifier, 'hcp');
      if (hcp === null || Math.abs(hcp * 2 - Math.round(hcp * 2)) > 1e-9) return null;
      const margin = home + hcp - away;
      if (outcome === '1714') return verdict(margin);
      if (outcome === '1715') return verdict(-margin);
      return null;
    }
    case '18':
    case '19':
    case '20': {
      const line = specifierNumber(selection.specifier, 'total');
      if (line === null) return null;
      const goals = { 18: home + away, 19: home, 20: away }[selection.marketId];
      if (outcome === '12') return verdict(goals - line);
      if (outcome === '13') return verdict(line - goals);
      return null;
    }
    case '29':
      return asResult(yes(home > 0 && away > 0));
    case '33':
      return asResult(yes(home > away && away === 0));
    case '34':
      return asResult(yes(away > home && home === 0));
    case '60020':
    case '60021':
    case '60022': {
      const happened = streakHappened(selection.marketId, { home, away, goals: score.goals });
      return happened === null ? null : asResult(yes(happened));
    }
    default:
      return null;
  }
}

/**
 * Settles "Both Teams to Receive a Card" (SportyBet market 800508) from each
 * team's card count. Yes needs at least one card for each side.
 */
export function settleFromCards(selection, cards) {
  if (!selection || !cards) return null;
  if (String(selection.marketId) !== '800508') return null;
  const home = Number(cards.home);
  const away = Number(cards.away);
  if (!Number.isFinite(home) || !Number.isFinite(away)) return null;
  const outcome = String(selection.outcomeId);
  const both = home >= 1 && away >= 1;
  if (outcome === '74') return both ? 'won' : 'lost';
  if (outcome === '76') return both ? 'lost' : 'won';
  return null;
}

/** Fixture-level market context: what the book thought of the whole game. */
function fixtureRow(fixture) {
  if (!fixture?.eventId) return null;
  const market = fixture.market || {};
  return {
    eventId: fixture.eventId,
    event: fixture.event || null,
    home: fixture.home || null,
    away: fixture.away || null,
    league: fixture.league || null,
    leagueKey: fixture.leagueKey || null,
    kickoff: fixture.kickoff || null,
    market: {
      home: finite(market.home),
      draw: finite(market.draw),
      away: finite(market.away),
      over25: finite(market.over25),
      btts: finite(market.btts),
    },
  };
}

function legRow(option, now, picked) {
  const price = finite(option.price);
  const fair = finite(option.fair);
  return {
    key: selectionKey(option.sportySelection),
    selection: {
      eventId: option.sportySelection.eventId,
      marketId: String(option.sportySelection.marketId),
      specifier: option.sportySelection.specifier ?? null,
      outcomeId: String(option.sportySelection.outcomeId),
    },
    kickoff: option.kickoff,
    market: option.market || null,
    marketFamily: option.marketFamily || null,
    marketRole: option.marketRole || null,
    pick: option.pick || null,
    price,
    // The builder reports percentages; the ledger keeps probabilities.
    fair: fair === null ? null : round(fair > 1 ? fair / 100 : fair),
    implied: price ? round(1 / price) : null,
    hoursToKickoff: round((Date.parse(option.kickoff) - now) / 3_600_000, 2),
    // The streak research rule that ranked this leg, for checking the rules.
    streakRule: isStreakMarket(option.sportySelection.marketId) ? option.streakRule || null : null,
    streakGoals: isStreakMarket(option.sportySelection.marketId) ? finite(option.streakGoals) : null,
    picked,
  };
}

/**
 * Turns one builder run into a ledger entry. Options that have kicked off, or
 * have no SportyBet selection to settle against, are left out.
 */
export function ledgerEntry({
  source = 'build',
  code = null,
  picks = [],
  candidates = [],
  fixtures = [],
  target = null,
  marketPreference = null,
  now,
}) {
  const usable = (option) => option?.sportySelection?.eventId && Date.parse(option.kickoff) > now;
  const pickedKeys = new Set(picks.filter(usable).map((pick) => selectionKey(pick.sportySelection)));
  const byKey = new Map();
  for (const option of [...picks, ...candidates]) {
    if (!usable(option)) continue;
    const key = selectionKey(option.sportySelection);
    if (!byKey.has(key)) byKey.set(key, legRow(option, now, pickedKeys.has(key)));
  }
  const legs = [...byKey.values()];
  if (!legs.length) return null;
  const eventIds = new Set(legs.map((leg) => leg.selection.eventId));
  const fixtureRows = {};
  for (const fixture of fixtures) {
    const row = fixtureRow(fixture);
    if (row && eventIds.has(row.eventId)) fixtureRows[row.eventId] = row;
  }
  const kickoffs = legs.map((leg) => Date.parse(leg.kickoff));
  const pickedLegs = legs.filter((leg) => leg.picked);
  return {
    code: code ? String(code).toUpperCase() : null,
    source,
    loggedAt: new Date(now).toISOString(),
    target: finite(target),
    marketPreference,
    combined: pickedLegs.length
      ? round(
          pickedLegs.reduce((total, leg) => total * (leg.price || 1), 1),
          2,
        )
      : null,
    firstKickoff: new Date(Math.min(...kickoffs)).toISOString(),
    lastKickoff: new Date(Math.max(...kickoffs)).toISOString(),
    fixtures: fixtureRows,
    legs,
  };
}

/** Reads a SportyBet results-list event into a 90-minute score. */
export function resultFromSporty(raw) {
  const status = String(raw?.matchStatus || '').toLowerCase();
  if (/postpon|cancel|abandon|interrupt|suspend/.test(status)) return { status: 'void' };
  if (!/ended|^ft$|after|^aet$|^ap$|full/.test(status)) return null;
  const parse = (text) => {
    const match = String(text || '').match(/^(\d+)\s*:\s*(\d+)$/);
    return match ? [Number(match[1]), Number(match[2])] : null;
  };
  // Football markets settle on 90 minutes: the first two periods are the two
  // halves; any later ones are extra time or penalties.
  const periods = (Array.isArray(raw.gameScore) ? raw.gameScore : []).map(parse);
  const halves = periods.length >= 2 && periods[0] && periods[1];
  const final = halves ? [periods[0][0] + periods[1][0], periods[0][1] + periods[1][1]] : parse(raw.setScore);
  if (!final) return null;
  const [home, away] = final;
  return {
    status: 'ended',
    home,
    away,
    htHome: periods[0] ? periods[0][0] : null,
    htAway: periods[0] ? periods[0][1] : null,
  };
}

const STATS = ['won', 'lost'];

/** Scores probabilities against outcomes. Only won/lost count. */
export function scoreLegs(rows) {
  const scored = rows.filter((row) => STATS.includes(row.result) && row.fair !== null);
  const n = scored.length;
  const summary = {
    legs: n,
    won: scored.filter((row) => row.result === 'won').length,
    averageFair: null,
    hitRate: null,
    brier: null,
    brierImplied: null,
    logLoss: null,
    roiPerLeg: null,
    calibration: [],
  };
  if (!n) return summary;
  const clamp = (p) => Math.min(1 - 1e-6, Math.max(1e-6, p));
  let brier = 0;
  let brierImplied = 0;
  let impliedCount = 0;
  let logLoss = 0;
  let profit = 0;
  let pricedLegs = 0;
  for (const row of scored) {
    const y = row.result === 'won' ? 1 : 0;
    brier += (row.fair - y) ** 2;
    logLoss += -(y * Math.log(clamp(row.fair)) + (1 - y) * Math.log(1 - clamp(row.fair)));
    if (row.implied !== null) {
      brierImplied += (row.implied - y) ** 2;
      impliedCount += 1;
    }
    if (row.price) {
      profit += y ? row.price - 1 : -1;
      pricedLegs += 1;
    }
  }
  summary.averageFair = round(scored.reduce((sum, row) => sum + row.fair, 0) / n);
  summary.hitRate = round(summary.won / n);
  summary.brier = round(brier / n);
  summary.brierImplied = impliedCount ? round(brierImplied / impliedCount) : null;
  summary.logLoss = round(logLoss / n);
  summary.roiPerLeg = pricedLegs ? round(profit / pricedLegs) : null;
  for (let band = 0; band < 10; band += 1) {
    const low = band / 10;
    const bucket = scored.filter((row) => Math.min(9, Math.floor(row.fair * 10 + 1e-9)) === band);
    if (!bucket.length) continue;
    summary.calibration.push({
      range: `${Math.round(low * 100)}-${Math.round(low * 100 + 10)}%`,
      legs: bucket.length,
      expected: round(bucket.reduce((sum, row) => sum + row.fair, 0) / bucket.length),
      actual: round(bucket.filter((row) => row.result === 'won').length / bucket.length),
    });
  }
  return summary;
}

const CSV_COLUMNS = [
  ['logged_at', (row) => row.loggedAt],
  ['kickoff', (row) => row.kickoff],
  ['hours_to_kickoff', (row) => row.hoursToKickoff],
  ['source', (row) => row.source],
  ['picked', (row) => (row.picked ? 1 : 0)],
  ['league', (row) => row.fixture?.league],
  ['home', (row) => row.fixture?.home],
  ['away', (row) => row.fixture?.away],
  ['market', (row) => row.market],
  ['market_family', (row) => row.marketFamily],
  ['market_role', (row) => row.marketRole],
  ['pick', (row) => row.pick],
  ['price', (row) => row.price],
  ['implied', (row) => row.implied],
  ['fair', (row) => row.fair],
  ['closing_price', (row) => row.closingPrice],
  ['closing_edge', (row) => row.closingEdge],
  ['streak_rule', (row) => row.streakRule],
  ['fx_home', (row) => row.fixture?.market.home],
  ['fx_draw', (row) => row.fixture?.market.draw],
  ['fx_away', (row) => row.fixture?.market.away],
  ['fx_over25', (row) => row.fixture?.market.over25],
  ['fx_btts', (row) => row.fixture?.market.btts],
  ['home_played', (row) => row.form?.home?.played],
  ['home_ppg', (row) => row.form?.home?.ppg],
  ['home_gf', (row) => row.form?.home?.gf],
  ['home_ga', (row) => row.form?.home?.ga],
  ['away_played', (row) => row.form?.away?.played],
  ['away_ppg', (row) => row.form?.away?.ppg],
  ['away_gf', (row) => row.form?.away?.gf],
  ['away_ga', (row) => row.form?.away?.ga],
  ['h2h_played', (row) => row.form?.h2h?.played],
  ['h2h_home_ppg', (row) => row.form?.h2h?.homePpg],
  ['target', (row) => row.target],
  ['event_id', (row) => row.selection.eventId],
  ['market_id', (row) => row.selection.marketId],
  ['specifier', (row) => row.selection.specifier],
  ['outcome_id', (row) => row.selection.outcomeId],
  ['result', (row) => row.result],
  ['score_home', (row) => row.score?.home],
  ['score_away', (row) => row.score?.away],
];

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  // Leading =, +, - or @ would be read as a formula by spreadsheets.
  const safe = /^[=+\-@]/.test(text) && !/^-?\d/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function ledgerCsv(rows) {
  const lines = [CSV_COLUMNS.map(([name]) => name).join(',')];
  for (const row of rows) lines.push(CSV_COLUMNS.map(([, read]) => csvCell(read(row))).join(','));
  return `${lines.join('\n')}\n`;
}

/**
 * Bet types whose settled results sit clearly away from their price. Options
 * on one match rise and fall together, so a match counts once per bet type.
 * A type needs 100 matches and a gap too wide to be luck across all the types
 * looked at, and even then only part of the gap is used. The result nudges the
 * order picks are tried in; the chance shown to people never changes.
 */
export const LEARNING = { matches: 100, sureness: 2.6, steadier: 200, maxPoints: 6 };

export function resultAdjustments(rows) {
  const types = new Map();
  for (const row of rows) {
    if ((row.result !== 'won' && row.result !== 'lost') || !row.market || !(row.fair > 0)) continue;
    const fair = row.fair > 1 ? row.fair / 100 : row.fair;
    const key = marketKey(row.market);
    const matches = types.get(key) || new Map();
    const eventId = row.selection?.eventId || row.key;
    const match = matches.get(eventId) || { gap: 0, spread: 0, legs: 0 };
    match.gap += (row.result === 'won' ? 1 : 0) - fair;
    match.spread += fair * (1 - fair);
    match.legs += 1;
    matches.set(eventId, match);
    types.set(key, matches);
  }
  return [...types.entries()]
    .map(([key, matches]) => {
      const list = [...matches.values()];
      const gap = list.reduce((sum, match) => sum + match.gap / match.legs, 0) / list.length;
      const variance = list.reduce((sum, match) => sum + match.spread / match.legs, 0);
      const sureness = variance > 0 ? (gap * list.length) / Math.sqrt(variance) : 0;
      const ready = list.length >= LEARNING.matches;
      const clear = ready && Math.abs(sureness) >= LEARNING.sureness;
      const share = list.length / (list.length + LEARNING.steadier);
      const points = clear ? Math.max(-LEARNING.maxPoints, Math.min(LEARNING.maxPoints, gap * 100 * share)) : 0;
      return { key, matches: list.length, gap: round(gap), sureness: round(sureness), ready, points: round(points) };
    })
    .sort((a, b) => b.matches - a.matches);
}

/** Settled record per market, so a leg on the card can show how that market
 * has actually behaved instead of only its price. Legs are grouped by base
 * market (see market-name.js), because the book names the same market per
 * team and a per-team count never reaches a usable sample. Sorted by settled
 * legs. */
/** Settled streak legs split by each research rule: with the rule and without
 * it. Shows hit rate, ROI and Brier score so a rule that does not help can be
 * dropped or changed. */
export function streakRuleReport(rows, rules = ['small-clubs', 'quiet-big-club', 'free-scoring-big-club']) {
  const settled = rows.filter(
    (row) => isStreakMarket(row?.selection?.marketId) && (row.result === 'won' || row.result === 'lost'),
  );
  return rules.map((rule) => {
    const marked = settled.filter((row) => row.streakRule === rule);
    const rest = settled.filter((row) => row.streakRule !== rule);
    const withScore = scoreLegs(marked);
    const without = scoreLegs(rest);
    return {
      rule,
      with: {
        legs: withScore.legs,
        won: withScore.won,
        hitRate: withScore.hitRate,
        roiPerLeg: withScore.roiPerLeg,
        brier: withScore.brier,
      },
      without: {
        legs: without.legs,
        won: without.won,
        hitRate: without.hitRate,
        roiPerLeg: without.roiPerLeg,
        brier: without.brier,
      },
      helps:
        withScore.legs && without.legs
          ? Boolean(
              (withScore.hitRate ?? 0) >= (without.hitRate ?? 0) && (withScore.brier ?? 1) <= (without.brier ?? 1),
            )
          : null,
    };
  });
}

/** Streak legs still waiting after the match ended because the goal order is
 * missing, or with no result at all a day later. */
export function stuckStreakLegs(rows, now = Date.now()) {
  const stuck = [];
  for (const row of rows) {
    if (!isStreakMarket(row?.selection?.marketId)) continue;
    const kickoff = Date.parse(row.kickoff || '');
    if (row.result === 'unsettled') {
      stuck.push({
        key: row.key,
        eventId: row.selection.eventId,
        event: row.fixture?.event || null,
        market: row.market || null,
        pick: row.pick || null,
        kickoff: row.kickoff || null,
        score: row.score || null,
        reason: 'The score is known, but the goal order is missing.',
      });
    } else if (
      row.result === 'pending' &&
      Number.isFinite(kickoff) &&
      now - kickoff > 24 * 3_600_000 &&
      String(row.selection.outcomeId) !== '74'
    ) {
      stuck.push({
        key: row.key,
        eventId: row.selection.eventId,
        event: row.fixture?.event || null,
        market: row.market || null,
        pick: row.pick || null,
        kickoff: row.kickoff || null,
        score: null,
        reason: 'No result found a day after kickoff.',
      });
    }
  }
  return stuck;
}

/** Did the build price beat the closing price, and by how much? */
export function closingReport(rows) {
  const priced = rows.filter((row) => row.price > 1 && row.closingPrice > 1);
  const out = {
    legs: priced.length,
    better: 0,
    betterShare: null,
    averageEdge: null,
    averageBuild: null,
    averageClosing: null,
  };
  if (!priced.length) return out;
  let edge = 0;
  let build = 0;
  let closing = 0;
  for (const row of priced) {
    build += row.price;
    closing += row.closingPrice;
    edge += row.price / row.closingPrice - 1;
    if (row.price > row.closingPrice) out.better += 1;
  }
  out.betterShare = round(out.better / priced.length);
  out.averageEdge = round(edge / priced.length);
  out.averageBuild = round(build / priced.length);
  out.averageClosing = round(closing / priced.length);
  return out;
}

export function marketRecord(rows, limit = 40) {
  const byMarket = new Map();
  for (const row of rows) {
    if (!STATS.includes(row.result) || !row.market) continue;
    const key = marketKey(row.market);
    if (!key) continue;
    const current = byMarket.get(key) || {
      market: marketLabel(row.market),
      key,
      legs: 0,
      won: 0,
      fair: 0,
    };
    current.legs += 1;
    current.won += row.result === 'won' ? 1 : 0;
    current.fair += Number(row.fair) || 0;
    byMarket.set(key, current);
  }
  return [...byMarket.values()]
    .map((row) => ({
      market: row.market,
      key: row.key,
      legs: row.legs,
      won: row.won,
      hitRate: round(row.won / row.legs),
      averageFair: round(row.fair / row.legs),
    }))
    .sort((a, b) => b.legs - a.legs)
    .slice(0, limit);
}

/**
 * store: { getJson, setJson, addMember, members, append, list }
 * fetchResults(startMs, endMs, wantedIds) → SportyBet results-list events
 * fetchForm(fixture) → { home, away, h2h } as of kickoff, or null when the
 *   teams cannot be found
 */
export function createLedger({
  store,
  fetchResults,
  fetchForm = null,
  fetchCards = null,
  fetchGoals = null,
  fetchClosing = null,
  now = () => Date.now(),
}) {
  async function days() {
    return (await store.members(DAYS_KEY)).sort();
  }

  async function loadDay(day) {
    const [entries, results] = await Promise.all([store.list(logKey(day)), store.getJson(resultsKey(day))]);
    return { day, entries: entries || [], results: { events: {}, form: {}, closing: {}, ...(results || {}) } };
  }

  function legResult(leg, results) {
    const event = results.events[leg.selection.eventId];
    if (!event) return { result: 'pending', score: null };
    if (event.status === 'void') return { result: 'void', score: null };
    const result = settleFromScore(leg.selection, event) || settleFromCards(leg.selection, event.cards) || 'unsettled';
    return { result, score: { home: event.home, away: event.away } };
  }

  async function allRows() {
    const loaded = await Promise.all((await days()).map((day) => loadDay(day)));
    const seen = new Map();
    const slips = [];
    for (const { entries, results } of loaded) {
      for (const entry of entries) {
        const legs = entry.legs.map((leg) => {
          const fixture = entry.fixtures?.[leg.selection.eventId] || null;
          const closing = results.closing?.[leg.selection.eventId]?.prices?.[leg.key];
          const price = finite(leg.price);
          return {
            ...leg,
            ...legResult(leg, results),
            fixture,
            form: results.form[leg.selection.eventId] || null,
            closingPrice: finite(closing),
            closingEdge: finite(closing) && price ? round(price / finite(closing) - 1) : null,
            source: entry.source,
            target: entry.target,
            loggedAt: entry.loggedAt,
          };
        });
        if (entry.code) slips.push({ entry, legs: legs.filter((leg) => leg.picked) });
        for (const row of legs) {
          const current = seen.get(row.key);
          // One row per selection: its earliest logging, picked if any build
          // ever put it on a slip.
          if (!current) seen.set(row.key, row);
          else if (row.picked && !current.picked) current.picked = true;
        }
      }
    }
    const rows = [...seen.values()].sort((a, b) => a.loggedAt.localeCompare(b.loggedAt));
    return { rows, slips };
  }

  return {
    async record(input) {
      const entry = ledgerEntry({ ...input, now: now() });
      if (!entry) return null;
      const day = ledgerDay(Date.parse(entry.firstKickoff));
      await store.append(logKey(day), entry);
      await store.addMember(DAYS_KEY, day);
      return entry;
    },

    /**
     * Fetches results for finished days and form for logged fixtures.
     * days caps result-list lookups; forms caps form lookups.
     */
    async settle({
      days: dayBudget = 4,
      forms: formBudget = 0,
      cards: cardBudget = 4,
      goals: goalBudget = 10,
      closing: closingBudget = 0,
    } = {}) {
      const today = ledgerDay(now());
      const recent = (await days()).filter((day) => Date.parse(today) - Date.parse(day) <= LOOKBACK_DAYS * DAY_MS);
      let lookups = 0;
      let settled = 0;
      let formLookups = 0;
      let cardLookups = 0;
      let goalLookups = 0;
      let closingLookups = 0;
      for (const day of recent) {
        const { entries, results } = await loadDay(day);
        let changed = false;
        const fixtures = new Map();
        const due = new Set();
        // Card legs cannot settle from the score, so they wait for card counts,
        // whether the result list gives the score now or gave it earlier.
        const cardIds = new Set();
        // A three-in-a-row leg may need the order the goals went in.
        const streakLegs = new Map();
        const eventSelections = new Map();
        for (const entry of entries) {
          for (const leg of entry.legs) {
            const id = leg.selection.eventId;
            if (!fixtures.has(id)) fixtures.set(id, entry.fixtures?.[id] || { eventId: id, kickoff: leg.kickoff });
            if (!eventSelections.has(id)) eventSelections.set(id, []);
            eventSelections.get(id).push(leg.selection);
            const late = Date.parse(leg.kickoff) + SETTLE_AFTER_MS <= now();
            if (!results.events[id] && late) due.add(id);
            if (late && String(leg.selection.marketId) === '800508') cardIds.add(id);
            if (late && isStreakMarket(leg.selection.marketId)) {
              streakLegs.set(id, [...(streakLegs.get(id) || []), leg.selection]);
            }
          }
        }
        if (due.size && lookups < dayBudget) {
          // A weekend slip is logged on its first day but can run for a week.
          // Ask the results list for each day a waiting leg kicks off on, not
          // only the day the entry was filed under.
          const dueByDay = new Map();
          for (const id of due) {
            const kickoff = Date.parse(fixtures.get(id)?.kickoff || '');
            const kickoffDay = Number.isFinite(kickoff) ? ledgerDay(kickoff) : day;
            if (!dueByDay.has(kickoffDay)) dueByDay.set(kickoffDay, new Set());
            dueByDay.get(kickoffDay).add(id);
          }
          for (const [kickoffDay, ids] of dueByDay) {
            if (lookups >= dayBudget) break;
            lookups += 1;
            const [start, end] = lagosDayWindow(kickoffDay);
            const raws = await fetchResults(start, end, ids).catch(() => []);
            for (const raw of raws) {
              const id = String(raw?.eventId || '');
              if (!ids.has(id)) continue;
              const result = resultFromSporty(raw);
              if (!result) continue;
              results.events[id] = result;
              settled += 1;
              changed = true;
            }
          }
        }
        // Save the price again shortly before kickoff, to see if the build
        // price beat the closing line.
        if (fetchClosing && closingLookups < closingBudget) {
          for (const [id, fixture] of fixtures) {
            if (closingLookups >= closingBudget) break;
            if (results.closing[id]) continue;
            const kickoff = Date.parse(fixture.kickoff || '');
            const left = kickoff - now();
            if (!(left > 2 * 60_000 && left <= 65 * 60_000)) continue;
            closingLookups += 1;
            try {
              const prices = await fetchClosing(fixture, eventSelections.get(id) || []);
              if (prices && Object.keys(prices).length) {
                results.closing[id] = { at: new Date(now()).toISOString(), prices };
                changed = true;
              }
            } catch {
              // Source hiccup: try again on the next run.
            }
          }
        }
        if (fetchCards && cardIds.size && cardLookups < cardBudget) {
          for (const id of cardIds) {
            if (cardLookups >= cardBudget) break;
            const settledEvent = results.events[id];
            if (!settledEvent || settledEvent.cards) continue;
            cardLookups += 1;
            try {
              const cards = await fetchCards(fixtures.get(id) || { eventId: id });
              if (cards && Number.isFinite(Number(cards.home)) && Number.isFinite(Number(cards.away))) {
                results.events[id] = { ...settledEvent, cards: { home: cards.home, away: cards.away } };
                changed = true;
              }
            } catch {
              // Source hiccup: try again on the next run.
            }
          }
        }
        if (fetchGoals) {
          for (const [id, selections] of streakLegs) {
            const event = results.events[id];
            if (!event || event.status === 'void' || event.goals) continue;
            if (selections.every((selection) => settleFromScore(selection, event) !== null)) continue;
            if (goalLookups >= goalBudget) break;
            goalLookups += 1;
            try {
              const goals = await fetchGoals(fixtures.get(id), event);
              if (goals) {
                results.events[id] = { ...event, goals };
                changed = true;
              }
            } catch {
              // Source hiccup: try again on the next run.
            }
          }
        }
        if (fetchForm) {
          for (const [id, fixture] of fixtures) {
            if (formLookups >= formBudget) break;
            if (results.form[id] !== undefined || !fixture.home || !fixture.away) continue;
            formLookups += 1;
            try {
              results.form[id] = (await fetchForm(fixture)) || { missing: true };
              changed = true;
            } catch {
              // ESPN hiccup: try again on the next run.
            }
          }
        }
        if (changed) await store.setJson(resultsKey(day), results);
      }
      return { lookups, settled, formLookups, cardLookups, goalLookups, closingLookups };
    },

    /** Sets a missed goal order by hand, so a stuck streak leg can settle. */
    async setGoalOrder(eventId, goals) {
      const id = String(eventId || '');
      const order = String(goals || '')
        .toUpperCase()
        .replace(/[^HA]/g, '');
      if (!id || !order) return 0;
      let updated = 0;
      for (const day of await days()) {
        const results = await store.getJson(resultsKey(day));
        const event = results?.events?.[id];
        if (!event || event.status === 'void') continue;
        const count = (letter) => order.split(letter).length - 1;
        if (count('H') !== Number(event.home) || count('A') !== Number(event.away)) continue;
        if (event.goals === order) continue;
        results.events[id] = { ...event, goals: order };
        await store.setJson(resultsKey(day), results);
        updated += 1;
      }
      return updated;
    },

    async rows() {
      return (await allRows()).rows;
    },

    async report() {
      const { rows, slips } = await allRows();
      const slipStats = { logged: slips.length, settled: 0, won: 0, profit: 0 };
      for (const { legs } of slips) {
        if (!legs.length) continue;
        if (legs.some((leg) => leg.result === 'lost')) {
          slipStats.settled += 1;
          slipStats.profit -= 1;
        } else if (legs.every((leg) => leg.result === 'won' || leg.result === 'void')) {
          slipStats.settled += 1;
          slipStats.won += 1;
          // A void leg pays at 1.00.
          slipStats.profit += legs.reduce((total, leg) => total * (leg.result === 'won' ? leg.price : 1), 1) - 1;
        }
      }
      const all = scoreLegs(rows);
      const picked = scoreLegs(rows.filter((row) => row.picked));
      const markets = marketRecord(rows);
      const streakSlips = slips.filter(
        ({ legs }) => legs.length && legs.every((leg) => isStreakMarket(leg.selection.marketId)),
      );
      const streakStats = { logged: streakSlips.length, settled: 0, won: 0, lost: 0, profit: 0 };
      const oddsList = [];
      let legsTotal = 0;
      for (const { entry, legs } of streakSlips) {
        legsTotal += legs.length;
        if (entry.combined > 1) oddsList.push(entry.combined);
        if (legs.some((leg) => leg.result === 'lost')) {
          streakStats.settled += 1;
          streakStats.lost += 1;
          streakStats.profit -= 1;
        } else if (legs.every((leg) => leg.result === 'won' || leg.result === 'void')) {
          streakStats.settled += 1;
          streakStats.won += 1;
          streakStats.profit += legs.reduce((total, leg) => total * (leg.result === 'won' ? leg.price : 1), 1) - 1;
        }
      }
      const rules = streakRuleReport(rows);
      const stuck = stuckStreakLegs(rows, now());
      const closing = closingReport(rows);
      const streakModel = fitStreakModel(rows);
      const recentLegs = rows
        .filter((row) => ['won', 'lost', 'void', 'unsettled'].includes(row.result))
        .slice(-60)
        .reverse()
        .map((row) => ({
          event: row.fixture?.event || null,
          market: row.market || null,
          pick: row.pick || null,
          price: row.price ?? null,
          fair: row.fair ?? null,
          result: row.result,
          kickoff: row.kickoff || null,
          loggedAt: row.loggedAt || null,
          picked: Boolean(row.picked),
          score: row.score || null,
        }));
      return {
        slips: {
          logged: slipStats.logged,
          settled: slipStats.settled,
          won: slipStats.won,
          roi: slipStats.settled ? round(slipStats.profit / slipStats.settled) : null,
        },
        streakSlips: {
          logged: streakStats.logged,
          settled: streakStats.settled,
          won: streakStats.won,
          lost: streakStats.lost,
          roi: streakStats.settled ? round(streakStats.profit / streakStats.settled) : null,
          averageLegs: streakStats.logged ? round(legsTotal / streakStats.logged, 2) : null,
          averageOdds: oddsList.length
            ? round(oddsList.reduce((sum, value) => sum + value, 0) / oddsList.length, 2)
            : null,
          minOdds: oddsList.length ? round(Math.min(...oddsList), 2) : null,
          maxOdds: oddsList.length ? round(Math.max(...oddsList), 2) : null,
        },
        legs: {
          ...all,
          logged: rows.length,
          pending: rows.filter((row) => row.result === 'pending').length,
          withForm: rows.filter((row) => row.form && !row.form.missing).length,
        },
        picked,
        markets,
        streakRules: rules,
        stuck: { count: stuck.length, legs: stuck },
        closing,
        streakModel,
        recentLegs,
        enoughData: all.legs >= 300,
        note:
          all.legs >= 300
            ? 'Every option the builder priced is scored, not only the legs it picked. Fair is the bookmaker price with its margin removed; a Brier score below the implied-price Brier means removing the margin helps, and a calibration row whose actual rate sits away from expected shows where the probabilities are off.'
            : `Only ${all.legs} settled option(s) so far. Calibration needs a few hundred before any row means much; the count grows by several dozen with every build.`,
      };
    },
  };
}
