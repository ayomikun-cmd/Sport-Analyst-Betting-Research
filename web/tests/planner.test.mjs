import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { forgetSportyLists, lagosDay } from '../worker.js';

test.beforeEach(forgetSportyLists);

const KICKOFF = Date.now() + 26 * 3_600_000;
const GAMES = 40;
const outcome = (id, odds, desc) => ({ id, odds, desc, isActive: 1, probability: String(0.96 / Number(odds)) });
const raw = (index, virtual = false) => ({
  eventId: `sr:match:${100 + index}`,
  homeTeamName: `Home ${index}`,
  awayTeamName: `Away ${index}`,
  estimateStartTime: KICKOFF,
  sport: {
    id: 'sr:sport:1',
    category: {
      name: 'Testland',
      tournament: {
        id: 'sr:tournament:9',
        name: index === 39 ? 'Women Cup' : index === 0 && virtual ? 'Virtual Cup' : 'Cup',
      },
    },
  },
  markets: [
    {
      id: '1',
      status: 0,
      desc: '1X2',
      outcomes: [
        outcome('1', '1.60', 'Home'),
        outcome('2', (3 + index / 100).toFixed(2), 'Draw'),
        outcome('3', '5.60', 'Away'),
      ],
    },
  ],
});

function mockSportyBet({ closed = [], virtual = false } = {}) {
  const original = globalThis.fetch;
  const seen = { minted: [] };
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      const events = Array.from({ length: GAMES }, (_, index) => raw(index, virtual));
      return Response.json({ data: { totalNum: GAMES, tournaments: [{ id: 'sr:tournament:9', events }] } });
    }
    if (url.pathname.endsWith('/eventResultList')) return Response.json({ data: { totalNum: 0, tournaments: [] } });
    if (url.pathname.endsWith('/orders/share')) {
      const { selections } = JSON.parse(init.body);
      seen.minted.push(selections);
      const bad = selections.filter((row) => closed.includes(row.eventId));
      if (bad.length) return Response.json({ bizCode: 10000, data: { unavailableOutcomes: bad } });
      return Response.json({ bizCode: 10000, data: { shareCode: 'MADE01', shareURL: 'x', ticket: { selections } } });
    }
    const share = url.pathname.match(/\/orders\/share\/(\w+)$/);
    if (share) {
      if (share[1] === 'GONE99') return Response.json({ bizCode: 19000, message: 'The code is invalid.' });
      const from = share[1] === 'SLIPB2' ? 1 : 0;
      const outcomes = [from, 2].map((index) => {
        const event = raw(index);
        return { ...event, markets: [{ ...event.markets[0], outcomes: [event.markets[0].outcomes[0]] }] };
      });
      const selections = outcomes.map((event) => ({ eventId: event.eventId, marketId: '1', outcomeId: '1' }));
      return Response.json({ bizCode: 10000, data: { shareCode: share[1], ticket: { selections }, outcomes } });
    }
    return new Response('{}', { status: 503 });
  };
  return { seen, restore: () => (globalThis.fetch = original) };
}

const post = async (path, body, origin = 'https://sa.test') => {
  const response = await worker.fetch(
    new Request(`https://sa.test${path}`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    {},
  );
  return { status: response.status, data: await response.json() };
};

test('a stake and a win become slips with honest numbers, one pick a game', async () => {
  const mock = mockSportyBet();
  try {
    const { status, data } = await post('/api/plan', { stake: 200, win: 2000 });
    assert.equal(status, 200, JSON.stringify(data));
    assert.equal(data.games, GAMES - 1, 'the women cup is left out, as in the builder');
    assert.equal(data.bonusRead, false);
    assert.equal(data.newsOnly, false);
    const [slip] = data.slips;
    assert.ok(slip.pays >= 2000);
    assert.ok(Math.abs(slip.pays - 200 * slip.payout) <= 2);
    assert.equal(new Set(slip.picks.map((pick) => pick.eventId)).size, slip.legs);
    const chance = slip.picks.reduce((total, pick) => total * (pick.fair / 100), 1);
    assert.ok(Math.abs(chance - slip.chance) / chance < 0.02);
    assert.ok(slip.picks.every((pick) => pick.news.checked === false && pick.news.reason));
  } finally {
    mock.restore();
  }
});

test('a plan refuses bad amounts, bad days and other sites', async () => {
  const mock = mockSportyBet();
  try {
    assert.equal((await post('/api/plan', { stake: 0, win: 10 })).status, 400);
    assert.equal((await post('/api/plan', { stake: 100, win: 100 })).status, 400);
    assert.equal((await post('/api/plan', { stake: 1, win: 1e7 })).status, 400);
    assert.equal(
      (await post('/api/plan', { stake: 100, win: 500, startDay: '2030-01-05', endDay: '2030-01-01' })).status,
      400,
    );
    assert.equal((await post('/api/plan', { stake: 100, win: 500 }, 'https://evil.test')).status, 403);
  } finally {
    mock.restore();
  }
});

test('booking a plan reads the code back, and refuses repeated games', async () => {
  const mock = mockSportyBet();
  try {
    const pick = (index) => ({ eventId: `sr:match:${100 + index}`, marketId: '1', specifier: null, outcomeId: '1' });
    const made = await post('/api/plan/code', { stake: 100, selections: [pick(0), pick(2)] });
    assert.equal(made.status, 200, JSON.stringify(made.data));
    assert.equal(made.data.bookingCode.code, 'MADE01');
    assert.equal(made.data.slip.odds, 2.56);
    assert.equal((await post('/api/plan/code', { selections: [pick(0), pick(0)] })).status, 400);
    assert.equal(
      (await post('/api/plan/code', { selections: [{ eventId: 'x', marketId: '1', outcomeId: '1' }] })).status,
      400,
    );
    assert.equal(mock.seen.minted.length, 1);
  } finally {
    mock.restore();
  }
});

test('open slips are checked together, with shared matches and dead codes named', async () => {
  const mock = mockSportyBet();
  try {
    const { status, data } = await post('/api/slips/check', { codes: ['slipa1', 'SLIPB2', 'GONE99'] });
    assert.equal(status, 200, JSON.stringify(data));
    assert.deepEqual(
      data.slips.map((slip) => slip.status || 'error'),
      ['waiting', 'waiting', 'error'],
    );
    assert.deepEqual(
      data.overlaps.map((row) => [row.eventId, row.samePick]),
      [['sr:match:102', true]],
    );
    assert.ok(data.slips[0].legs.every((leg) => leg.open && leg.price === 1.6));
    assert.equal((await post('/api/slips/check', { codes: [] })).status, 400);
  } finally {
    mock.restore();
  }
});

test('"best 5 likely teams to draw" books the five likeliest draws, replacing a closed one', async () => {
  const mock = mockSportyBet({ closed: ['sr:match:101'] });
  try {
    const { status, data } = await post('/api/ask', {
      question: `give me the best 5 likely teams to draw from ${lagosDay()} to ${lagosDay(KICKOFF)}`,
    });
    assert.equal(status, 200, JSON.stringify(data));
    const { build } = data;
    assert.equal(build.marketPreference, 'draw');
    assert.equal(build.picks.length, 5);
    assert.ok(build.picks.every((pick) => pick.pick === 'Draw' && pick.why.length));
    assert.ok(build.picks.every((pick) => Date.parse(pick.oddsUpdated) > 0));
    // Shorter price, likelier draw: games 0-5 without the closed 1.
    assert.deepEqual(
      build.picks.map((pick) => pick.eventId).sort(),
      [0, 2, 3, 4, 5].map((n) => `sporty:sr:match:${100 + n}`),
    );
    assert.equal(build.bookingCode.code, 'MADE01');
    assert.match(build.bookingCodeMessage, /closed 1 pick/);
    assert.match(data.answer, /likeliest to draw/);
  } finally {
    mock.restore();
  }
});

test('computer-played games are never planned or picked to draw', async () => {
  const mock = mockSportyBet({ virtual: true });
  const later = lagosDay(KICKOFF + 86_400_000);
  try {
    const draws = await post('/api/ask', {
      question: `give me the best 5 likely teams to draw from ${lagosDay()} to ${later}`,
    });
    // Game 0 is the likeliest draw on the list, and virtual here.
    assert.deepEqual(
      draws.data.build.picks.map((pick) => pick.eventId).sort(),
      [1, 2, 3, 4, 5].map((n) => `sporty:sr:match:${100 + n}`),
    );
    const plan = await post('/api/plan', { stake: 100, win: 50_000, startDay: lagosDay(), endDay: later });
    assert.equal(plan.status, 200, JSON.stringify(plan.data));
    assert.equal(plan.data.games, 38);
  } finally {
    mock.restore();
  }
});
