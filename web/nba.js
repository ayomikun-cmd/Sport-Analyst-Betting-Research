/**
 * NBA picks on SportyBet's own prices, checked against a second bookmaker.
 *
 * An earlier version picked on form and lost: recent results are already in
 * the price. What is left that helps is a second opinion. Each pick takes the
 * lowest of three readings: SportyBet's price without its cut, SportyBet's
 * stated chance, and the other bookmaker's line.
 */

export const NBA_LIMITS = {
  legs: 4,
  minChance: 0.55,
  minPrice: 1.2,
  maxPrice: 3,
  // A pick has to give back at least this share of its price on the lowest
  // reading, or the second bookmaker disagrees with SportyBet too much.
  minReturn: 0.92,
  // How far final margins spread around the line, in points.
  marginSpread: 13,
};

/** Chance that a normal variable is above zero. */
function chanceAbove(mean, spread) {
  const z = mean / spread;
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const tail =
    Math.exp((-z * z) / 2) *
    0.3989422804 *
    t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - tail : tail;
}

const nickname = (name) =>
  String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, '')
    .trim()
    .split(/\s+/)
    .at(-1);

const american = (value) => {
  const odds = Number(String(value ?? '').replace(/^even$/i, '100'));
  if (!Number.isFinite(odds) || Math.abs(odds) < 100) return null;
  return odds > 0 ? 1 + odds / 100 : 1 + 100 / -odds;
};

/** ESPN's day of games, with DraftKings' line where it has been set. */
export function readNbaGames(payload) {
  return (payload?.events || []).flatMap((event) => {
    const comp = event.competitions?.[0];
    const team = (side) => (comp?.competitors || []).find((row) => row.homeAway === side)?.team?.displayName;
    if (!team('home') || !team('away')) return [];
    const line = (comp.odds || []).find(Boolean);
    const home = american(line?.moneyline?.home?.close?.odds ?? line?.moneyline?.home?.open?.odds);
    const away = american(line?.moneyline?.away?.close?.odds ?? line?.moneyline?.away?.open?.odds);
    const spread = Number(line?.spread);
    return [
      {
        home: team('home'),
        away: team('away'),
        start: event.date || null,
        state: event.status?.type?.state || null,
        second:
          home && away
            ? {
                book: line.provider?.displayName || line.provider?.name || 'Second bookmaker',
                homeChance: 1 / home / (1 / home + 1 / away),
                // Points the home side gives (negative) or gets.
                spread: line.spread !== null && line.spread !== undefined && Number.isFinite(spread) ? spread : null,
              }
            : null,
      },
    ];
  });
}

/** The same game in another list: both nicknames, within a day. */
export function findNbaGame(games, { home, away, start }) {
  return (
    games.find(
      (game) =>
        nickname(game.home) === nickname(home) &&
        nickname(game.away) === nickname(away) &&
        Math.abs(Date.parse(game.start) - Date.parse(start)) < 12 * 3_600_000,
    ) || null
  );
}

const usable = (outcome) => {
  const odds = Number(outcome?.odds);
  return Number(outcome?.isActive ?? 1) === 1 && odds > 1 ? odds : null;
};

/** Winner and half-point handicap picks for one game that pass every check. */
export function nbaOptions(raw, second) {
  const options = [];
  const add = (market, outcomeIds, build) => {
    const [first, other] = outcomeIds.map((id) => (market.outcomes || []).find((outcome) => String(outcome.id) === id));
    const prices = [usable(first), usable(other)];
    if (!prices[0] || !prices[1]) return;
    const total = 1 / prices[0] + 1 / prices[1];
    [first, other].forEach((outcome, index) => {
      const { pick, secondChance } = build(index);
      const stated = Number(outcome.probability);
      const readings = [1 / prices[index] / total, stated > 0 && stated < 1 ? stated : null, secondChance].filter(
        (value) => Number.isFinite(value) && value !== null,
      );
      const chance = Math.min(...readings);
      const odds = prices[index];
      if (chance < NBA_LIMITS.minChance || odds < NBA_LIMITS.minPrice || odds > NBA_LIMITS.maxPrice) return;
      if (chance * odds < NBA_LIMITS.minReturn) return;
      options.push({
        market: String(market.id) === '219' ? 'Winner (incl. overtime)' : 'Handicap (incl. overtime)',
        pick,
        odds,
        chance,
        secondChance: secondChance ?? null,
        sportySelection: {
          eventId: String(raw.eventId),
          marketId: String(market.id),
          specifier: market.specifier || null,
          outcomeId: String(outcome.id),
        },
      });
    });
  };
  const { homeTeamName: home, awayTeamName: away } = raw;
  for (const market of raw.markets || []) {
    if (Number(market.status ?? 0) !== 0) continue;
    if (String(market.id) === '219') {
      add(market, ['4', '5'], (index) => ({
        pick: `${index ? away : home} to win`,
        secondChance: second ? (index ? 1 - second.homeChance : second.homeChance) : null,
      }));
    }
    if (String(market.id) === '223') {
      const points = Number(String(market.specifier || '').match(/hcp=(-?\d+(?:\.\d+)?)/)?.[1]);
      // Whole points can tie and be refunded.
      if (!Number.isFinite(points) || Math.abs(points % 1) !== 0.5) continue;
      const covers =
        second && second.spread !== null ? chanceAbove(points - second.spread, NBA_LIMITS.marginSpread) : null;
      const signed = (value) => (value > 0 ? `+${value}` : `${value}`);
      add(market, ['1714', '1715'], (index) => ({
        pick: index ? `${away} ${signed(-points)}` : `${home} ${signed(points)}`,
        secondChance: covers === null ? null : index ? 1 - covers : covers,
      }));
    }
  }
  return options.sort((a, b) => b.chance - a.chance);
}

/** ESPN's injury page as a team lookup. */
export function readNbaInjuries(payload) {
  const teams = new Map();
  for (const team of payload?.injuries || []) {
    teams.set(
      nickname(team.displayName),
      (team.injuries || []).map((row) => ({
        name: row.athlete?.displayName || 'Unnamed player',
        status: /^out$/i.test(row.status) ? 'out' : 'doubt',
        reason: row.details?.type || row.status || '',
      })),
    );
  }
  return (name) => teams.get(nickname(name)) || [];
}
