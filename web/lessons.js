/* Learning from lost picks.
 *
 * A lost pick is not a mistake by itself: a 75% pick loses one time in four
 * with nothing wrong. So each lost pick is asked one question: was there a
 * warning before kickoff? Every warning sign is counted on the picks that won
 * as well as the ones that lost, and it only counts as learned when picks with
 * that sign land clearly less often than their own price said they would.
 *
 * A few weeks of slips can point the wrong way. In December 2026 our picks on
 * away teams lost far more than they should have, while five seasons of results
 * show nothing wrong with them. So each sign starts from what those seasons
 * show, and our own record takes over as it grows. The seasons are 38,733
 * league matches from football-data.co.uk, 2021/22 to 2025/26; the method is in
 * docs/research/betting-notes.md.
 */

export const LESSONS = {
  // The five seasons weigh as much as this many of our own matches.
  researchMatches: 500,
  ownMatches: 100,
  // Standard errors from luck, wide enough for the number of signs looked at.
  sureness: 2.6,
  minGap: 0.01,
  maxPoints: 6,
  // Odds that rose by this share between the pick and kickoff.
  oddsRose: 1.05,
  longShot: 0.3,
  openGame: 0.5,
  bigFavourite: 0.6,
};

const round = (value, places = 4) => Number(value.toFixed(places));
const percent = (value) => `${Math.round(value * 100)}%`;
const chanceOf = (row) => (row.fair > 1 ? row.fair / 100 : row.fair);

const DRAWS = new Set(['1:2', '60:2']);
const FEW_GOALS = new Set(['18:13', '68:13', '90:13', '29:76', '60020:76', '60021:76', '60022:76']);
const TEAM_WINS = { '1:1': 'home', '1:3': 'away', '11:4': 'home', '11:5': 'away' };

const outcomeOf = (row) => `${row.selection?.marketId}:${row.selection?.outcomeId}`;
const marketOf = (row) => row.fixture?.market || {};

/**
 * Each sign: when it can be seen ('pick' while choosing, 'kickoff' only later),
 * the test, the words for a lost pick, and what five seasons say (matches, gap
 * between how often it landed and its price, and how sure that gap is). No
 * research means the old results cannot test it, so only our record can.
 */
export const SIGNS = [
  {
    id: 'odds-rose',
    label: 'The odds rose before kickoff',
    when: 'kickoff',
    action: 'My slips warns you before the first game and makes a code without the pick.',
    applies: (row) => row.price > 1 && row.closingPrice >= row.price * LESSONS.oddsRose - 1e-9,
    detail: (row) => `Its odds went from ${row.price.toFixed(2)} to ${row.closingPrice.toFixed(2)} before kickoff.`,
    research: { matches: 7136, gap: -0.048, sureness: -8.3 },
  },
  {
    id: 'long-shot',
    label: 'A team given under 30% to win',
    when: 'pick',
    action: 'Build and Edit mark these picks down.',
    applies: (row) => Boolean(TEAM_WINS[outcomeOf(row)]) && row.fair > 0 && chanceOf(row) < LESSONS.longShot,
    detail: (row) => `It only had about a ${percent(chanceOf(row))} chance.`,
    research: { matches: 27255, gap: -0.018, sureness: -7.3 },
  },
  {
    id: 'draw-big-favourite',
    label: 'A draw against a big favourite',
    when: 'pick',
    action: 'Build and Edit mark these picks down.',
    applies: (row) =>
      DRAWS.has(outcomeOf(row)) && Math.max(marketOf(row).home || 0, marketOf(row).away || 0) >= LESSONS.bigFavourite,
    detail: (row) => `One side had a ${percent(Math.max(marketOf(row).home, marketOf(row).away))} chance to win.`,
    research: { matches: 6524, gap: -0.012, sureness: -2.5 },
  },
  {
    id: 'missing-players',
    label: 'The side it needs was missing several regulars',
    when: 'pick',
    action: 'Build and Edit mark these picks down.',
    applies: (row) => row.newsAgainst === true,
    detail: () => 'Several regulars were out for the side it needed.',
    research: null,
  },
  {
    id: 'open-game',
    label: 'A few-goals pick in a game likely to be open',
    when: 'pick',
    action: 'Build and Edit mark these picks down.',
    applies: (row) =>
      (FEW_GOALS.has(outcomeOf(row)) || DRAWS.has(outcomeOf(row))) && marketOf(row).over25 >= LESSONS.openGame,
    detail: (row) => `It needed few goals, and the game had a ${percent(marketOf(row).over25)} chance of three or more.`,
    research: null,
  },
  {
    id: 'away-side',
    label: 'Backing the away team to win',
    when: 'pick',
    action: 'Build and Edit mark these picks down.',
    applies: (row) => TEAM_WINS[outcomeOf(row)] === 'away' && chanceOf(row) >= LESSONS.longShot,
    detail: () => 'It backed the away team.',
    // Away teams given 55% or more.
    research: { matches: 2377, gap: 0.043, sureness: 4.4 },
  },
];

const isSettled = (row) => row.result === 'won' || row.result === 'lost';

/** How far results sit from their prices. Picks on one match rise and fall
 * together, so a match counts once. */
export function gapByMatch(rows) {
  const matches = new Map();
  for (const row of rows) {
    if (!isSettled(row) || !(row.fair > 0)) continue;
    const fair = chanceOf(row);
    const eventId = row.selection?.eventId || row.key;
    const match = matches.get(eventId) || { gap: 0, spread: 0, legs: 0 };
    match.gap += (row.result === 'won' ? 1 : 0) - fair;
    match.spread += fair * (1 - fair);
    match.legs += 1;
    matches.set(eventId, match);
  }
  const list = [...matches.values()];
  if (!list.length) return { matches: 0, gap: 0, sureness: 0 };
  const gap = list.reduce((sum, match) => sum + match.gap / match.legs, 0) / list.length;
  const variance = list.reduce((sum, match) => sum + match.spread / match.legs, 0);
  return { matches: list.length, gap, sureness: variance > 0 ? (gap * list.length) / Math.sqrt(variance) : 0 };
}

/** What each sign is worth now: research first, our record as it grows. */
export function signReport(rows) {
  return SIGNS.map((sign) => {
    const marked = rows.filter((row) => isSettled(row) && row.fair > 0 && sign.applies(row));
    const own = gapByMatch(marked);
    const { research } = sign;
    const weight = research ? Math.min(research.matches, LESSONS.researchMatches) : 0;
    const total = weight + own.matches;
    const gap = total ? ((research?.gap || 0) * weight + own.gap * own.matches) / total : 0;
    const sure =
      (research && research.sureness <= -LESSONS.sureness) ||
      (own.matches >= LESSONS.ownMatches && own.sureness <= -LESSONS.sureness);
    const learned = Boolean(sure && gap <= -LESSONS.minGap);
    return {
      id: sign.id,
      label: sign.label,
      when: sign.when,
      action: sign.action,
      state: learned ? 'learned' : research && research.gap >= 0 && gap >= 0 ? 'cleared' : 'watching',
      picks: marked.length,
      won: marked.filter((row) => row.result === 'won').length,
      expected: marked.length ? round(marked.reduce((sum, row) => sum + chanceOf(row), 0) / marked.length) : null,
      matches: own.matches,
      needed: LESSONS.ownMatches,
      ownGap: own.matches ? round(own.gap) : null,
      research: research ? { matches: research.matches, gap: research.gap } : null,
      gap: round(gap),
      points: learned ? round(Math.max(-LESSONS.maxPoints, gap * 100), 2) : 0,
    };
  });
}

/** Points to take off a pick while choosing, from the signs learned so far.
 * learned: { id: points }, as lessonPoints gives it. */
export function signPoints(row, learned) {
  if (!learned) return 0;
  return SIGNS.reduce(
    (sum, sign) => (sign.when === 'pick' && learned[sign.id] && sign.applies(row) ? sum + learned[sign.id] : sum),
    0,
  );
}

export const lessonPoints = (report) =>
  Object.fromEntries(report.filter((sign) => sign.points).map((sign) => [sign.id, sign.points]));

/** Why one lost pick lost, in plain words: 'avoidable', 'watching', 'luck', or
 * 'unknown' when its odds were not read again before kickoff. */
export function lostBecause(row, report) {
  const states = new Map(report.map((sign) => [sign.id, sign.state]));
  const found = SIGNS.filter((sign) => sign.applies(row));
  const known = found.filter((sign) => states.get(sign.id) === 'learned');
  if (known.length) return { verdict: 'avoidable', why: known.map((sign) => sign.detail(row)).join(' ') };
  const maybe = found.filter((sign) => states.get(sign.id) === 'watching');
  if (maybe.length) return { verdict: 'watching', why: maybe.map((sign) => sign.detail(row)).join(' ') };
  const chance = row.fair > 0 ? `It had about a ${percent(chanceOf(row))} chance` : 'Its chance is not known';
  return row.closingPrice > 1
    ? { verdict: 'luck', why: `${chance} and nothing warned against it.` }
    : { verdict: 'unknown', why: `${chance}. Its odds were not read again before kickoff, so we cannot say.` };
}

/** Everything the site shows. rows: the ledger's picks; slips: { code, legs }. */
export function lessonsFrom(rows, slips = []) {
  const signs = signReport(rows);
  const lost = rows
    .filter((row) => row.picked && row.result === 'lost')
    .sort((a, b) => String(b.kickoff).localeCompare(String(a.kickoff)))
    .map((row) => ({
      event: row.fixture?.event || null,
      kickoff: row.kickoff || null,
      market: row.market || null,
      pick: row.pick || null,
      price: row.price ?? null,
      fair: row.fair ?? null,
      score: row.score || null,
      source: row.source || null,
      ...lostBecause(row, signs),
    }));
  const count = (verdict) => lost.filter((row) => row.verdict === verdict).length;
  // One result can break several slips at once, which no single pick shows.
  const shared = new Map();
  for (const { code, legs } of slips) {
    for (const leg of legs) {
      if (leg.result !== 'lost') continue;
      const id = leg.selection.eventId;
      const game = shared.get(id) || { event: leg.fixture?.event || null, kickoff: leg.kickoff, codes: new Set() };
      game.codes.add(code);
      shared.set(id, game);
    }
  }
  return {
    signs,
    lost: {
      total: lost.length,
      avoidable: count('avoidable'),
      watching: count('watching'),
      luck: count('luck'),
      unknown: count('unknown'),
    },
    recent: lost.slice(0, 40),
    shared: [...shared.values()]
      .filter((game) => game.codes.size > 1)
      .map((game) => ({ event: game.event, kickoff: game.kickoff, codes: [...game.codes] }))
      .sort((a, b) => b.codes.length - a.codes.length || String(b.kickoff).localeCompare(String(a.kickoff)))
      .slice(0, 10),
  };
}
