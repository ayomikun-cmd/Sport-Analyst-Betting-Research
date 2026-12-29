/**
 * Both teams to receive a card, for bookmakers a slip has to be made on by hand.
 *
 * SportyBet no longer sells this bet, but it still prices each team to get at
 * least one card. The chance that both do is those two multiplied. That treats
 * the teams as separate; a strict referee books both sides, so the real chance
 * is likely a little higher.
 *
 * Bet9ja and GOKAbet do sell it, and both forbid automated tools in their
 * terms, so nothing here reads their prices or makes their codes.
 */

export const CARD_LIMITS = { legs: 5, maxLegs: 50 };
/** The exact bet, and each team over 0.5 bookings. */
export const CARD_MARKETS = { both: '800508', home: '900304', away: '900305' };

const open = (raw, id, specifier) =>
  (raw.markets || []).find(
    (market) =>
      String(market.id) === id &&
      Number(market.status ?? 0) === 0 &&
      (!specifier || String(market.specifier ?? '') === specifier),
  );

export const sellsBothCarded = (raw) => Boolean(open(raw, CARD_MARKETS.both));

/** SportyBet's own chance that a team is carded, or its price without the margin. */
function cardedChance(raw, id) {
  const outcomes = open(raw, id, 'total=0.5')?.outcomes || [];
  const side = (name) => outcomes.find((row) => new RegExp(`^${name}\\b`, 'i').test(row.desc || ''));
  const [over, under] = [side('over'), side('under')];
  if (!over || !under || Number(over.isActive ?? 1) !== 1) return null;
  const stated = Number(over.probability);
  if (stated > 0 && stated < 1) return stated;
  const [yes, no] = [Number(over.odds), Number(under.odds)];
  return yes > 1 && no > 1 ? 1 / yes / (1 / yes + 1 / no) : null;
}

/** One match's chance of both teams being carded, or null when it is not priced. */
export function cardOption(raw, league) {
  const home = cardedChance(raw, CARD_MARKETS.home);
  const away = cardedChance(raw, CARD_MARKETS.away);
  if (!home || !away) return null;
  return {
    eventId: String(raw.eventId),
    home: raw.homeTeamName,
    away: raw.awayTeamName,
    league,
    kickoff: new Date(Number(raw.estimateStartTime)).toISOString(),
    homeChance: home,
    awayChance: away,
    chance: home * away,
  };
}

export function cardReasons(option) {
  const percent = (value) => `${Math.round(value * 100)}%`;
  return [
    `${option.home} to get a card: ${percent(option.homeChance)}. ${option.away}: ${percent(option.awayChance)}`,
    `Fair price about ${(1 / option.chance).toFixed(2)}. Below that, the bookmaker is keeping more than its share`,
  ];
}
