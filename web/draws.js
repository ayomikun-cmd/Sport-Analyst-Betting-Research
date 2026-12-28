/**
 * Draw finder: the likeliest full-time draws in every league SportyBet prices.
 *
 * Ranked on the bookmaker's own draw chance alone. That was tested on 38,733
 * past matches in 22 leagues (2021-26): the price was right on average at every
 * level, and adding a team's recent draws, the league's draw rate or its last
 * five games made the ranking no better. Taking the five likeliest a day by
 * price hit 32%; taking the five with the most recent draws hit 27%.
 *
 * So form is shown next to a pick as background and never moves it.
 */

export const DRAW_LIMITS = {
  legs: 5,
  maxLegs: 20,
  formGames: 6,
  // A draw priced under this is not an ordinary match: a game both sides are
  // happy to draw, or a mistake that will be corrected.
  minPrice: 2.2,
  leagueGames: 12,
};

const usable = (outcome) => {
  const odds = Number(outcome?.odds);
  return Number(outcome?.isActive ?? 1) === 1 && odds > 1 ? odds : null;
};
const openMarket = (raw, id, specifier = null) =>
  (raw.markets || []).find(
    (market) =>
      String(market.id) === id &&
      Number(market.status ?? 0) === 0 &&
      (specifier === null || String(market.specifier ?? '') === specifier),
  );

/** One match's draw, or null when it is not on sale. */
export function drawOption(raw, league) {
  const outcomes = openMarket(raw, '1')?.outcomes || [];
  const side = (id) => outcomes.find((outcome) => String(outcome.id) === id);
  const [home, draw, away] = ['1', '2', '3'].map((id) => usable(side(id)));
  if (!home || !draw || !away || draw < DRAW_LIMITS.minPrice) return null;
  const total = 1 / home + 1 / draw + 1 / away;
  const priced = 1 / draw / total;
  const stated = Number(side('2').probability);
  const totals = openMarket(raw, '18', 'total=2.5')?.outcomes || [];
  const over = usable(totals.find((outcome) => String(outcome.id) === '12'));
  const under = usable(totals.find((outcome) => String(outcome.id) === '13'));
  return {
    eventId: String(raw.eventId),
    home: raw.homeTeamName,
    away: raw.awayTeamName,
    league,
    kickoff: new Date(Number(raw.estimateStartTime)).toISOString(),
    odds: draw,
    // The lower of the two readings, as everywhere else in the app.
    chance: stated > 0 && stated < 1 ? Math.min(priced, stated) : priced,
    homeChance: 1 / home / total,
    awayChance: 1 / away / total,
    under25: over && under ? 1 / under / (1 / over + 1 / under) : null,
    tournamentId: raw.sport?.category?.tournament?.id || null,
  };
}

/** Finished matches as small rows: [home, away, home goals, away goals, league]. */
export function resultRows(events) {
  const rows = [];
  for (const event of events) {
    const [home, away] = String(event.setScore || '')
      .split(':')
      .map(Number);
    // Extra time and penalties change the score a draw is judged on.
    if (event.matchStatus !== 'Ended' || !Number.isInteger(home) || !Number.isInteger(away)) continue;
    const category = event.sport?.category;
    const league = [category?.name, category?.tournament?.name].filter(Boolean).join(' · ');
    rows.push([event.homeTeamName, event.awayTeamName, home, away, league]);
  }
  return rows;
}

/** Index of results, newest first, by team within a country and by league. */
export function formBook(days) {
  const teams = new Map();
  const leagues = new Map();
  for (const rows of days) {
    for (const row of rows) {
      const [home, away, homeGoals, awayGoals, league] = row;
      const game = { draw: homeGoals === awayGoals, goals: homeGoals + awayGoals };
      const country = league.split(' · ')[0];
      for (const key of [`${country}|${home}`, `${country}|${away}`]) {
        teams.set(key, [...(teams.get(key) || []), game]);
      }
      leagues.set(league, [...(leagues.get(league) || []), game]);
    }
  }
  const sum = (games) => ({
    games: games.length,
    draws: games.filter((game) => game.draw).length,
    goals: games.length ? games.reduce((total, game) => total + game.goals, 0) / games.length : null,
  });
  return {
    team: (league, name) => sum((teams.get(`${league.split(' · ')[0]}|${name}`) || []).slice(0, DRAW_LIMITS.formGames)),
    league: (league) => sum(leagues.get(league) || []),
  };
}

const percent = (value) => `${Math.round(value * 100)}%`;

/** Why the match is close, then the recent results, in plain words. */
export function drawReasons(option, book) {
  const reasons = [];
  const gap = Math.abs(option.homeChance - option.awayChance);
  const split = `${option.home} ${percent(option.homeChance)}, ${option.away} ${percent(option.awayChance)}`;
  reasons.push(gap <= 0.1 ? `Evenly matched (${split} to win)` : `Chances to win: ${split}`);
  if (option.under25) reasons.push(`${percent(option.under25)} chance of under 2.5 goals`);
  if (book) {
    for (const name of [option.home, option.away]) {
      const form = book.team(option.league, name);
      if (form.games >= 2) {
        reasons.push(`${name}: ${form.draws} of last ${form.games} drawn, ${form.goals.toFixed(1)} goals a game`);
      }
    }
    const league = book.league(option.league);
    if (league.games >= DRAW_LIMITS.leagueGames) {
      reasons.push(`League: ${league.draws} of ${league.games} recent games drawn`);
    }
  }
  return reasons;
}

/** The likeliest draws first; the better price wins a tie. */
export function rankDraws(options) {
  return [...options].sort((a, b) => b.chance - a.chance || b.odds - a.odds);
}

/** Reads "give me the best 5 likely teams to draw today". Null when the
 * question is about something else, such as draw no bet or a cup draw. */
export function parseDrawAsk(question) {
  const text = String(question || '').toLowerCase();
  if (/\bdraw no bet\b|\bdnb\b|\b(win|home|away|lose) or draw\b|\bdraw or\b|\bdouble chance\b|\bcup draw\b/.test(text))
    return null;
  if (!/\bdraws?\b|\bdrawn?\b|\bft ?x\b/.test(text)) return null;
  const wantsList =
    /\b(build|make|create|generate|give|find|show|get|best|ft x|likely|likeliest|safest|top|pick|picks|need|want)\b/.test(
      text,
    );
  const aboutMany = /\bdraws\b|\bft ?x\b|\b(teams?|games?|matches|fixtures|slip|code|picks?|legs?)\b/.test(text);
  if (!wantsList || !aboutMany) return null;
  // Naming one fixture asks about that match, not for a list.
  if (/\b(vs?|versus)\b/.test(text)) return null;
  const odds = text.replace(/\b\d+(\.\d+)?\s*k?\s*odds?\b/g, ' ');
  const count = Number(
    (odds.match(
      /\b(\d{1,2})\s*(?:(?:best|most|likely|likeliest|safest|top|good|sure|ft|full[- ]time)\s+)*(?:teams?|games?|matches|legs?|draws?|picks?|fixtures?|x\b|fold)/,
    ) ||
      odds.match(/\b(?:best|top|safest|likeliest)\s+(\d{1,2})\b/) ||
      [])[1],
  );
  return { legs: count >= 1 ? Math.min(count, DRAW_LIMITS.maxLegs) : null };
}
