import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedger, settleFromScore } from '../ledger.js';
import { pickStatus } from '../live.js';
import { goalOrderFromEspn, streakHappened } from '../streak.js';
import { createMemoryStore } from '../tipsters.js';
import { goalOrderFor } from '../worker.js';

const leg = (marketId, outcomeId = '76') => ({ eventId: 'sr:match:1', marketId, specifier: null, outcomeId });

test('a streak settles from the score alone when the order cannot matter', () => {
  assert.equal(settleFromScore(leg('60020'), { home: 2, away: 2 }), 'won', 'nobody scored three');
  assert.equal(settleFromScore(leg('60020'), { home: 3, away: 0 }), 'lost', 'three with no reply is a run');
  assert.equal(settleFromScore(leg('60020', '74'), { home: 0, away: 4 }), 'won');
  assert.equal(settleFromScore(leg('60020'), { home: 5, away: 1 }), 'lost', 'one goal cannot split five');
  assert.equal(settleFromScore(leg('60021'), { home: 1, away: 5 }), 'won', 'only the home side counts');
  assert.equal(settleFromScore(leg('60022'), { home: 1, away: 5 }), 'lost');
});

test('the goal order decides the rest, and a wrong order is never used', () => {
  assert.equal(settleFromScore(leg('60020'), { home: 3, away: 1 }), null);
  assert.equal(settleFromScore(leg('60020'), { home: 3, away: 1, goals: 'HHAH' }), 'won');
  assert.equal(settleFromScore(leg('60020'), { home: 3, away: 1, goals: 'AHHH' }), 'lost');
  assert.equal(settleFromScore(leg('60020'), { home: 3, away: 1, goals: 'HHH' }), null, 'a goal is missing');
  assert.equal(streakHappened('60020', { home: 4, away: 3, goals: 'HHAAAHH' }), true, 'the away side had the run');
  assert.equal(streakHappened('60021', { home: 4, away: 3, goals: 'HHAAAHH' }), false);
  assert.equal(streakHappened('18', { home: 4, away: 3 }), null);
});

const espnGame = (home, away, goals, extra = {}) => ({
  date: '2030-01-05T15:00Z',
  competitions: [
    {
      date: '2030-01-05T15:00Z',
      competitors: [
        {
          homeAway: 'home',
          score: String(goals.filter((g) => g[0] === 'H').length),
          team: { id: '1', displayName: home },
        },
        {
          homeAway: 'away',
          score: String(goals.filter((g) => g[0] === 'A').length),
          team: { id: '2', displayName: away },
        },
      ],
      details: [
        { scoringPlay: false, team: { id: '1' }, clock: { value: 60 } },
        ...goals.map(([side, value]) => ({
          scoringPlay: true,
          team: { id: side === 'H' ? '1' : '2' },
          clock: { value },
        })),
      ],
      ...extra,
    },
  ],
});

test('ESPN goals read in order, without extra time or shootouts', () => {
  assert.equal(
    goalOrderFromEspn(
      espnGame('A', 'B', [
        ['H', 100],
        ['A', 200],
        ['H', 5400],
      ]),
    ),
    'HAH',
  );
  assert.equal(
    goalOrderFromEspn(
      espnGame('A', 'B', [
        ['H', 100],
        ['A', 200],
        ['H', 6600],
      ]),
    ),
    'HA',
  );
  const short = espnGame('A', 'B', [['H', 100]]);
  short.competitions[0].competitors[1].score = '2';
  assert.equal(goalOrderFromEspn(short), null, 'goals that do not add up are not trusted');
});

test('the goal order is taken only from the one match that fits', async () => {
  const originalFetch = globalThis.fetch;
  const fixture = { home: 'Wrexham', away: 'Burnley', kickoff: '2030-01-05T15:00:00.000Z' };
  const goals = [
    ['H', 100],
    ['H', 200],
    ['A', 300],
    ['H', 400],
  ];
  let events = [espnGame('Wrexham AFC', 'Burnley', goals), espnGame('Leeds United', 'Fulham', goals)];
  globalThis.fetch = async () => new Response(JSON.stringify({ events }));
  try {
    assert.equal(await goalOrderFor(fixture, { home: 3, away: 1 }), 'HHAH');
    assert.equal(await goalOrderFor(fixture, { home: 2, away: 1 }), null, 'the score disagrees');
    events = [events[0], espnGame('Wrexham Women', 'Burnley Women', goals)];
    const later = { ...fixture, kickoff: '2030-02-05T15:00:00.000Z' };
    events.forEach((event) => (event.competitions[0].date = '2030-02-05T15:00Z'));
    assert.equal(await goalOrderFor(later, { home: 3, away: 1 }), null, 'two matches fit');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the track record fetches a goal order once, and only when it is needed', async () => {
  let clock = Date.UTC(2030, 0, 5, 9);
  const asked = [];
  const pick = (id) => ({
    kickoff: '2030-01-05T15:00:00.000Z',
    market: 'Any Team To Score 3 Goals In A Row',
    pick: 'No',
    price: 1.2,
    fair: 80,
    sportySelection: { ...leg('60020'), eventId: `sr:match:${id}` },
  });
  const ledger = createLedger({
    store: createMemoryStore(),
    now: () => clock,
    fetchResults: async () => [
      { eventId: 'sr:match:1', matchStatus: 'Ended', gameScore: ['2:0', '1:1'] },
      { eventId: 'sr:match:2', matchStatus: 'Ended', gameScore: ['1:0', '1:1'] },
    ],
    fetchGoals: async (fixture, score) => {
      asked.push([fixture.eventId, score.home, score.away]);
      return 'HHAH';
    },
  });
  await ledger.record({ code: 'ROW123', picks: [pick(1), pick(2)], candidates: [], fixtures: [], target: 1.4 });
  clock = Date.UTC(2030, 0, 5, 21);
  await ledger.settle();
  await ledger.settle();
  assert.deepEqual(asked, [['sr:match:1', 3, 1]]);
  assert.deepEqual(
    (await ledger.rows()).map((row) => row.result),
    ['won', 'won'],
  );
  assert.equal((await ledger.report()).slips.won, 1);
});

test('the live tracker follows a streak pick and calls it lost as soon as the run happens', () => {
  const at = (status, regulation) => pickStatus({ selection: leg('60020') }, { status, regulation });
  assert.equal(at('live', { home: 1, away: 1 }).status, 'winning');
  assert.deepEqual(at('live', { home: 3, away: 0 }), {
    status: 'lost',
    final: true,
    early: true,
    detail: '3 in a row scored',
  });
  assert.equal(at('live', { home: 3, away: 1, goals: 'HAHH' }).status, 'winning');
  assert.equal(at('ended', { home: 3, away: 1, goals: 'HAHH' }).status, 'won');
  assert.equal(at('ended', { home: 3, away: 1 }).status, 'unknown', 'no goal order, no guess');
});
