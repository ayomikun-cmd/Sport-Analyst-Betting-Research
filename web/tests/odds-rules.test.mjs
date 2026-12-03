import test from 'node:test';
import assert from 'node:assert/strict';
import { ODDS_RULES, chooseMarket, oddsCandidates } from '../worker.js';

/** One priced option, with only the fields the rules read. */
function option(overrides = {}) {
  return {
    eventId: 'sr:match:1',
    event: 'A v B',
    family: 'result',
    side: 'home',
    subject: 'match',
    line: null,
    period: 'full',
    marketId: '1',
    market: '1X2',
    outcomeId: '1',
    specifier: '',
    pick: 'Home',
    price: 1.7,
    fair: 0.58,
    ...overrides,
  };
}

const corners = (overrides = {}) =>
  option({
    family: 'corners',
    side: 'over',
    line: 9.5,
    marketId: '5',
    outcomeId: 'c1',
    market: 'Total Corners',
    specifier: 'total=9.5',
    pick: 'Over 9.5',
    price: 1.75,
    fair: 0.58,
    ...overrides,
  });

test('a 58% pick with a 12-point gap is sure, so corners are not considered', () => {
  const decision = chooseMarket([
    option({ fair: 0.58, price: 1.7 }),
    option({ side: 'draw', outcomeId: '2', fair: 0.46, price: 2.1 }),
  ]);
  assert.equal(decision.isSure, true);
  assert.equal(decision.path, 'straight');
  assert.equal(decision.trigger, 'clear_favourite');
  assert.equal(decision.corners.evaluated, false);
  assert.equal(decision.pick.family, 'result');
});

test('57% fair is not sure even with a huge gap', () => {
  const decision = chooseMarket([
    option({ fair: 0.57, price: 1.75 }),
    option({ side: 'draw', outcomeId: '2', fair: 0.2, price: 5 }),
  ]);
  assert.equal(decision.isSure, false);
  assert.equal(decision.trigger, 'no_clear_favourite');
  assert.equal(decision.corners.evaluated, true);
});

test('11 points of separation is not sure even at 62% fair', () => {
  const decision = chooseMarket([
    option({ fair: 0.62, price: 1.6 }),
    option({ side: 'draw', outcomeId: '2', fair: 0.51, price: 1.95 }),
  ]);
  assert.equal(decision.isSure, false);
  assert.equal(decision.trigger, 'no_clear_favourite');
});

test('corners take the fallback when they beat the best straight pick by exactly three points', () => {
  const decision = chooseMarket(
    [
      option({
        family: 'totals',
        side: 'over',
        line: 2.5,
        marketId: '18',
        outcomeId: 'o',
        pick: 'Over 2.5',
        fair: 0.55,
        price: 1.8,
      }),
      corners({ fair: 0.58 }),
    ],
    { cornerEvidence: { impliedTotal: 10.4 } },
  );
  assert.equal(decision.path, 'corners');
  assert.equal(decision.trigger, 'corners_fallback');
  assert.equal(decision.corners.accepted, true);
  assert.equal(decision.corners.impliedTotal, 10.4);
  assert.equal(decision.pick.family, 'corners');
  assert.match(decision.reason, /58%/);
});

test('corners are rejected at two points of advantage and the straight pick stands', () => {
  const decision = chooseMarket(
    [
      option({ family: 'totals', side: 'over', line: 2.5, marketId: '18', outcomeId: 'o', fair: 0.55, price: 1.8 }),
      corners({ fair: 0.57 }),
    ],
    { cornerEvidence: { impliedTotal: 10.4 } },
  );
  assert.equal(decision.path, 'straight');
  assert.equal(decision.corners.accepted, false);
  assert.equal(decision.corners.rejected, 'no_advantage');
  assert.equal(decision.pick.family, 'totals');
});

test('a corner line far from the researched total is not offered', () => {
  const decision = chooseMarket([option({ fair: 0.5 }), corners({ line: 9.5, fair: 0.59 })], {
    cornerEvidence: { impliedTotal: 12.5 },
  });
  assert.equal(decision.corners.rejected, 'line_off_evidence');
  assert.equal(decision.path, 'straight');
});

test('corners without research evidence are rejected rather than guessed', () => {
  const decision = chooseMarket([option({ fair: 0.5 }), corners({ fair: 0.59 })]);
  assert.equal(decision.corners.rejected, 'no_corner_evidence');
});

test('no priced corner total keeps the straight pick and says so', () => {
  const decision = chooseMarket([option({ fair: 0.5, price: 1.95 })]);
  assert.equal(decision.path, 'straight');
  assert.equal(decision.corners.evaluated, true);
  assert.equal(decision.corners.rejected, 'no_priced_corner_total');
  assert.equal(decision.pick.family, 'result');
});

test('without a usable straight market the fixture is undecidable, not cornered by default', () => {
  const decision = chooseMarket([corners({ fair: 0.55 })], { cornerEvidence: { impliedTotal: 10 } });
  assert.equal(decision.path, 'undecidable');
  assert.equal(decision.trigger, 'no_market');
  assert.equal(decision.pick, null);
  assert.equal(decision.corners.evaluated, false);
});

test('candidate generation prices result, half-step goals and corners, and skips unusable lines', () => {
  const tree = [
    {
      id: '1',
      desc: '1X2',
      specifier: '',
      outcomes: [
        { id: '1', desc: 'Home', odds: '2.10' },
        { id: '2', desc: 'Draw', odds: '3.40' },
        { id: '3', desc: 'Away', odds: '3.10' },
      ],
    },
    {
      id: '18',
      desc: 'Over/Under 2.5',
      specifier: 'total=2.5',
      outcomes: [
        { id: 'o', desc: 'Over 2.5', odds: '1.85' },
        { id: 'u', desc: 'Under 2.5', odds: '1.95' },
      ],
    },
    {
      id: '18b',
      desc: 'Over/Under 3',
      specifier: 'total=3',
      outcomes: [
        { id: 'o3', desc: 'Over 3', odds: '2.4' },
        { id: 'u3', desc: 'Under 3', odds: '1.55' },
      ],
    },
    {
      id: '18c',
      desc: 'Over/Under 4.5',
      specifier: 'total=4.5',
      outcomes: [
        { id: 'o45', desc: 'Over 4.5', odds: '6.5' },
        { id: 'u45', desc: 'Under 4.5', odds: '1.1' },
      ],
    },
    {
      id: '900042',
      desc: '1st Half - Over/Under',
      specifier: 'total=1.5',
      outcomes: [
        { id: 'h1', desc: 'Over 1.5', odds: '2.3' },
        { id: 'h2', desc: 'Under 1.5', odds: '1.6' },
      ],
    },
    {
      id: '5',
      desc: 'Total Corners',
      specifier: 'total=9.5',
      outcomes: [
        { id: 'c1', desc: 'Over 9.5', odds: '1.9' },
        { id: 'c2', desc: 'Under 9.5', odds: '1.9' },
      ],
    },
  ];

  const rows = oddsCandidates({ id: 'sr:match:1', name: 'A v B' }, tree);
  const families = rows.map((row) => row.family);
  assert.ok(families.includes('result'));
  assert.ok(families.includes('totals'));
  assert.ok(families.includes('corners'));

  const lines = [...new Set(rows.filter((row) => row.family === 'totals').map((row) => row.line))];
  assert.deepEqual(lines, [2.5], 'whole lines, 4.5+ lines and half-time markets are excluded');
  assert.ok(
    rows.every((row) => row.period === 'full'),
    'no half or interval market reaches the odds path',
  );

  const corner = rows.find((row) => row.family === 'corners');
  assert.equal(corner.line, 9.5);
  assert.equal(corner.period, 'full');
  assert.ok(corner.fair > 0.4 && corner.fair < 0.6, 'corner price is de-vigged');

  const result = rows.filter((row) => row.family === 'result');
  assert.equal(result.length, 3);
  assert.ok(Math.abs(result.reduce((sum, row) => sum + row.fair, 0) - 1) < 1e-6, '1X2 fairs sum to one');
});

test('the published thresholds are the ones the rules use', () => {
  assert.equal(ODDS_RULES.SURE_MIN_FAIR, 0.58);
  assert.equal(ODDS_RULES.SURE_MIN_GAP, 0.12);
  assert.equal(ODDS_RULES.CORNERS_MIN_ADVANTAGE, 0.03);
  assert.equal(ODDS_RULES.CORNERS_LINE_TOLERANCE, 1.5);
  assert.equal(ODDS_RULES.CORNERS_MIN_FAIR, 0.42);
  assert.equal(ODDS_RULES.CORNERS_MAX_FAIR, 0.6);
});
