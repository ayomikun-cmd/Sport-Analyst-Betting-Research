/* Sport Analyst — what the bets a person placed have cost and returned */

/** What a settled bet gave back; null while it is open. */
export function backOf(bet) {
  if (Number.isFinite(bet.paid)) return bet.paid;
  if (bet.status === 'won') return bet.stake * bet.odds;
  if (bet.status === 'push') return bet.stake;
  return bet.status === 'open' ? null : 0;
}

/** One calendar month of bets. ago: 0 for this month, 1 for the last. */
export function monthMoney(bets, now = new Date(), ago = 0) {
  const from = new Date(now.getFullYear(), now.getMonth() - ago, 1).getTime();
  const to = new Date(now.getFullYear(), now.getMonth() - ago + 1, 1).getTime();
  const rows = bets.filter((bet) => Date.parse(bet.date) >= from && Date.parse(bet.date) < to);
  const total = (list, value) => list.reduce((sum, bet) => sum + value(bet), 0);
  const settled = rows.filter((bet) => backOf(bet) !== null);
  const back = total(settled, backOf);
  return {
    bets: rows.length,
    staked: total(rows, (bet) => bet.stake),
    waiting: total(rows, (bet) => (backOf(bet) === null ? bet.stake : 0)),
    back,
    // Open bets are neither won nor lost yet, so they are left out.
    net: back - total(settled, (bet) => bet.stake),
    won: settled.filter((bet) => backOf(bet) > bet.stake).length,
    settled: settled.length,
    rows,
  };
}

/**
 * Settles open bets from what SportyBet says about their codes.
 * checks: Map of code → { status, legs: [{ eventId, result }] }
 * pricesOf(code): the odds of each pick when the slip was saved, by eventId.
 */
export function settleBets(bets, checks, pricesOf = () => null) {
  let changed = false;
  const next = bets.map((bet) => {
    const check = bet.status === 'open' && bet.code ? checks.get(bet.code) : null;
    if (!['won', 'lost'].includes(check?.status)) return bet;
    changed = true;
    if (check.status === 'lost') return { ...bet, status: 'lost' };
    // A void game drops out of the bet, and takes its odds with it.
    const prices = pricesOf(bet.code) || {};
    const odds = check.legs
      .filter((leg) => leg.result === 'void')
      .reduce((left, leg) => left / (prices[leg.eventId]?.price > 1 ? prices[leg.eventId].price : 1), bet.odds);
    const all = check.legs.every((leg) => leg.result === 'void');
    return { ...bet, status: all ? 'push' : 'won', paid: Math.round(bet.stake * (all ? 1 : Math.max(odds, 1))) };
  });
  return { bets: next, changed };
}

/** The odds a bet was placed at: today's before kickoff, else those saved. */
export function placedOdds(slip, check) {
  if (check?.worth?.odds > 1) return check.worth.odds;
  const legs = check?.legs || [];
  const prices = legs.map((leg) => slip?.legs?.[leg.eventId]?.price);
  if (!legs.length || !prices.every((price) => price > 1)) return null;
  return Number(prices.reduce((total, price) => total * price, 1).toFixed(2));
}
