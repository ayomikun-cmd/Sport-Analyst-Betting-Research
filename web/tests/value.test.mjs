import test from 'node:test';
import assert from 'node:assert/strict';
import { readBonusPlan, winBonus } from '../bonus.js';
import { fewestGames, planOptions, slipOverlaps, slipWorth, slipsForPayout } from '../value.js';

// The parts of SportyBet's published plan that the checks below use.
const PLAN = {
  data: {
    entityList: [
      {
        bonusPlanType: 2,
        qualifyingOddsLimit: 12000,
        factor: 10000,
        bonusRatios: [
          { qualifyingSelections: 2, min: 0, max: 300 },
          { qualifyingSelections: 3, min: 0, max: 500 },
          { qualifyingSelections: 5, min: 500, max: 1200 },
          { qualifyingSelections: 28, min: 4500, max: 12000 },
        ],
      },
    ],
    bonusFactorVOList: [
      { sportId: 'sr:sport:1', tournamentId: '', bonusFactor: 6000, isEnabled: true, isDel: false },
      { sportId: 'sr:sport:2', tournamentId: '', bonusFactor: 10000, isEnabled: true, isDel: false },
      { sportId: 'sr:sport:1', tournamentId: 'sr:tournament:2112', bonusFactor: 5000, isEnabled: true, isDel: false },
      { sportId: 'sr:sport:5', tournamentId: '', bonusFactor: 100, isEnabled: false, isDel: false },
    ],
  },
};
const plan = readBonusPlan(PLAN);
const close = (actual, expected, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} is not ${expected}`);

test('the bonus plan reads into rates, and an unknown kind of plan is refused', () => {
  assert.equal(plan.minOdds, 1.2);
  assert.deepEqual(plan.ratios[28], { min: 0.45, max: 1.2 });
  assert.equal(plan.sports['sr:sport:1'], 0.6);
  assert.equal(plan.sports['sr:sport:5'], undefined, 'a disabled row is ignored');
  assert.equal(readBonusPlan({ data: { entityList: [{ ...PLAN.data.entityList[0], bonusPlanType: 1 }] } }), null);
  assert.equal(readBonusPlan(null), null);
});

test("the bonus matches SportyBet's own bet slip for code USRKXB", () => {
  // Prices and probabilities as the code returned them on 28 Dec 2026, when
  // the bet slip showed a bonus of ₦32.24 on ₦100.
  const nba = [1.23, 1.26, 1.28, 1.22, 1.48].map((odds) => ({ odds, chance: 0.976 / odds, sportId: 'sr:sport:2' }));
  const bonus = winBonus(nba, plan);
  assert.equal(bonus.qualifying, 5);
  close(bonus.rate, 0.1);
  // Five equal cuts give 1/0.976^4 - 1 = 10.2%, floored to a whole percent.
  close(bonus.extra, nba.reduce((total, leg) => total * leg.odds, 1) * 0.1);
});

test('football gets its share of the ceiling, and legs under 1.20 add nothing', () => {
  const leg = (odds, chance, extra = {}) => ({ odds, chance, sportId: 'sr:sport:1', tournamentId: null, ...extra });
  const legs = Array.from({ length: 28 }, () => leg(1.25, 0.76));
  close(winBonus(legs, plan).rate, 0.72);
  const short = Array.from({ length: 22 }, () => leg(1.18, 0.82));
  const mixed = winBonus([...legs, ...short], plan);
  assert.equal(mixed.qualifying, 28);
  close(mixed.extra, 1.25 ** 28 * 0.72, 1e-6);
  const three = Array.from({ length: 3 }, () => leg(1.5, 0.5));
  close(winBonus(three, plan).rate, 0.03);
  close(winBonus([...three.slice(1), leg(1.5, 0.5, { tournamentId: 'sr:tournament:2112' })], plan).rate, 0.025);
  assert.equal(winBonus([leg(1.5, 0.6)], plan).rate, 0, 'a single has no bonus');
  assert.equal(winBonus(legs, null).extra, 0);
});

test('what ₦100 is worth falls with every leg', () => {
  const legs = (count) => Array.from({ length: count }, () => ({ odds: 1.25, chance: 0.776, sportId: 'sr:sport:1' }));
  close(slipWorth(legs(1)).worth, 97);
  close(slipWorth(legs(50)).worth, 100 * 0.97 ** 50, 1e-6);
  assert.equal(slipWorth([]).worth, 0);
});

const option = (game, odds, chance) => ({ eventId: `g${game}`, odds, chance, sportId: 'sr:sport:1' });

test('the search finds the likeliest slip for a payout, one pick a game', () => {
  // Every other game keeps 8%; games 1-3 keep 1%.
  const options = [
    ...[1, 2, 3].flatMap((game) => [option(game, 1.8, 0.55), option(game, 1.8, 0.5)]),
    ...[4, 5, 6, 7, 8].map((game) => option(game, 1.8, 0.51)),
  ];
  const slips = slipsForPayout(options, 5);
  const best = fewestGames(slips);
  assert.equal(best.legs, 3);
  assert.deepEqual(best.picks.map((pick) => pick.eventId).sort(), ['g1', 'g2', 'g3']);
  assert.ok(best.payout >= 5);
  for (const slip of slips) assert.equal(new Set(slip.picks.map((pick) => pick.eventId)).size, slip.legs);
  assert.deepEqual(slipsForPayout(options, 1e6), [], 'nothing reaches it, so nothing is offered');
  assert.equal(fewestGames([]), null);
});

test('the search agrees with trying every combination', () => {
  const options = Array.from({ length: 9 }, (_, i) =>
    option(i, 1.3 + i * 0.13, (0.93 + (i % 4) * 0.015) / (1.3 + i * 0.13)),
  );
  for (const payout of [3, 6, 12]) {
    let best = 0;
    for (let mask = 1; mask < 2 ** options.length; mask += 1) {
      const picks = options.filter((_, i) => mask & (2 ** i));
      const { payout: pays, chance } = slipWorth(picks);
      if (pays >= payout) best = Math.max(best, chance);
    }
    const found = Math.max(...slipsForPayout(options, payout).map((slip) => slip.chance));
    assert.ok(found <= best + 1e-12 && found >= best * 0.98, `${payout}: ${found} against ${best}`);
  }
});

test('the win bonus can be what gets a slip to the payout', () => {
  const options = [1, 2, 3].map((game) => option(game, 1.7, 0.56));
  assert.deepEqual(slipsForPayout(options, 5), []);
  const [slip] = slipsForPayout(options, 5, { plan });
  assert.ok(slip.odds < 5 && slip.payout >= 5);
});

const market = (id, specifier, outcomes) => ({
  id,
  specifier,
  desc: `Market ${id}`,
  status: 0,
  outcomes: outcomes.map(([outcomeId, odds, probability]) => ({
    id: outcomeId,
    odds,
    probability,
    isActive: 1,
    desc: outcomeId,
  })),
});
const match = (home, away, markets) => ({
  eventId: 'sr:match:1',
  homeTeamName: home,
  awayTeamName: away,
  estimateStartTime: 1,
  markets,
});

test('match prices read as plain picks, on the lower of two chances', () => {
  const raw = match('Lecce', 'Udinese', [
    market('1', null, [
      ['1', '2.00', '0.52'],
      ['2', '3.50', '0.27'],
      ['3', '4.20', '0.21'],
    ]),
    market('18', 'total=2.5', [
      ['12', '2.10', '0.46'],
      ['13', '1.70', '0.54'],
    ]),
    market('18', 'total=3.5', [
      ['12', '3.40', '0.28'],
      ['13', '1.30', '0.72'],
    ]),
    market('16', 'hcp=-1.5', [
      ['1714', '2.90', '0.33'],
      ['1715', '1.40', '0.67'],
    ]),
    market('60020', null, [
      ['74', '4.00', '0.22'],
      ['76', '1.22', '0.78'],
    ]),
  ]);
  const picks = Object.fromEntries(planOptions(raw).map((row) => [row.label, row]));
  assert.deepEqual(Object.keys(picks).sort(), [
    'Lecce to win',
    'No team to score 3 in a row',
    'Over 2.5 goals',
    'Udinese +1.5',
    'Under 3.5 goals',
  ]);
  close(picks['Lecce to win'].chance, 0.5 / (1 / 2 + 1 / 3.5 + 1 / 4.2));
  assert.equal(picks['Lecce to win'].sportySelection.outcomeId, '1');
});

test('closed markets and big-club streak picks are left out', () => {
  const streak = market('60020', null, [
    ['74', '4.00', '0.22'],
    ['76', '1.22', '0.78'],
  ]);
  assert.equal(planOptions(match('Arsenal', 'Ipswich Town', [streak])).length, 0);
  assert.equal(planOptions(match('Lecce', 'Udinese', [{ ...streak, status: 1 }])).length, 0);
  const suspended = { ...streak, outcomes: streak.outcomes.map((row) => ({ ...row, isActive: 0 })) };
  assert.equal(planOptions(match('Lecce', 'Udinese', [suspended])).length, 0);
});

test('shared matches between slips are listed, the most shared first', () => {
  const leg = (eventId, outcomeId) => ({
    eventId,
    event: eventId,
    kickoff: '2030-01-05T15:00:00Z',
    label: outcomeId,
    selection: { marketId: '1', specifier: null, outcomeId },
  });
  const found = slipOverlaps([
    { code: 'A', legs: [leg('m1', '1'), leg('m2', '1')] },
    { code: 'B', legs: [leg('m1', '3'), leg('m2', '1')] },
    { code: 'C', legs: [leg('m2', '1'), leg('m3', '1')] },
  ]);
  assert.deepEqual(
    found.map((row) => [row.eventId, row.samePick, row.slips.map((slip) => slip.code).join('')]),
    [
      ['m2', true, 'ABC'],
      ['m1', false, 'AB'],
    ],
  );
});
