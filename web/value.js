/* What a slip is worth, and the best slip for a payout.
 *
 * SportyBet keeps a small part of every pick, and the parts multiply: 50 picks
 * at 3% leave about 22 of every ₦100 staked. Two slips with the same payout can
 * therefore have very different chances. The one to want is made of picks where
 * the book keeps the least for the odds they add, whatever their number.
 *
 * Chances here are SportyBet's own, margin removed. They are not a forecast,
 * and nothing in this file makes a slip profitable.
 */

import { winBonus } from './bonus.js';
import { isBigClub } from './streak.js';

export const PLAN_LIMITS = {
  minPrice: 1.2,
  maxPrice: 3,
  maxLegs: 20,
  // A pick has to be more likely than not to be called likely.
  likely: 0.55,
  // Fewer games need longer picks. Below this they stop looking sensible.
  longest: 0.4,
  optionsPerGame: 8,
  games: 90,
};

/** Every market the planner reads, in one match-list request. */
export const PLAN_MARKETS = ['1', '10', '16', '18', '19', '20', '29', '60020'];

/**
 * A slip's chance, payout and worth. legs: [{ odds, chance (0-1), sportId,
 * tournamentId }]. worth is what ₦100 is worth on average at the book's own
 * chances, with SportyBet's win bonus counted.
 */
export function slipWorth(legs, plan = null) {
  const odds = legs.reduce((total, leg) => total * leg.odds, 1);
  const chance = legs.length ? legs.reduce((total, leg) => total * leg.chance, 1) : 0;
  const bonus = winBonus(legs, plan);
  const payout = odds + bonus.extra;
  return { legs: legs.length, odds, chance, bonus, payout, worth: 100 * chance * payout };
}

const line = (specifier, name) => {
  const match = String(specifier || '').match(new RegExp(`${name}=(-?[0-9.]+)`));
  return match ? Number(match[1]) : null;
};
const halfLine = (value) => value !== null && Math.abs((Math.abs(value) % 1) - 0.5) < 1e-9;
const signed = (value) => (value > 0 ? `+${value}` : String(value));

/** The pick in plain words, or null for one the planner does not use. */
function describe(market, outcome, home, away) {
  const id = String(outcome.id);
  const total = line(market.specifier, 'total');
  switch (String(market.id)) {
    case '1':
      return { 1: `${home} to win`, 3: `${away} to win` }[id] || null;
    case '10':
      return { 9: `${home} or draw`, 10: `${home} or ${away} to win`, 11: `${away} or draw` }[id] || null;
    case '16': {
      const handicap = line(market.specifier, 'hcp');
      // -0.5 is the same bet as the win, and +0.5 the same as win or draw.
      if (!halfLine(handicap) || Math.abs(handicap) < 1 || Math.abs(handicap) > 2.5) return null;
      return { 1714: `${home} ${signed(handicap)}`, 1715: `${away} ${signed(-handicap)}` }[id] || null;
    }
    case '18':
      if (!halfLine(total)) return null;
      if (id === '12' && total <= 3.5) return `Over ${total} goals`;
      // Low unders are the picks that look wrong and lose to one open game.
      if (id === '13' && total >= 3.5 && total <= 5.5) return `Under ${total} goals`;
      return null;
    case '19':
    case '20':
      if (!halfLine(total) || total > 2.5 || id !== '12') return null;
      return `${String(market.id) === '19' ? home : away} over ${total} goals`;
    case '29':
      return { 74: 'Both teams to score', 76: 'Both teams to score: No' }[id] || null;
    case '60020':
      return id === '76' ? 'No team to score 3 in a row' : null;
    default:
      return null;
  }
}

/** Removes the book's margin from a full market. */
function withoutMargin(outcomes) {
  const total = outcomes.reduce((sum, row) => sum + 1 / Number(row.odds), 0);
  return total >= 1 ? outcomes.map((row) => 1 / Number(row.odds) / total) : null;
}

/**
 * Usable picks on one match from the match list. The chance is the lower of
 * SportyBet's stated probability and its price with the margin removed, so a
 * pick is never chosen because one of the two happens to flatter it.
 */
export function planOptions(raw, { league = null, minChance = PLAN_LIMITS.longest } = {}) {
  const home = String(raw.homeTeamName || 'Home');
  const away = String(raw.awayTeamName || 'Away');
  // A big club can run up three quickly, and its form is not read here.
  const bigClub = isBigClub(home) || isBigClub(away);
  const options = [];
  for (const market of raw.markets || []) {
    const outcomes = market.outcomes || [];
    if (Number(market.status ?? 0) !== 0 || outcomes.length < 2) continue;
    if (outcomes.some((row) => !(Number(row.odds) > 1) || Number(row.isActive ?? 1) !== 1)) continue;
    if (String(market.id) === '60020' && bigClub) continue;
    // Double chance outcomes overlap, so their prices cannot be normalised.
    const fair = String(market.id) === '10' ? null : withoutMargin(outcomes);
    outcomes.forEach((outcome, index) => {
      const odds = Number(outcome.odds);
      if (odds < PLAN_LIMITS.minPrice || odds > PLAN_LIMITS.maxPrice) return;
      const stated = Number(outcome.probability);
      const readings = [stated > 0 && stated < 1 ? stated : null, fair?.[index] ?? null].filter(Boolean);
      if (!readings.length || (String(market.id) === '10' && !(stated > 0 && stated < 1))) return;
      const chance = Math.min(...readings);
      if (chance < minChance) return;
      const label = describe(market, outcome, home, away);
      if (!label) return;
      options.push({
        eventId: `sporty:${raw.eventId}`,
        event: `${home} vs ${away}`,
        home,
        away,
        league,
        kickoff: new Date(Number(raw.estimateStartTime)).toISOString(),
        market: String(market.desc || ''),
        pick: String(outcome.desc || ''),
        label,
        odds,
        chance,
        sportId: raw.sport?.id || 'sr:sport:1',
        tournamentId: raw.sport?.category?.tournament?.id || null,
        sportySelection: {
          eventId: String(raw.eventId),
          marketId: String(market.id),
          specifier: market.specifier || null,
          outcomeId: String(outcome.id),
        },
      });
    });
  }
  return options;
}

/** Share of the stake lost per unit of odds added: lower is better. */
const cost = (option) => -Math.log(Math.min(option.odds * option.chance, 0.9999)) / Math.log(option.odds);

/** The cheapest pick in each price band, so the search stays small. */
function shortlist(options) {
  const bands = new Map();
  for (const option of options) {
    const band = Math.floor(Math.log(option.odds) / 0.07);
    const held = bands.get(band);
    if (!held || cost(option) < cost(held)) bands.set(band, option);
  }
  return [...bands.values()].sort((a, b) => cost(a) - cost(b)).slice(0, PLAN_LIMITS.optionsPerGame);
}

/**
 * The likeliest slip for each number of games that pays at least `payout` per
 * ₦1, one pick a game. Returns [{ picks, ...slipWorth }], fewest games first.
 *
 * Every pick adds log(odds) toward the payout and costs log(chance), so this
 * is a knapsack: for each game count and each amount of odds so far, keep the
 * likeliest way of getting there.
 */
export function slipsForPayout(options, payout, { plan = null, maxLegs = PLAN_LIMITS.maxLegs, minChance = 0 } = {}) {
  const games = new Map();
  for (const option of options) {
    if (option.chance < minChance) continue;
    games.set(option.eventId, [...(games.get(option.eventId) || []), option]);
  }
  const pool = [...games.values()]
    .map(shortlist)
    .sort((a, b) => cost(a[0]) - cost(b[0]))
    .slice(0, PLAN_LIMITS.games);
  const step = 0.02;
  const ceiling = Math.log(payout) + 0.4;
  const table = Array.from({ length: maxLegs + 1 }, () => new Map());
  table[0].set(0, { odds: 0, chance: 0, last: null, option: null });
  for (const choices of pool) {
    for (let count = maxLegs - 1; count >= 0; count -= 1) {
      for (const state of [...table[count].values()]) {
        for (const option of choices) {
          const odds = state.odds + Math.log(option.odds);
          if (odds > ceiling) continue;
          const chance = state.chance + Math.log(option.chance);
          const slot = Math.round(odds / step);
          const held = table[count + 1].get(slot);
          if (!held || chance > held.chance) table[count + 1].set(slot, { odds, chance, last: state, option });
        }
      }
    }
  }
  const slips = [];
  // The most a bonus can add to the total odds, so hopeless states are skipped.
  const bonusRoom = plan ? 1 + Math.max(...Object.values(plan.ratios).map((row) => row.max)) : 1;
  for (let count = 1; count <= maxLegs; count += 1) {
    const states = [...table[count].values()].sort((a, b) => b.chance - a.chance);
    for (const state of states) {
      if (Math.exp(state.odds) * bonusRoom < payout) continue;
      const picks = [];
      for (let node = state; node.option; node = node.last) picks.push(node.option);
      const worth = slipWorth(picks, plan);
      if (worth.payout < payout) continue;
      slips.push({ ...worth, picks });
      break;
    }
  }
  return slips;
}

/** Of slips that pay the same, the fewest games within a tenth of the best chance. */
export function fewestGames(slips, tolerance = 0.9) {
  const best = Math.max(0, ...slips.map((slip) => slip.chance));
  return slips.find((slip) => slip.chance >= best * tolerance) || null;
}

const sameBet = (a, b) => a.marketId === b.marketId && a.specifier === b.specifier && a.outcomeId === b.outcomeId;

/**
 * Matches that more than one slip depends on. slips: [{ code, legs: [{
 * eventId, event, kickoff, label, selection }] }]. One bad result there loses
 * every slip listed, so several slips are not several separate chances.
 */
export function slipOverlaps(slips) {
  const matches = new Map();
  for (const slip of slips) {
    for (const leg of slip.legs) {
      if (!leg.eventId) continue;
      const held = matches.get(leg.eventId) || { event: leg.event, kickoff: leg.kickoff, uses: [] };
      if (!held.uses.some((use) => use.code === slip.code)) {
        held.uses.push({ code: slip.code, label: leg.label, selection: leg.selection });
      }
      matches.set(leg.eventId, held);
    }
  }
  return [...matches.entries()]
    .filter(([, match]) => match.uses.length > 1)
    .map(([eventId, match]) => ({
      eventId,
      event: match.event,
      kickoff: match.kickoff,
      samePick: match.uses.every((use) => sameBet(use.selection, match.uses[0].selection)),
      slips: match.uses.map(({ code, label }) => ({ code, label })),
    }))
    .sort((a, b) => b.slips.length - a.slips.length || String(a.kickoff).localeCompare(String(b.kickoff)));
}
