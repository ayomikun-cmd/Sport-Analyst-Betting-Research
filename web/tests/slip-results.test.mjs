import test from 'node:test';
import assert from 'node:assert/strict';
import { ENOUGH_PICKS, addKinds, countPicks, kindLessons, kindRows, sharedGames, slipScore } from '../slip-results.js';
import { createMemoryStore, createTipsterService } from '../tipsters.js';
import { settleShareEvents } from '../worker.js';
import { scoreEdits, swapOptions } from '../edit.js';
import { killersText, scoreText, worthText } from '../public/slip-view.js';
import { lastGame } from '../public/slips-state.js';

const leg = (eventId, result, extra = {}) => ({
  eventId,
  event: `${eventId} vs Away`,
  market: 'Over/Under',
  selection: 'Over 1.5',
  marketId: '18',
  result,
  ...extra,
});

test('a score names the games that lost it, and the last game when all others won', () => {
  const lost = slipScore({
    status: 'lost',
    legs: [leg('a', 'won'), leg('b', 'lost', { score: '0:1' }), leg('c', 'pending')],
  });
  assert.deepEqual([lost.right, lost.wrong, lost.left, lost.last], [1, 1, 1, null]);
  assert.equal(killersText(lost), 'Lost by b vs Away (Over/Under: Over 1.5, ended 0:1).');
  assert.equal(scoreText(lost), '1 of 3 right, 1 wrong, 1 to come');
  const near = slipScore({
    status: 'open',
    legs: [leg('a', 'won'), leg('b', 'void'), leg('c', 'pending', { kickoff: 'k' })],
  });
  assert.equal(near.last.event, 'c vs Away');
  assert.equal(slipScore({ status: 'open', legs: [leg('a', 'pending')] }).last, null);
  assert.equal(killersText(slipScore({ status: 'won', legs: [leg('a', 'won')] })), '');
});

test('a pick on several codes is counted once, and money only with a known price', () => {
  const first = countPicks(null, [leg('a', 'won'), leg('b', 'lost'), leg('c', 'void')], [1.5, 2, 1.8]);
  assert.deepEqual(first.kinds.goals, { won: 1, lost: 1, priced: 2, returned: 1.5 });
  const second = countPicks(first, [leg('a', 'won'), leg('d', 'won', { marketId: '1' })], [1.5, 1]);
  assert.deepEqual(second.kinds.goals, first.kinds.goals);
  assert.deepEqual(second.kinds.result, { won: 1, lost: 0, priced: 0, returned: 0 });
  const both = addKinds([first, second, null]);
  assert.equal(both.goals.won, 2);
  const rows = kindRows(second.kinds);
  assert.deepEqual([rows[0].family, rows[0].per100, rows[0].enough, rows[1].per100], ['goals', 75, false, null]);
});

test('kinds of bet lean a swap only with enough picks, and only a little', () => {
  const row = (returned, priced = ENOUGH_PICKS * 10) => ({ won: 1, lost: 1, priced, returned });
  assert.deepEqual(kindLessons({ goals: row(100, 100), result: row(50, 100) }), {});
  const lessons = kindLessons({ goals: row(2900), result: row(1500) });
  assert.deepEqual(lessons, { goals: 0.02, result: -0.02 });

  const market = (id, desc, odds) => ({
    id,
    desc,
    specifier: null,
    active: true,
    outcomes: odds.map((price, index) => ({ id: String(index + 1), desc: `o${index + 1}`, odds: price })),
  });
  const tree = [market('29', 'GG/NG', [1.9, 1.93]), market('219', 'Winner', [1.92, 1.92])];
  const start = { family: 'other', price: 1.92, fair: 0.45, value: 0.9 };
  const game = { eventId: 'e', home: 'A', away: 'B' };
  const plain = swapOptions(game, start, tree)[0].family;
  const other = plain === 'btts' ? 'result' : 'btts';
  assert.equal(swapOptions(game, start, tree, { lessons: { [other]: 0.02 } })[0].family, other);
});

test('games shared by two punters are found, not ones on two codes of the same punter', () => {
  const now = Date.parse('2026-12-29T10:00:00Z');
  const pick = (id, name = 'Home', kickoff = '2026-12-29T18:00:00Z') => ({
    id,
    event: id,
    kickoff,
    market: '1X2',
    pick: name,
  });
  const games = sharedGames(
    [
      { source: 'x', code: 'X1', picks: [pick('a'), pick('b'), pick('old', 'Home', '2026-12-29T08:00:00Z')] },
      { source: 'x', code: 'X2', picks: [pick('a'), pick('b')] },
      { source: 'y', code: 'Y1', picks: [pick('a', 'Away'), pick('old', 'Home', '2026-12-29T08:00:00Z')] },
    ],
    now,
  );
  assert.deepEqual(
    games.map((game) => [game.id, game.picks.map((row) => row.code)]),
    [['a', ['X1', 'Y1']]],
  );
});

const HOUR = 3_600_000;
const event = (id, start, { won = null } = {}) => ({
  eventId: id,
  homeTeamName: id,
  awayTeamName: 'Away',
  estimateStartTime: start,
  matchStatus: won === null ? 'Not start' : 'Ended',
  markets: [
    {
      id: '18',
      specifier: 'total=1.5',
      desc: 'Over/Under',
      status: won === null ? 0 : 3,
      outcomes: [{ id: '12', desc: 'Over 1.5', odds: '1.5', ...(won === null ? {} : { isWinning: won ? 1 : 0 }) }],
    },
  ],
});

test('a lost slip is read on until its last game, then its picks are counted once', async () => {
  const clock = { now: Date.parse('2026-12-29T10:00:00Z') };
  const start = clock.now + HOUR;
  let events = [event('a', start), event('b', start + 24 * HOUR)];
  const service = createTipsterService({
    store: createMemoryStore(),
    now: () => clock.now,
    settle: settleShareEvents,
    fetchShare: async () => ({ outcomes: events, ticket: { selections: [] } }),
    fetchText: async () => '',
    fetchJson: async () => ({}),
  });
  const track = () =>
    service.track({
      channel: 'somebody',
      name: 'Somebody',
      codes: [{ code: 'AAA111', postedAt: new Date(start - HOUR).toISOString() }],
    });
  await track();
  clock.now = start + 3 * HOUR;
  events = [event('a', start, { won: false }), event('b', start + 24 * HOUR)];
  const half = (await track()).results.AAA111;
  assert.equal(half.status, 'lost');
  assert.deepEqual([half.score.wrong, half.score.left], [1, 1]);
  assert.equal((await service.overview()).kinds.length, 0);

  clock.now = start + 30 * HOUR;
  events = [event('a', start, { won: false }), event('b', start + 24 * HOUR, { won: true })];
  await track();
  clock.now += 5 * HOUR;
  await track();
  const seen = await service.overview();
  assert.deepEqual([seen.finished, seen.lostByOne], [1, 1]);
  assert.deepEqual([seen.kinds[0].picks, seen.kinds[0].won, seen.kinds[0].per100], [2, 1, 75]);
});

test('the edit score compares every pick, once each, and the games left out', () => {
  const pick = (id, price) => ({
    selection: { eventId: id },
    market: 'm',
    pick: 'p',
    family: 'goals',
    price,
    fair: 0.6,
  });
  const kept = {
    before: pick('a', 1.5),
    after: pick('a', 1.5),
    swapped: false,
    beforeResult: 'won',
    afterResult: 'won',
  };
  const cut = { before: pick('b', 2), after: null, swapped: false, beforeResult: 'lost', afterResult: null };
  const entry = (id) => ({ id, legs: [kept, cut], settledAt: 'x' });
  const { picks } = scoreEdits([entry('1'), entry('2')]);
  assert.deepEqual([picks.before.won, picks.before.lost, picks.before.per100], [1, 1, 75]);
  assert.deepEqual([picks.after.won, picks.after.lost, picks.after.per100], [1, 0, 150]);
  assert.deepEqual([picks.cut.won, picks.cut.lost], [0, 1]);
});

test('worth is said in plain money, and one game left is found on a saved slip', () => {
  assert.equal(worthText(55.6), '₦100 on it is worth about ₦56');
  assert.equal(worthText(null), '');
  const slip = (results) => ({ legs: results.map((result) => ({ result })) });
  assert.ok(lastGame(slip(['won', 'void', 'pending'])));
  assert.equal(lastGame(slip(['lost', 'pending'])), null);
  assert.equal(lastGame(slip(['pending', 'pending'])), null);
});
