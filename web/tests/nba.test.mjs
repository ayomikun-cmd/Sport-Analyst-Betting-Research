import test from 'node:test';
import assert from 'node:assert/strict';
import { findNbaGame, nbaOptions, readNbaGames, readNbaInjuries } from '../nba.js';
import { LEARNING, resultAdjustments } from '../ledger.js';

const espn = {
  events: [
    {
      date: '2030-01-05T00:30Z',
      status: { type: { state: 'pre' } },
      competitions: [
        {
          competitors: [
            { homeAway: 'home', team: { displayName: 'Los Angeles Clippers' } },
            { homeAway: 'away', team: { displayName: 'Portland Trail Blazers' } },
          ],
          odds: [
            {
              provider: { displayName: 'DraftKings' },
              spread: -4.5,
              moneyline: { home: { close: { odds: '-190' } }, away: { close: { odds: '+160' } } },
            },
          ],
        },
      ],
    },
  ],
};
const [game] = readNbaGames(espn);
const two = (id, specifier, [a, b], prices, stated) => ({
  id,
  specifier,
  status: 0,
  outcomes: [
    { id: a, odds: prices[0], probability: stated[0], isActive: 1 },
    { id: b, odds: prices[1], probability: stated[1], isActive: 1 },
  ],
});
const raw = (markets) => ({
  eventId: 'sr:match:7',
  homeTeamName: 'LA Clippers',
  awayTeamName: 'Portland Trail Blazers',
  markets,
});

test("ESPN's line reads as a fair chance and a home spread", () => {
  const home = 190 / 290;
  const away = 100 / 260;
  assert.ok(Math.abs(game.second.homeChance - home / (home + away)) < 1e-9);
  assert.equal(game.second.spread, -4.5);
  assert.equal(
    findNbaGame([game], { home: 'LA Clippers', away: 'Portland Trail Blazers', start: '2030-01-05T00:30:00Z' }),
    game,
  );
  assert.equal(
    findNbaGame([game], { home: 'LA Lakers', away: 'Portland Trail Blazers', start: '2030-01-05T00:30:00Z' }),
    null,
  );
});

test('a pick takes the lowest of three chances, and fails when the books disagree', () => {
  const winner = two('219', null, ['4', '5'], ['1.52', '2.60'], ['0.64', '0.36']);
  const [pick] = nbaOptions(raw([winner]), game.second);
  assert.equal(pick.pick, 'LA Clippers to win');
  assert.ok(Math.abs(pick.chance - Math.min(1 / 1.52 / (1 / 1.52 + 1 / 2.6), 0.64, game.second.homeChance)) < 1e-9);
  assert.deepEqual(nbaOptions(raw([winner]), { ...game.second, homeChance: 0.5 }), []);
});

test('handicaps use half points and compare with the second spread', () => {
  const line = two('223', 'hcp=1.5', ['1714', '1715'], ['1.38', '3.00'], ['0.68', '0.32']);
  const whole = two('223', 'hcp=2', ['1714', '1715'], ['1.38', '3.00'], ['0.68', '0.32']);
  const picks = nbaOptions(raw([line, whole]), game.second);
  assert.deepEqual(
    picks.map((row) => row.pick),
    ['LA Clippers +1.5'],
  );
  // Six points better than the line, with margins spread 13 points around it.
  assert.ok(Math.abs(picks[0].secondChance - 0.6778) < 0.001);
  const away = nbaOptions(
    raw([two('223', 'hcp=-10.5', ['1714', '1715'], ['2.90', '1.42'], ['0.33', '0.67'])]),
    game.second,
  );
  assert.deepEqual(
    away.map((row) => row.pick),
    ['Portland Trail Blazers +10.5'],
  );
});

test('injuries are found by club nickname', () => {
  const injuries = readNbaInjuries({
    injuries: [{ displayName: 'LA Clippers', injuries: [{ status: 'Out', athlete: { displayName: 'A Player' } }] }],
  });
  assert.equal(injuries('Los Angeles Clippers')[0].status, 'out');
  assert.deepEqual(injuries('Utah Jazz'), []);
});

const settled = (count, wins, { market = 'Over/Under', legsPerMatch = 1 } = {}) =>
  Array.from({ length: count * legsPerMatch }, (_, index) => ({
    market,
    fair: 0.7,
    result: Math.floor(index / legsPerMatch) < wins ? 'won' : 'lost',
    selection: { eventId: `m${Math.floor(index / legsPerMatch)}` },
  }));

test('results move the order only with enough matches and a clear gap', () => {
  assert.equal(resultAdjustments(settled(99, 40))[0].points, 0, 'too few matches');
  assert.equal(resultAdjustments(settled(150, 100))[0].points, 0, 'a gap luck explains');
  const [bad] = resultAdjustments(settled(200, 100));
  assert.ok(bad.points < 0 && bad.points >= -LEARNING.maxPoints);
  const [good] = resultAdjustments(settled(200, 175));
  assert.ok(good.points > 0);
});

test('many options on one match count as one match', () => {
  const [row] = resultAdjustments(settled(50, 10, { legsPerMatch: 4 }));
  assert.equal(row.matches, 50);
  assert.equal(row.points, 0);
});
