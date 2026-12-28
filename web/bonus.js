/* SportyBet's win bonus, worked out the way its own bet slip does.
 *
 * SportyBet publishes the current plan at /promotion/v2/bonus/plans/valid: a
 * floor and a ceiling for each number of qualifying legs, the lowest price
 * that qualifies, and how much of the ceiling each sport or competition gets.
 * The formula below was read from the site's own code and matched its bet
 * slip to the kobo on 28 Dec 2026 (a 50-leg football slip and a 5-leg NBA
 * slip).
 */

const scaled = (value, fallback) => (Number(value) > 0 ? Number(value) / 10_000 : fallback);

/** The parts of the published plan the bonus needs. Null when there is none. */
export function readBonusPlan(payload) {
  const plan = payload?.data?.entityList?.[0];
  // Type 2 is the only kind this formula covers.
  if (!plan || Number(plan.bonusPlanType) !== 2 || !Array.isArray(plan.bonusRatios)) return null;
  const ratios = {};
  for (const row of plan.bonusRatios) {
    const legs = Number(row.qualifyingSelections);
    if (legs >= 2 && Number(row.max) > 0)
      ratios[legs] = { min: Number(row.min) / 10_000, max: Number(row.max) / 10_000 };
  }
  if (!Object.keys(ratios).length) return null;
  const sports = {};
  const tournaments = {};
  for (const row of payload.data.bonusFactorVOList || []) {
    if (!row.isEnabled || row.isDel || !(Number(row.bonusFactor) > 0)) continue;
    if (row.tournamentId) tournaments[row.tournamentId] = Number(row.bonusFactor) / 10_000;
    else if (row.sportId) sports[row.sportId] = Number(row.bonusFactor) / 10_000;
  }
  return {
    minOdds: scaled(plan.qualifyingOddsLimit, 1.2),
    factor: scaled(plan.factor, 1),
    ratios,
    sports,
    tournaments,
  };
}

const NO_BONUS = { qualifying: 0, rate: 0, extra: 0 };

/** Share of the ceiling a leg allows; a slip gets its lowest leg's share. */
const legFactor = (leg, plan) => plan.tournaments[leg.tournamentId] ?? plan.sports[leg.sportId] ?? 1;

/**
 * The bonus on a slip. legs: [{ odds, chance (0-1), sportId, tournamentId }].
 * extra is what it adds to the total odds, so the payout per ₦1 is
 * odds + extra. Only legs at the qualifying price count, and only their own
 * odds are multiplied.
 */
export function winBonus(legs, plan) {
  if (!plan) return NO_BONUS;
  const counted = legs.filter((leg) => leg.odds >= plan.minOdds);
  const tier = plan.ratios[counted.length];
  if (!tier) return { ...NO_BONUS, qualifying: counted.length };
  let odds = 1;
  let payback = 1;
  let weighted = 0;
  let total = 0;
  let share = Infinity;
  for (const leg of counted) {
    odds *= leg.odds;
    payback *= leg.odds * leg.chance;
    weighted += leg.odds * leg.odds * leg.chance;
    total += leg.odds;
    share = Math.min(share, legFactor(leg, plan));
  }
  const average = Math.round((weighted / total) * 10_000) / 10_000;
  const raw = Math.floor(100 * ((average * plan.factor) / payback - 1)) / 100;
  const ceiling = Math.max(tier.min, tier.max * share);
  const rate = Number.isFinite(raw) ? Math.min(ceiling, Math.max(tier.min, raw)) : tier.min;
  return { qualifying: counted.length, rate, extra: odds * rate };
}
