/* Live match tracking: pure logic, no network.
 *
 *  - SportyBet's per-match feed gives the score, clock and live markets.
 *  - Each pick is tracked against the 90-minute score by its market's rules
 *    (the same rules the ledger settles with), and is marked as decided as
 *    soon as the result can no longer change (an over that is already over).
 *  - In-play chances come from two places: the book's own live price for the
 *    pick, de-vigged, and a goals model whose remaining-goal rates are fitted
 *    to the book's live result and goal-line markets. Neither is a guarantee.
 *  - API-Football (optional, keyed) adds full statistics, events, line-ups
 *    with ratings and missing players.
 */

import { halfPick, settleFromScore } from './ledger.js';
import { isStreakMarket, streakHappened } from './streak.js';

/* ------------------------------------------------------------ live state */

function parseScore(text) {
  const match = String(text ?? '').match(/^\s*(\d+)\s*:\s*(\d+)\s*$/);
  return match ? { home: Number(match[1]), away: Number(match[2]) } : null;
}

/** "47:44" → 47.73 minutes played. */
export function parseClock(text) {
  const match = String(text ?? '').match(/^(\d+):(\d{2})$/);
  return match ? Number(match[1]) + Number(match[2]) / 60 : null;
}

/** A SportyBet per-match payload as a live state. */
export function liveStateFromSporty(raw) {
  if (!raw?.eventId) return null;
  const text = String(raw.matchStatus || '').toLowerCase();
  const periods = (Array.isArray(raw.gameScore) ? raw.gameScore : []).map(parseScore);
  const shown = parseScore(raw.setScore);
  // Football markets settle on 90 minutes: the first two periods are the
  // halves; anything after is extra time or penalties.
  const regulation =
    periods.length >= 2 && periods[0] && periods[1]
      ? { home: periods[0].home + periods[1].home, away: periods[0].away + periods[1].away }
      : periods.length === 1 && periods[0]
        ? periods[0]
        : shown;
  let status;
  // An interrupted match can still resume, so it is not void yet.
  if (/postpon|cancel|abandon/.test(text)) status = 'void';
  else if (/ended|^ft$|^aet$|^ap$|after|full/.test(text)) status = 'ended';
  else if (/^ht$|half ?time|halftime|pause|break/.test(text)) status = 'ht';
  else if (/not ?start/.test(text) || Number(raw.status) === 0) status = 'pre';
  else status = 'live';
  const played = parseClock(raw.playedSeconds);
  const minute =
    status === 'ht' ? 45 : status === 'live' && played !== null ? Math.min(120, Math.floor(played) + 1) : null;
  return {
    eventId: String(raw.eventId),
    status,
    matchStatus: raw.matchStatus || null,
    minute,
    played: status === 'ht' ? 45 : played,
    score: shown || regulation || (status === 'pre' ? null : { home: 0, away: 0 }),
    regulation: regulation || (status === 'pre' ? null : { home: 0, away: 0 }),
    halfTime: periods[0] || null,
    firstHalfOver: status === 'ht' || periods.length > 1,
    extraTime: periods.length > 2,
    home: raw.homeTeamName || null,
    away: raw.awayTeamName || null,
    kickoff: raw.estimateStartTime ? new Date(Number(raw.estimateStartTime)).toISOString() : null,
    league: [raw.sport?.category?.name, raw.sport?.category?.tournament?.name].filter(Boolean).join(' · ') || null,
  };
}

/** Normalises a SportyBet market list (live or pre-match). */
export function normaliseSportyMarkets(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map((market) => ({
      id: String(market.id),
      specifier: market.specifier ?? null,
      desc: String(market.desc || ''),
      status: market.status ?? null,
      outcomes: (market.outcomes || [])
        .map((row) => ({
          id: String(row.id || ''),
          desc: String(row.desc || ''),
          odds: Number(row.odds),
          active: row.isActive === undefined ? true : Number(row.isActive) === 1,
        }))
        .filter((row) => row.id && Number.isFinite(row.odds) && row.odds > 1),
    }))
    .filter((market) => market.outcomes.length >= 2);
}

/* -------------------------------------------------------- pick tracking */

function lineFrom(specifier, text) {
  const spec = String(specifier || '').match(/total=([0-9.]+)/);
  if (spec) return Number(spec[1]);
  const fromText = String(text || '').match(/(\d+(?:\.\d+)?)/);
  return fromText ? Number(fromText[1]) : null;
}

/** Full-match total corners over/under, from statistics. Team, half and
 * handicap corner markets are not tracked: their rules vary too much. */
export function cornersResult(leg, stats) {
  const market = String(leg.market || '');
  const pick = String(leg.pick || '');
  if (!/corner/i.test(market)) return null;
  if (/half|1st|2nd|first|second|home|away|team|race|handicap|odd|even|exact|range|last|next|\bvs?\b/i.test(market))
    return null;
  const side = pick.match(/^\s*(over|under)\b/i)?.[1]?.toLowerCase();
  const line = lineFrom(leg.selection?.specifier, pick);
  const home = Number(stats?.corners?.home);
  const away = Number(stats?.corners?.away);
  if (!side || line === null || !Number.isFinite(home) || !Number.isFinite(away)) return null;
  const total = home + away;
  const diff = side === 'over' ? total - line : line - total;
  return { result: diff > 0 ? 'won' : diff < 0 ? 'lost' : 'void', count: total, side, line };
}

/** "Both Teams to Receive a Card" from the match centre's card counts. */
export function cardsResult(leg, stats) {
  if (String(leg?.selection?.marketId) !== '800508') return null;
  const cards = (side) => {
    const block = stats?.[side];
    if (!block || (block.yellowCards == null && block.redCards == null)) return null;
    return Number(block.yellowCards || 0) + Number(block.redCards || 0);
  };
  const home = cards('home');
  const away = cards('away');
  if (home === null || away === null) return null;
  const both = home >= 1 && away >= 1;
  const outcome = String(leg.selection.outcomeId);
  const won = outcome === '74' ? both : outcome === '76' ? !both : null;
  if (won === null) return null;
  return { result: won ? 'won' : 'lost', home, away };
}

/** True when a live result can no longer change before full time. */
function decided(selection, score, result) {
  const market = String(selection.marketId);
  const outcome = String(selection.outcomeId);
  if (['18', '19', '20'].includes(market)) {
    const line = lineFrom(selection.specifier);
    const goals = { 18: score.home + score.away, 19: score.home, 20: score.away }[market];
    return line !== null && goals > line && ((outcome === '12' && result === 'won') || outcome === '13');
  }
  const bothScored = score.home > 0 && score.away > 0;
  if (market === '29') return bothScored;
  if (market === '33') return score.away > 0;
  if (market === '34') return score.home > 0;
  // Once a run of three has happened it cannot be undone.
  if (isStreakMarket(market)) return streakHappened(market, score) === true;
  return false;
}

/**
 * Where a pick stands. Final statuses: won, lost, void. Live: winning,
 * losing, level (a draw-no-bet draw or a handicap push right now). pending
 * before kickoff; unknown when the market cannot be tracked from the score
 * or statistics.
 */
export function pickStatus(leg, state, stats = null) {
  if (!state || state.status === 'pre') return { status: 'pending' };
  if (state.status === 'void') return { status: 'void', final: true };
  const now = state.regulation || state.score || { home: 0, away: 0 };
  const score = { ...now, htHome: state.halfTime?.home, htAway: state.halfTime?.away };
  const part = halfPick(leg.selection, score);
  if (part && !state.firstHalfOver) {
    // One set of goals for a finished game says nothing about its halves.
    if (state.status === 'ended') return { status: 'unknown', final: true };
    if (part.half === 2) return { status: 'pending' };
  }
  let result = settleFromScore(leg.selection, score);
  let detail = null;
  let locked =
    result !== null &&
    (part
      ? decided(part.selection, part.score, result) || (part.half === 1 && Boolean(state.firstHalfOver))
      : decided(leg.selection, score, result));
  if (part?.score && state.firstHalfOver) {
    detail = `${part.half === 1 ? 'Half-time' : 'Second half'} ${part.score.home}–${part.score.away}`;
  }
  if (locked && isStreakMarket(leg.selection.marketId)) detail = '3 in a row scored';
  if (result === null) {
    const corners = cornersResult(leg, stats);
    if (corners) {
      result = corners.result;
      detail = `${corners.count} corner${corners.count === 1 ? '' : 's'}`;
      locked = corners.count > corners.line;
    }
  }
  if (result === null) {
    const cards = cardsResult(leg, stats);
    if (cards) {
      result = cards.result;
      detail = `${cards.home}–${cards.away} cards`;
      // A Yes leg is safe once both teams have one; a No leg can always break.
      locked = String(leg.selection.outcomeId) === '74' && cards.home >= 1 && cards.away >= 1;
    }
  }
  if (result === null) return { status: 'unknown', final: state.status === 'ended' };
  if (state.status === 'ended') return { status: result, final: true, detail };
  if (locked) return { status: result, final: true, early: true, detail };
  return { status: { won: 'winning', lost: 'losing', void: 'level' }[result], final: false, detail };
}

/** Slip status from its legs' pick statuses. */
export function slipStatus(statuses) {
  if (statuses.some((row) => row.status === 'lost')) return 'lost';
  if (statuses.length && statuses.every((row) => ['won', 'void'].includes(row.status))) return 'won';
  if (statuses.some((row) => row.status === 'losing')) return 'losing';
  if (statuses.some((row) => ['winning', 'level', 'losing'].includes(row.status))) return 'live';
  return 'open';
}

/* ------------------------------------------------------ in-play chances */

const FACTORIAL = [1];
for (let i = 1; i <= 20; i += 1) FACTORIAL[i] = FACTORIAL[i - 1] * i;
const poisson = (k, lambda) => (Math.exp(-lambda) * lambda ** k) / FACTORIAL[k];
const MAX_GOALS = 10;

function distribution(lambdaHome, lambdaAway) {
  const rows = [];
  for (let h = 0; h <= MAX_GOALS; h += 1) {
    const ph = poisson(h, lambdaHome);
    for (let a = 0; a <= MAX_GOALS; a += 1) rows.push({ h, a, p: ph * poisson(a, lambdaAway) });
  }
  return rows;
}

/** De-vigged probabilities for a market's outcomes. */
export function devig(market) {
  const active = market.outcomes;
  const total = active.reduce((sum, row) => sum + 1 / row.odds, 0);
  if (!(total > 0)) return null;
  return Object.fromEntries(active.map((row) => [row.id, 1 / row.odds / total]));
}

/** The book's own chance for a selection, from the live (or pre-match) market. */
export function bookChance(selection, markets) {
  const market = markets.find(
    (row) =>
      row.id === String(selection.marketId) &&
      String(row.specifier ?? '') === String(selection.specifier ?? '') &&
      row.outcomes.some((outcome) => outcome.id === String(selection.outcomeId)),
  );
  if (!market) return null;
  const fair = devig(market);
  const value = fair?.[String(selection.outcomeId)];
  return Number.isFinite(value) ? Number(value.toFixed(4)) : null;
}

/**
 * Fits remaining-goal rates for each side to the live 1X2 and total-goals
 * markets, given the current score. Returns null without usable markets.
 */
export function fitGoalRates(markets, score = { home: 0, away: 0 }) {
  const targets = [];
  const result = markets.find((row) => row.id === '1' && row.outcomes.length === 3);
  if (result) {
    const fair = devig(result);
    if (fair && fair['1'] !== undefined && fair['3'] !== undefined) {
      targets.push({ kind: 'home', p: fair['1'] });
      targets.push({ kind: 'away', p: fair['3'] });
    }
  }
  for (const market of markets.filter((row) => row.id === '18')) {
    const line = lineFrom(market.specifier);
    const fair = devig(market);
    if (line === null || !fair || fair['12'] === undefined) continue;
    if (line < score.home + score.away) continue;
    targets.push({ kind: 'over', line, p: fair['12'] });
  }
  if (!targets.length) return null;
  const errorFor = (lh, la) => {
    const rows = distribution(lh, la);
    let error = 0;
    for (const target of targets) {
      let p = 0;
      for (const row of rows) {
        const home = score.home + row.h;
        const away = score.away + row.a;
        if (target.kind === 'home' ? home > away : target.kind === 'away' ? away > home : home + away > target.line)
          p += row.p;
      }
      error += (p - target.p) ** 2;
    }
    return error;
  };
  // Coarse grid, then a fine pass around the best point.
  let best = null;
  for (let lh = 0; lh <= 4.0001; lh += 0.1) {
    for (let la = 0; la <= 4.0001; la += 0.1) {
      const error = errorFor(lh, la);
      if (!best || error < best.error) best = { home: lh, away: la, error };
    }
  }
  const centre = best;
  for (let lh = Math.max(0, centre.home - 0.1); lh <= centre.home + 0.1001; lh += 0.02) {
    for (let la = Math.max(0, centre.away - 0.1); la <= centre.away + 0.1001; la += 0.02) {
      const error = errorFor(lh, la);
      if (error < best.error) best = { home: lh, away: la, error };
    }
  }
  return {
    home: Number(best.home.toFixed(2)),
    away: Number(best.away.toFixed(2)),
    fitError: Number(best.error.toFixed(5)),
    markets: targets.length,
  };
}

/** Model chance a score-settled selection wins from here. */
export function modelChance(selection, score, rates) {
  if (!rates) return null;
  let win = 0;
  let push = 0;
  let known = false;
  for (const row of distribution(rates.home, rates.away)) {
    const result = settleFromScore(selection, { home: score.home + row.h, away: score.away + row.a });
    if (result === null) return null;
    known = true;
    if (result === 'won') win += row.p;
    else if (result === 'void') push += row.p;
  }
  return known ? { win: Number(win.toFixed(4)), void: Number(push.toFixed(4)) } : null;
}

/* ---------------------------------------------------------- API-Football */

const STAT_NAMES = {
  'Ball Possession': 'possession',
  'Total Shots': 'shots',
  'Shots on Goal': 'shotsOnTarget',
  'Shots off Goal': 'shotsOffTarget',
  'Blocked Shots': 'blockedShots',
  'Corner Kicks': 'corners',
  Fouls: 'fouls',
  Offsides: 'offsides',
  'Yellow Cards': 'yellowCards',
  'Red Cards': 'redCards',
  'Goalkeeper Saves': 'saves',
  expected_goals: 'xg',
  'Total passes': 'passes',
  'Passes %': 'passAccuracy',
};

function statValue(value) {
  if (value === null || value === undefined) return 0;
  const number = Number(String(value).replace('%', ''));
  return Number.isFinite(number) ? number : null;
}

/** One API-Football /fixtures?id= item → match centre data. */
export function normaliseApiFixture(item) {
  if (!item?.fixture?.id) return null;
  const homeId = item.teams?.home?.id;
  const sideOf = (teamId) => (teamId === homeId ? 'home' : 'away');
  const stats = { home: {}, away: {} };
  for (const block of item.statistics || []) {
    const side = sideOf(block.team?.id);
    for (const row of block.statistics || []) {
      const key = STAT_NAMES[row.type];
      if (key) stats[side][key] = statValue(row.value);
    }
  }
  const ratings = new Map();
  for (const block of item.players || []) {
    for (const row of block.players || []) {
      const game = row.statistics?.[0]?.games || {};
      ratings.set(row.player?.id, {
        rating: game.rating ? Number(game.rating) : null,
        minutes: game.minutes ?? null,
        goals: row.statistics?.[0]?.goals?.total ?? null,
      });
    }
  }
  const person = (row) => ({
    id: row.player?.id ?? null,
    name: row.player?.name || null,
    number: row.player?.number ?? null,
    position: row.player?.pos || null,
    ...(ratings.get(row.player?.id) || { rating: null, minutes: null }),
  });
  const lineups = (item.lineups || []).map((block) => ({
    side: sideOf(block.team?.id),
    team: block.team?.name || null,
    formation: block.formation || null,
    coach: block.coach?.name || null,
    startXI: (block.startXI || []).map(person),
    substitutes: (block.substitutes || []).map(person),
  }));
  const events = (item.events || []).map((event) => ({
    minute: event.time?.elapsed ?? null,
    extra: event.time?.extra ?? null,
    side: sideOf(event.team?.id),
    type: event.type || null,
    detail: event.detail || null,
    player: event.player?.name || null,
    assist: event.assist?.name || null,
  }));
  return {
    fixtureId: item.fixture.id,
    status: item.fixture.status?.short || null,
    elapsed: item.fixture.status?.elapsed ?? null,
    teams: {
      home: { id: homeId ?? null, name: item.teams?.home?.name || null, logo: item.teams?.home?.logo || null },
      away: {
        id: item.teams?.away?.id ?? null,
        name: item.teams?.away?.name || null,
        logo: item.teams?.away?.logo || null,
      },
    },
    goals: { home: item.goals?.home ?? null, away: item.goals?.away ?? null },
    stats,
    events,
    lineups,
    referee: item.fixture.referee || null,
    venue: item.fixture.venue?.name || null,
  };
}

/** API-Football /injuries rows → who is out. */
export function normaliseInjuries(rows, homeId) {
  return (rows || []).map((row) => ({
    side: row.team?.id === homeId ? 'home' : 'away',
    player: row.player?.name || null,
    type: row.player?.type || null,
    reason: row.player?.reason || null,
  }));
}

/** API-Football fixtures list (team last N or head-to-head) → compact rows,
 * scored from the given team's side when teamId is set. */
export function normaliseApiResults(rows, teamId = null) {
  return (rows || [])
    .filter((row) => row.fixture?.status?.short && ['FT', 'AET', 'PEN'].includes(row.fixture.status.short))
    .map((row) => {
      const home = row.teams?.home;
      const away = row.teams?.away;
      const result = {
        home: row.score?.fulltime?.home ?? row.goals?.home,
        away: row.score?.fulltime?.away ?? row.goals?.away,
      };
      const own = teamId === null ? null : home?.id === teamId ? 'home' : 'away';
      const gf = own === 'home' ? result.home : result.away;
      const ga = own === 'home' ? result.away : result.home;
      return {
        date: String(row.fixture.date || '').slice(0, 10),
        home: home?.name || null,
        away: away?.name || null,
        score: `${result.home}-${result.away}`,
        result: own === null || gf === null || ga === null ? null : gf > ga ? 'W' : gf < ga ? 'L' : 'D',
        competition: row.league?.name || null,
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

/** Picks the API-Football fixture for a SportyBet match by team names and
 * kickoff. scoreTeams(a, b) is the worker's team-name matcher. */
export function matchApiFixture(fixtures, { home, away, kickoff }, scoreTeams) {
  const kickoffMs = Date.parse(kickoff);
  let best = null;
  for (const row of fixtures || []) {
    const when = Date.parse(row.fixture?.date || '');
    if (Number.isFinite(kickoffMs) && Number.isFinite(when) && Math.abs(when - kickoffMs) > 3 * 60 * 60 * 1000)
      continue;
    const score = scoreTeams(row.teams?.home?.name, home) + scoreTeams(row.teams?.away?.name, away);
    if (!best || score > best.score) best = { row, score };
  }
  // Both names must match well (the matcher gives up to 3 per name).
  return best && best.score >= 4 ? best.row : null;
}

/** Two goals in a row by one side, while a third has not yet gone in. */
export function twoInARow(goals) {
  const order = String(goals || '');
  if (/HHH|AAA/.test(order)) return null;
  if (order.includes('HH')) return 'home';
  if (order.includes('AA')) return 'away';
  return null;
}

/** Warns when a streak pick's match has a side two goals ahead in a row.
 * Uses the goal order when it is known, else a score that cannot be split. */
export function streakWarning(state, picks = []) {
  if (!state || !['live', 'ht'].includes(state.status)) return null;
  if (!picks.some((pick) => isStreakMarket(pick?.selection?.marketId))) return null;
  const score = state.regulation || state.score || { home: 0, away: 0 };
  const goals = state.regulation?.goals || state.goals || null;
  let side = goals ? twoInARow(goals) : null;
  if (!side && !goals) {
    if (score.home >= 2 && score.away === 0) side = 'home';
    if (score.away >= 2 && score.home === 0) side = 'away';
  }
  if (!side) return null;
  const team = state[side] || (side === 'home' ? 'Home' : 'Away');
  return {
    side,
    team,
    goals: score[side],
    text: `${team} scored two goals in a row. One more ends the "No" pick.`,
  };
}

/* ---------------------------------------------------------- alert diffs */

const PICK_WORDS = {
  winning: 'is winning',
  losing: 'is losing',
  level: 'is level',
  won: 'has WON',
  lost: 'has LOST',
  void: 'is void',
};

/**
 * Alerts between two snapshots of one match for one watcher.
 * snapshot: { state, stats, events, picks: { [key]: status } }
 * watch: { prefs: { goals, cards, corners, picks, results }, picks: [{ key, label }] }
 */
export function alertsBetween(previous, next, watch) {
  const alerts = [];
  if (!next?.state) return alerts;
  const prefs = { goals: true, cards: true, corners: false, picks: true, results: true, ...(watch?.prefs || {}) };
  const name = `${next.state.home || 'Home'} v ${next.state.away || 'Away'}`;
  const score = next.state.score || { home: 0, away: 0 };
  const scoreline = `${next.state.home} ${score.home}-${score.away} ${next.state.away}`;
  const before = previous?.state;

  if (prefs.results && before?.status === 'pre' && ['live', 'ht'].includes(next.state.status))
    alerts.push({ type: 'kickoff', title: 'Kick-off', body: name });

  if (prefs.goals && before?.score && next.state.score) {
    const homeGoals = score.home - before.score.home;
    const awayGoals = score.away - before.score.away;
    if (homeGoals > 0 || awayGoals > 0) {
      const scorers = (next.events || [])
        .filter((event) => event.type === 'Goal' && event.detail !== 'Missed Penalty')
        .slice(-(homeGoals + awayGoals))
        .map((event) => `${event.player}${event.minute ? ` ${event.minute}'` : ''}`)
        .filter((text) => !text.startsWith('null'));
      alerts.push({
        type: 'goal',
        title: `GOAL · ${homeGoals > 0 && awayGoals <= 0 ? next.state.home : awayGoals > 0 && homeGoals <= 0 ? next.state.away : name}`,
        body: `${scoreline}${scorers.length ? ` · ${scorers.join(', ')}` : ''}`,
      });
    } else if (homeGoals < 0 || awayGoals < 0) {
      alerts.push({ type: 'goal', title: 'Goal ruled out', body: scoreline });
    }
  }

  const count = (snapshot, side, key) => Number(snapshot?.stats?.[side]?.[key]) || 0;
  for (const [key, type, label] of [
    ['redCards', 'cards', 'Red card'],
    ['yellowCards', 'cards', 'Yellow card'],
    ['corners', 'corners', 'Corner'],
  ]) {
    if (!prefs[type] || !previous?.stats || !next.stats) continue;
    for (const side of ['home', 'away']) {
      const added = count(next, side, key) - count(previous, side, key);
      if (added > 0) {
        alerts.push({
          type: key === 'corners' ? 'corner' : 'card',
          title: `${label}${added > 1 ? ` ×${added}` : ''} · ${next.state[side]}`,
          body: `${name}${next.state.minute ? ` · ${next.state.minute}'` : ''}`,
        });
      }
    }
  }

  if (prefs.results && before && before.status !== 'ht' && next.state.status === 'ht')
    alerts.push({ type: 'ht', title: 'Half-time', body: scoreline });
  if (prefs.results && before && before.status !== 'ended' && next.state.status === 'ended')
    alerts.push({ type: 'ft', title: 'Full-time', body: scoreline });

  if (prefs.picks && watch?.picks?.some((pick) => isStreakMarket(pick?.selection?.marketId))) {
    const nextOrder = next.state.regulation?.goals || next.state.goals || null;
    const prevOrder = before?.regulation?.goals || before?.goals || null;
    if (nextOrder && nextOrder !== prevOrder) {
      const side = twoInARow(nextOrder);
      const beforeSide = twoInARow(prevOrder || '');
      if (side && side !== beforeSide) {
        alerts.push({
          type: 'streak',
          title: `Two in a row · ${next.state[side] || (side === 'home' ? 'Home' : 'Away')}`,
          body: `${scoreline} · the "3 in a row: No" pick is one goal from losing`,
        });
      }
    }
  }

  if (prefs.picks) {
    for (const pick of watch?.picks || []) {
      const was = previous?.picks?.[pick.key];
      const now = next.picks?.[pick.key];
      if (!now || now === was || now === 'pending' || now === 'unknown') continue;
      if (!was && !['won', 'lost'].includes(now)) continue;
      alerts.push({ type: 'pick', title: `Your pick ${PICK_WORDS[now] || now}`, body: `${pick.label} · ${scoreline}` });
    }
  }
  return alerts;
}
