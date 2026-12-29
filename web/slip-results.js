/* What became of a slip's picks, and what that says about each kind of bet.
 *
 * A long slip almost always loses, so "won 0 of 6" says little. Pick by pick
 * there is much more to learn: which game lost it, how many were right, and
 * which kinds of bet lose more than their odds say they should.
 */

import { FAMILY_LABELS, marketFamily } from './edit.js';

const KILLERS = 3;
/** Picks remembered per punter, so one pick on three codes counts once. */
const SEEN = 2500;

/** settled: what settleShareEvents returns. */
export function slipScore({ status, legs }) {
  const of = (result) => legs.filter((leg) => leg.result === result);
  const lost = of('lost');
  const pending = of('pending');
  const line = (leg) => ({
    event: leg.event,
    pick: [leg.market, leg.selection].filter(Boolean).join(': '),
    ...(leg.score ? { score: leg.score } : {}),
  });
  return {
    status,
    games: legs.length,
    right: of('won').length,
    wrong: lost.length,
    left: pending.length,
    killers: lost.slice(0, KILLERS).map(line),
    // Everything else has won: the one game a person would want to know about.
    last:
      pending.length === 1 && !lost.length && legs.length > 1
        ? { ...line(pending[0]), kickoff: pending[0].kickoff || null }
        : null,
  };
}

/** A short stable mark for a pick. */
function markOf(leg) {
  let hash = 0x811c9dc5;
  for (const letter of [leg.eventId, leg.marketId, leg.specifier || '', leg.selection].join('|')) {
    hash = Math.imul(hash ^ letter.charCodeAt(0), 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

const empty = () => ({ won: 0, lost: 0, priced: 0, returned: 0 });

/**
 * Adds a finished slip's picks to a punter's count of each kind of bet.
 * prices are the odds before kickoff; without them (1 or less) a pick still
 * counts as won or lost, but not in the money.
 */
export function countPicks(book, legs, prices = []) {
  const kinds = { ...(book?.kinds || {}) };
  const seen = new Set(book?.seen || []);
  legs.forEach((leg, index) => {
    if (leg.result !== 'won' && leg.result !== 'lost') return;
    const mark = markOf(leg);
    if (seen.has(mark)) return;
    seen.add(mark);
    const family = marketFamily(leg.marketId);
    const row = { ...(kinds[family] || empty()) };
    row[leg.result] += 1;
    const price = Number(prices[index]);
    if (price > 1) {
      row.priced += 1;
      row.returned = Number((row.returned + (leg.result === 'won' ? price : 0)).toFixed(2));
    }
    kinds[family] = row;
  });
  return { kinds, seen: [...seen].slice(-SEEN) };
}

export function addKinds(books) {
  const total = {};
  for (const book of books) {
    for (const [family, row] of Object.entries(book?.kinds || {})) {
      const sum = (total[family] ||= empty());
      for (const key of Object.keys(sum)) sum[key] += row[key] || 0;
    }
  }
  return total;
}

/** Fewer picks than this can land anywhere by luck. */
export const ENOUGH_PICKS = 300;

/** Each kind of bet, the ones that give back the least first. */
export function kindRows(kinds) {
  return Object.entries(kinds)
    .map(([family, row]) => ({
      family,
      label: FAMILY_LABELS[family] || FAMILY_LABELS.other,
      picks: row.won + row.lost,
      won: row.won,
      hitRate: Number(((row.won / (row.won + row.lost)) * 100).toFixed(1)),
      // What ₦100 on every one of these picks by itself gave back.
      per100: row.priced ? Number(((row.returned / row.priced) * 100).toFixed(1)) : null,
      enough: row.priced >= ENOUGH_PICKS,
    }))
    .filter((row) => row.picks)
    .sort((a, b) => (a.per100 ?? Infinity) - (b.per100 ?? Infinity));
}

/**
 * How much to lean towards or away from a kind of bet when swapping, as value
 * to add to a pick. Small on purpose: it settles close calls between picks of
 * nearly equal value and never overrules the prices.
 */
export function kindLessons(kinds) {
  const rows = Object.entries(kinds).filter(([, row]) => row.priced >= ENOUGH_PICKS);
  if (rows.length < 2) return {};
  const priced = rows.reduce((sum, [, row]) => sum + row.priced, 0);
  const average = rows.reduce((sum, [, row]) => sum + row.returned, 0) / priced;
  return Object.fromEntries(
    rows.map(([family, row]) => {
      const trust = row.priced / (row.priced + 5 * ENOUGH_PICKS);
      const lean = (row.returned / row.priced - average) * trust;
      return [family, Number(Math.max(-0.02, Math.min(0.02, lean)).toFixed(4))];
    }),
  );
}

/**
 * Games that open slips of different punters have in common, the most shared
 * first. slips: [{ source, code, picks: [{ id, event, kickoff, market, pick }] }]
 */
export function sharedGames(slips, now) {
  const games = new Map();
  for (const slip of slips) {
    for (const pick of slip.picks) {
      if (!(Date.parse(pick.kickoff) > now)) continue;
      const game = games.get(pick.id) || { id: pick.id, event: pick.event, kickoff: pick.kickoff, picks: [] };
      // A punter with the same pick on three codes is still one punter.
      const same = (row) => row.source === slip.source && row.pick === pick.pick && row.market === pick.market;
      if (!game.picks.some(same)) {
        game.picks.push({ source: slip.source, code: slip.code, market: pick.market, pick: pick.pick });
      }
      games.set(pick.id, game);
    }
  }
  const punters = (game) => new Set(game.picks.map((row) => row.source)).size;
  return [...games.values()]
    .filter((game) => punters(game) > 1)
    .sort((a, b) => punters(b) - punters(a) || (a.kickoff < b.kickoff ? -1 : 1))
    .slice(0, 30);
}
