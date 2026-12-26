import test from 'node:test';
import assert from 'node:assert/strict';
import { lagosDay } from '../worker.js';

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

const resultMarket = [
  {
    id: '1',
    desc: 'Match Result',
    outcomes: [
      { id: '1', desc: 'Home', odds: '1.50' },
      { id: '2', desc: 'Draw', odds: '4.00' },
      { id: '3', desc: 'Away', odds: '8.00' },
    ],
  },
];

const line = (total, over, under, id = '900393') => ({
  id,
  desc: id === '900393' ? 'Shots on Target Over/Under' : 'Shots Over/Under',
  specifier: `total=${total}`,
  outcomes: [
    { id: '12', desc: `Over ${total}`, odds: over },
    { id: '13', desc: `Under ${total}`, odds: under },
  ],
});

const fixture = (id, name, markets) => ({
  eventId: `sr:match:${id}`,
  estimateStartTime: Date.parse(`${day}T12:00:00Z`) - 3_600_000 + id * 60_000,
  homeTeamName: `${name} Home`,
  awayTeamName: `${name} Away`,
  sport: { category: { name: 'Testland', tournament: { name: 'Test Cup' } } },
  markets,
});

function setup({ feedEvents, pools, trees, codes }) {
  let shareCalls = 0;
  const batches = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share')) {
      const selections = JSON.parse(init.body || '{}').selections || [];
      batches.push(selections);
      const shareCode = codes[Math.min(shareCalls, codes.length - 1)];
      shareCalls += 1;
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode, ticket: { selections } },
      });
    }
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      if (url.searchParams.get('tournamentId')) return jsonResponse({ data: { tournaments: [] } });
      const marketId = url.searchParams.get('marketId');
      const events = ['900393', '900394'].includes(marketId) ? feedEvents : marketId === '1' ? pools : [];
      return jsonResponse({ data: { tournaments: [{ events }] } });
    }
    if (url.pathname.endsWith('/event')) {
      const eventId = url.searchParams.get('eventId');
      const markets = trees[eventId];
      if (!markets) return jsonResponse({ data: { markets: [] } }, 200);
      return jsonResponse({ data: { markets } });
    }
    return jsonResponse({}, 503);
  };
  return { batches };
}

const day = lagosDay(Date.now() + 86_400_000);

test('shots on target over build uses the book de-vig, one leg per game, and reads missing fixtures from the market tree', async () => {
  const { batches } = setup({
    // A and B carry the market in the wide feed. C has no market block in the
    // feed, so its line must come from the fixture's market tree. D has no
    // shots-on-target market at all.
    feedEvents: [
      fixture(101, 'Alpha', [line('6.5', '1.11', '5.30'), line('7.5', '1.23', '3.60'), line('8.5', '1.42', '2.60')]),
      fixture(102, 'Beta', [line('8.5', '1.42', '2.60')]),
      fixture(103, 'Gamma', resultMarket),
      fixture(104, 'Delta', resultMarket),
    ],
    pools: [
      fixture(101, 'Alpha', resultMarket),
      fixture(102, 'Beta', resultMarket),
      fixture(103, 'Gamma', resultMarket),
      fixture(104, 'Delta', resultMarket),
    ],
    trees: {
      'sr:match:103': [line('7.5', '1.30', '3.30')],
      'sr:match:104': resultMarket,
    },
    codes: ['SHOT3'],
  });
  try {
    const { default: worker } = await import('../worker.js?shots-build-feed');
    const response = await worker.fetch(
      new Request('https://sa.test/api/build', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({
          target: 1.2,
          startDay: day,
          endDay: day,
          legs: 5,
          marketPreference: 'shots-on-target-over',
        }),
      }),
      {},
    );
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.picks.length, 3, 'one leg for each of the three games with the market');
    assert.ok(data.picks.every((pick) => pick.market === 'Shots on Target Over/Under'));
    assert.ok(data.picks.every((pick) => /^Over \d/.test(pick.pick)));
    assert.ok(data.picks.every((pick) => pick.sportySelection.marketId === '900393'));
    assert.ok(data.picks.every((pick) => pick.sportySelection.outcomeId === '12'));
    assert.ok(
      data.picks.every((pick) => pick.sportySelection.specifier),
      'Over lines carry their total specifier',
    );

    // Alpha: 1.23 over 3.60 de-vigs to 74.5%; the 1.11 line is under 1.20.
    const alpha = data.picks.find((pick) => pick.event === 'Alpha Home vs Alpha Away');
    assert.equal(alpha.pick, 'Over 7.5');
    assert.equal(alpha.price, 1.23);
    assert.equal(alpha.fair, 74.5);
    assert.equal(alpha.sportySelection.specifier, 'total=7.5');

    // Gamma came from the market tree: 1.30 over 3.30 de-vigs to 71.7%.
    const gamma = data.picks.find((pick) => pick.event === 'Gamma Home vs Gamma Away');
    assert.equal(gamma.pick, 'Over 7.5');
    assert.equal(gamma.price, 1.3);
    assert.equal(gamma.fair, 71.7);
    assert.equal(gamma.sportySelection.specifier, 'total=7.5');

    const delta = data.picks.find((pick) => pick.event === 'Delta Home vs Delta Away');
    assert.equal(delta, undefined);

    assert.equal(data.reachedTarget, true);
    assert.equal(data.combined, 2.27);
    assert.equal(data.bookingCode.code, 'SHOT3');
    assert.equal(data.bookingCodes.length, 1);
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], [
      { eventId: 'sr:match:101', marketId: '900393', specifier: 'total=7.5', outcomeId: '12' },
      { eventId: 'sr:match:102', marketId: '900393', specifier: 'total=8.5', outcomeId: '12' },
      { eventId: 'sr:match:103', marketId: '900393', specifier: 'total=7.5', outcomeId: '12' },
    ]);
    assert.match(data.bookingCodeMessage, /Native SportyBet booking code created/);
  } finally {
    delete globalThis.fetch;
  }
});

test('a shots slip past 40 legs is split into separate SportyBet codes', async () => {
  const events = Array.from({ length: 41 }, (_, index) =>
    fixture(201 + index, `Team${index + 1}`, [line('8.5', '1.42', '2.60', '900394')]),
  );
  const { batches } = setup({
    feedEvents: events,
    pools: events.map((event) => ({ ...event, markets: resultMarket })),
    trees: {},
    codes: ['SPLIT1', 'SPLIT2'],
  });
  try {
    const { default: worker } = await import('../worker.js?shots-build-split');
    const response = await worker.fetch(
      new Request('https://sa.test/api/build', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({
          target: 1.2,
          startDay: day,
          endDay: day,
          legs: 200,
          marketPreference: 'shots-over',
        }),
      }),
      {},
    );
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.picks.length, 41);
    assert.equal(data.bookingCodes.length, 2);
    assert.deepEqual(
      data.bookingCodes.map((entry) => ({ code: entry.code, legs: entry.legs })),
      [
        { code: 'SPLIT1', legs: 40 },
        { code: 'SPLIT2', legs: 1 },
      ],
    );
    assert.equal(data.bookingCode.code, 'SPLIT1');
    assert.deepEqual(
      batches.map((batch) => batch.length),
      [40, 1],
    );
    assert.ok(batches.flat().every((selection) => selection.marketId === '900394'));
    assert.match(data.bookingCodeMessage, /2 SportyBet booking codes created/);
    assert.match(data.note, /split into 2 SportyBet code/);
    assert.equal(data.legsRequested, 41, 'the all-games ask reports the legs it actually found');
  } finally {
    delete globalThis.fetch;
  }
});
