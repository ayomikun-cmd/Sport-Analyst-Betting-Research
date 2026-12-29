import test from 'node:test';
import assert from 'node:assert/strict';
import { cardOption, sellsBothCarded } from '../cards.js';
import worker, { forgetSportyLists } from '../worker.js';

const line = (id, over, under, extra = {}) => ({
  id,
  specifier: 'total=0.5',
  outcomes: [
    { id: '12', desc: 'Over 0.5', odds: over, ...extra },
    { id: '13', desc: 'Under 0.5', odds: under },
  ],
});
const match = (id, markets, hours = 6) => ({
  eventId: `sr:match:${id}`,
  homeTeamName: `Home ${id}`,
  awayTeamName: `Away ${id}`,
  estimateStartTime: Date.now() + hours * 3_600_000,
  sport: {
    id: 'sr:sport:1',
    category: { name: 'England', tournament: { id: 'sr:tournament:17', name: 'Premier League' } },
  },
  markets,
});

test('the chance that both teams are carded comes from each team’s own price', () => {
  const stated = cardOption(
    match(1, [
      line('900304', '1.05', '9.00', { probability: '0.9' }),
      line('900305', '1.16', '5.00', { probability: '0.8' }),
    ]),
    'L',
  );
  assert.equal(stated.chance.toFixed(2), '0.72');
  const priced = cardOption(match(1, [line('900304', '1.25', '5.00'), line('900305', '2.00', '2.00')]), 'L');
  assert.equal(priced.chance.toFixed(2), '0.40');
  assert.equal(cardOption(match(1, [line('900304', '1.25', '5.00')]), 'L'), null, 'one team is not enough');
  assert.equal(sellsBothCarded(match(1, [{ id: '800508', status: 0, outcomes: [] }])), true);
  assert.equal(sellsBothCarded(match(1, [{ id: '800508', status: 2, outcomes: [] }])), false);
});

test('a card request SportyBet cannot book is answered with games to add by hand', async () => {
  const originalFetch = globalThis.fetch;
  const pair = (home, away) => [
    line('900304', '1.10', '6.00', { probability: String(home) }),
    line('900305', '1.10', '6.00', { probability: String(away) }),
  ];
  const events = [
    match(1, pair(0.8, 0.8)),
    match(2, pair(0.9, 0.9)),
    match(3, pair(0.7, 0.7)),
    match(4, []),
    {
      ...match(5, pair(0.95, 0.95)),
      homeTeamName: 'Home SRL',
      awayTeamName: 'Away SRL',
      sport: {
        id: 'sr:sport:1',
        category: {
          name: 'Simulated Reality League',
          tournament: { id: 'sr:tournament:999', name: 'Premier League SRL' },
        },
      },
    },
  ];
  const minted = [];
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.includes('/orders/share')) minted.push(url.href);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      const [first] = events;
      return Response.json({
        bizCode: 10000,
        data: {
          totalNum: events.length,
          tournaments: [{ id: 'sr:tournament:17', name: first.sport.category.tournament.name, events }],
        },
      });
    }
    return new Response('', { status: 503 });
  };
  forgetSportyLists();
  try {
    const lagos = (ms) => new Date(ms + 3_600_000).toISOString().slice(0, 10);
    const ask = async (body) => {
      const response = await worker.fetch(
        new Request('https://sa.test/api/build', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            marketPreference: 'both-teams-card',
            startDay: lagos(Date.now()),
            endDay: lagos(Date.now() + 86_400_000),
            ...body,
          }),
        }),
        {},
      );
      return { status: response.status, data: await response.json() };
    };
    const two = await ask({ legs: 2 });
    assert.equal(two.status, 200, JSON.stringify(two.data));
    assert.deepEqual(two.data.picks.map((pick) => pick.fair).sort(), [64, 81]);
    assert.equal(two.data.byHand, true);
    assert.equal(two.data.considered, 3, 'the virtual SRL game is not in the card list');
    assert.ok(two.data.picks.every((pick) => !/srl|simulated/i.test(`${pick.event} ${pick.league}`)));
    assert.equal(two.data.bookingCode, null);
    assert.equal(two.data.picks[0].price, null, 'SportyBet has no price to show');
    assert.match(two.data.bookingCodeMessage, /Both teams least Cards/);
    assert.equal(minted.length, 0);
    assert.equal((await ask({ minChance: 65 })).data.picks.length, 1);
    const none = await ask({ minChance: 95 });
    assert.equal(none.status, 404);
    assert.match(none.data.error, /The likeliest is 81%/);
  } finally {
    globalThis.fetch = originalFetch;
    forgetSportyLists();
  }
});
