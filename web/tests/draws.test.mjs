import test from 'node:test';
import assert from 'node:assert/strict';
import { drawOption, drawReasons, formBook, parseDrawAsk, rankDraws, resultRows } from '../draws.js';

const LEAGUE = 'Egypt · Premier League';
const match = (id, [home, draw, away], { probability = '0.33', status = 0, isActive = 1 } = {}) => ({
  eventId: `sr:match:${id}`,
  homeTeamName: `Home ${id}`,
  awayTeamName: `Away ${id}`,
  estimateStartTime: Date.parse('2030-01-05T15:00:00Z'),
  markets: [
    {
      id: '1',
      status,
      outcomes: [
        { id: '1', odds: home, probability: '0.4', isActive: 1 },
        { id: '2', odds: draw, probability, isActive },
        { id: '3', odds: away, probability: '0.27', isActive: 1 },
      ],
    },
    {
      id: '18',
      specifier: 'total=2.5',
      status: 0,
      outcomes: [
        { id: '12', odds: '3.00', isActive: 1 },
        { id: '13', odds: '1.36', isActive: 1 },
      ],
    },
  ],
});

test('a draw carries the lower of the two chances, with the cut taken out', () => {
  const option = drawOption(match(1, ['2.50', '2.85', '3.10']), LEAGUE);
  const fair = 1 / 2.85 / (1 / 2.5 + 1 / 2.85 + 1 / 3.1);
  assert.ok(Math.abs(option.chance - Math.min(fair, 0.33)) < 1e-9);
  assert.equal(drawOption(match(1, ['2.50', '2.85', '3.10'], { probability: '0.29' }), LEAGUE).chance, 0.29);
  assert.ok(option.under25 > 0.65);
});

test('a closed, suspended or oddly short draw is left out', () => {
  assert.equal(drawOption(match(1, ['2.5', '2.85', '3.1'], { status: 1 }), LEAGUE), null);
  assert.equal(drawOption(match(1, ['2.5', '2.85', '3.1'], { isActive: 0 }), LEAGUE), null);
  assert.equal(drawOption(match(1, ['4.5', '1.60', '5.0']), LEAGUE), null);
});

test('recent draws never change the order', () => {
  const close = drawOption(match(1, ['2.6', '2.80', '3.0']), LEAGUE);
  const open = drawOption(match(2, ['1.5', '4.20', '6.5'], { probability: '0.22' }), LEAGUE);
  assert.deepEqual(
    rankDraws([open, close]).map((row) => row.eventId),
    ['sr:match:1', 'sr:match:2'],
  );
});

const ended = (home, away, setScore, matchStatus = 'Ended') => ({
  homeTeamName: home,
  awayTeamName: away,
  setScore,
  matchStatus,
  sport: { category: { name: 'Egypt', tournament: { name: 'Premier League' } } },
});

test('form reads finished matches only, within the same country', () => {
  const rows = resultRows([
    ended('Home 1', 'Other', '1:1'),
    ended('Other', 'Home 1', '0:2'),
    ended('Home 1', 'Third', '1:1', 'AP'),
    ended('Home 1', 'Fourth', ''),
  ]);
  assert.equal(rows.length, 2);
  const book = formBook([rows]);
  assert.deepEqual(book.team(LEAGUE, 'Home 1'), { games: 2, draws: 1, goals: 2 });
  assert.equal(book.team('Ghana · Premier League', 'Home 1').games, 0);
  const reasons = drawReasons(drawOption(match(1, ['2.6', '2.80', '3.0']), LEAGUE), book);
  assert.match(reasons[0], /^Evenly matched/);
  assert.ok(reasons.some((line) => line === 'Home 1: 1 of last 2 drawn, 2.0 goals a game'));
  assert.ok(!reasons.some((line) => line.startsWith('League')), 'two games say nothing about a league');
});

test('requests for draws are told apart from other bets', () => {
  assert.deepEqual(parseDrawAsk('give me the best 5 likely teams to draw today'), { legs: 5 });
  assert.deepEqual(parseDrawAsk('best 6 draw games this weekend'), { legs: 6 });
  assert.deepEqual(parseDrawAsk('8 FT X for tomorrow'), { legs: 8 });
  assert.deepEqual(parseDrawAsk('build a 100 odds slip of draws'), { legs: null });
  assert.deepEqual(parseDrawAsk('find me games that will end in a draw'), { legs: null });
  for (const other of [
    'build 5 odds draw no bet slip',
    'is Arsenal v Chelsea likely to draw',
    'when is the cup draw',
    'home or draw 5 odds',
    'build 20 odds',
  ])
    assert.equal(parseDrawAsk(other), null, other);
});
