import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const FUTURE = Date.now() + 6 * 3600_000;

/** A leg in the shape Bet9ja's coupon host returns it. */
function bet9jaLeg({ id, name, sgn, odds, line, start = FUTURE }) {
  const side = /^over/i.test(sgn) ? 'O' : 'U';
  return [
    `${id}$S_OU@${line}_${side}`,
    {
      E_ID: Number(id),
      E_C: '1',
      E_NAME: name,
      GN: 'Test League',
      M_NAME: 'Over/Under',
      SGN: sgn,
      V: String(odds),
      SPORT_ID: 1,
      marketId: '94',
      STARTDATEUTC: new Date(start).toISOString(),
    },
  ];
}

/** An upcoming fixture as SportyBet's search endpoint returns it. */
function sportyFixture({ id, home, away, start = FUTURE }) {
  return {
    eventId: id,
    homeTeamName: home,
    awayTeamName: away,
    estimateStartTime: start,
    sport: { category: { tournament: { id: 'sr:tournament:17', name: 'Premier League' } } },
  };
}

function totalsMarket({ id, desc = 'Over/Under', total, overId, underId, overOdds = '1.85', underOdds = '1.95' }) {
  return {
    id,
    desc,
    specifier: `total=${total}`,
    outcomes: [
      { id: overId, desc: `Over ${total}`, odds: overOdds },
      { id: underId, desc: `Under ${total}`, odds: underOdds },
    ],
  };
}

/**
 * Stubs the three hosts the Bet9ja path touches. `sent` records every set of
 * selections posted to SportyBet, which is how a test sees what was really
 * minted rather than what the response claims.
 */
function stubFetch({ legs, fixtures = [], markets = [], shareCode = 'B9OK12', shareSteps = [] }) {
  const sent = [];
  let shareCall = 0;
  const handler = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);

    if (url.hostname === 'coupon.bet9ja.com') {
      return jsonResponse({ R: 'OK', D: { BOOKABET_COUPONID: 1, O: Object.fromEntries(legs) } });
    }

    if (url.hostname === 'www.sportybet.com' && url.pathname.endsWith('/search')) {
      const query = String(url.searchParams.get('q') || '').toLowerCase();
      const hits = fixtures.filter((fixture) =>
        [fixture.homeTeamName, fixture.awayTeamName].some(
          (team) => team.toLowerCase().includes(query) || query.includes(team.toLowerCase()),
        ),
      );
      return jsonResponse({ data: { results: hits.length ? [{ matches: { upcoming: hits } }] : [] } });
    }

    if (url.hostname === 'www.sportybet.com' && url.pathname.endsWith('/event')) {
      const tree = typeof markets === 'function' ? markets(url.searchParams.get('eventId')) : markets;
      return jsonResponse({ data: { markets: tree } });
    }

    if (url.hostname === 'www.sportybet.com' && url.pathname.includes('/orders/share')) {
      const body = JSON.parse(init.body || '{}');
      sent.push(body.selections);
      // A step can refuse specific outcomes the way the real book does when a
      // price is suspended between reading it and minting the code.
      const step = shareSteps[shareCall];
      shareCall += 1;
      if (step?.unavailable?.length) {
        return jsonResponse({
          bizCode: 10000,
          isAvailable: false,
          data: {
            shareCode: 'REFUSED',
            unavailableOutcomes: step.unavailable.map((outcomeId) => ({ outcomeId })),
            ticket: { selections: body.selections },
          },
        });
      }
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode, ticket: { selections: body.selections } },
      });
    }

    return jsonResponse({ data: {} });
  };

  return { handler, sent };
}

async function withFetch(handler, run) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function convert(body) {
  const response = await worker.fetch(
    new Request('https://sport-analyst.example/api/convert-code', {
      method: 'POST',
      headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    {},
  );
  return { status: response.status, body: await response.json() };
}

test('a Bet9ja slip keeps the leg it can map, still mints a code, and reports the rest per leg', async () => {
  const stub = stubFetch({
    legs: [
      bet9jaLeg({ id: '810001', name: 'Northport Rovers - Southbay Athletic', sgn: 'Over', odds: 1.85, line: 1.5 }),
      bet9jaLeg({ id: '810002', name: 'Phantom City - Nowhere Town', sgn: 'Over', odds: 1.7, line: 2.5 }),
    ],
    fixtures: [sportyFixture({ id: 'sr:match:810001', home: 'Northport Rovers', away: 'Southbay Athletic' })],
    markets: [totalsMarket({ id: '18', total: 1.5, overId: '12', underId: '13' })],
    shareCode: 'PART01',
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({ code: 'B9PART', target: 'sportybet', from: 'bet9ja' }),
  );

  assert.equal(status, 200, 'a partial conversion is still a successful code');
  assert.equal(body.sourceBook, 'Bet9ja');
  assert.equal(body.bookingCode.code, 'PART01');
  assert.equal(body.partial, true);
  assert.equal(body.legs, 1, 'only the mapped leg is in the code');
  assert.equal(body.perLeg.length, 2, 'both source legs are reported');
  assert.deepEqual(
    body.perLeg.map((leg) => leg.status),
    ['carried', 'skipped'],
  );

  const [carried, skipped] = body.perLeg;
  assert.equal(carried.event, 'Northport Rovers vs Southbay Athletic');
  assert.equal(carried.mappedEvent, 'Northport Rovers v Southbay Athletic');
  assert.equal(carried.carriedAs.market, 'Over/Under');
  assert.equal(carried.carriedAs.selection, 'Over 1.5');
  assert.equal(skipped.event, 'Phantom City vs Nowhere Town');
  assert.equal(skipped.carriedAs, null);
  assert.match(skipped.reason, /No SportyBet fixture matched/i);

  assert.equal(body.skipped.length, 1);
  assert.match(body.skipped[0].reason, /No SportyBet fixture matched/i);

  // What was actually posted to SportyBet, not just what the response says.
  assert.equal(stub.sent.length, 1);
  assert.deepEqual(stub.sent[0], [
    { eventId: 'sr:match:810001', marketId: '18', outcomeId: '12', specifier: 'total=1.5' },
  ]);
});

test('a Bet9ja leg whose match has already kicked off is skipped with that reason', async () => {
  const started = Date.parse('2020-01-01T12:00:00Z');
  const stub = stubFetch({
    legs: [
      bet9jaLeg({ id: '811001', name: 'Old Town - Past Rovers', sgn: 'Over', odds: 1.9, line: 2.5, start: started }),
    ],
    fixtures: [],
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({ code: 'B9OLD1', target: 'sportybet', from: 'bet9ja' }),
  );

  assert.equal(status, 422, 'nothing could be carried, so no code is created');
  assert.equal(body.bookingCode, undefined);
  assert.equal(body.perLeg.length, 1);
  assert.equal(body.perLeg[0].status, 'skipped');
  assert.match(body.perLeg[0].reason, /has already kicked off/i);
  assert.equal(stub.sent.length, 0, 'no booking code is minted for a started slip');
});

test('a full-match totals pick never lands on a half-time market', async () => {
  const stub = stubFetch({
    legs: [bet9jaLeg({ id: '812001', name: 'Highbury XI - Lowfield XI', sgn: 'Over', odds: 1.9, line: 2.5 })],
    fixtures: [sportyFixture({ id: 'sr:match:812001', home: 'Highbury XI', away: 'Lowfield XI' })],
    // The half-time line comes first and matches the same 2.5 line, so a
    // careless lookup would take it.
    markets: [
      totalsMarket({
        id: '900042',
        desc: '1st Half - Over/Under',
        total: 2.5,
        overId: 'h1',
        underId: 'h2',
        overOdds: '2.30',
        underOdds: '1.60',
      }),
      totalsMarket({ id: '18', total: 2.5, overId: '21', underId: '22' }),
    ],
    shareCode: 'FULL25',
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({ code: 'B9FULL', target: 'sportybet', from: 'bet9ja' }),
  );

  assert.equal(status, 200);
  assert.equal(body.perLeg[0].status, 'carried');
  assert.equal(body.perLeg[0].carriedAs.market, 'Over/Under');
  assert.equal(body.perLeg[0].carriedAs.selection, 'Over 2.5');
  assert.equal(stub.sent[0][0].marketId, '18', 'the full-match market is minted, not the half-time one');
  assert.equal(stub.sent[0][0].outcomeId, '21');
});

test('a leg with only a half-time equivalent is skipped rather than mis-priced', async () => {
  const stub = stubFetch({
    legs: [bet9jaLeg({ id: '813001', name: 'Riverton Town - Eastvale United', sgn: 'Over', odds: 1.8, line: 2.5 })],
    fixtures: [sportyFixture({ id: 'sr:match:813001', home: 'Riverton Town', away: 'Eastvale United' })],
    markets: [totalsMarket({ id: '900043', desc: '1st Half - Over/Under', total: 2.5, overId: 'x1', underId: 'x2' })],
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({ code: 'B9HALF', target: 'sportybet', from: 'bet9ja' }),
  );

  assert.equal(status, 422);
  assert.equal(body.perLeg[0].status, 'skipped');
  assert.match(body.perLeg[0].reason, /does not price/i);
  assert.match(body.perLeg[0].reason, /Over\/Under 2\.5/);
  assert.equal(stub.sent.length, 0);
});

test('an outcome refused at mint time becomes a skipped leg and the code is retried', async () => {
  const stub = stubFetch({
    legs: [
      bet9jaLeg({ id: '820001', name: 'Harborview Rangers - Cedarfield Athletic', sgn: 'Over', odds: 1.85, line: 1.5 }),
      bet9jaLeg({ id: '820002', name: 'Kingsmere Town - Elmwood United', sgn: 'Over', odds: 1.9, line: 2.5 }),
    ],
    fixtures: [
      sportyFixture({ id: 'sr:match:820001', home: 'Harborview Rangers', away: 'Cedarfield Athletic' }),
      sportyFixture({ id: 'sr:match:820002', home: 'Kingsmere Town', away: 'Elmwood United' }),
    ],
    // Each fixture prices only its own line, so the two legs post distinct outcomes.
    markets: (eventId) =>
      eventId === 'sr:match:820001'
        ? [totalsMarket({ id: '18', total: 1.5, overId: '31', underId: '32' })]
        : [totalsMarket({ id: '18', total: 2.5, overId: '41', underId: '42' })],
    shareSteps: [{ unavailable: ['31'] }],
    shareCode: 'B9RETRY',
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({ code: 'B9BOUN', target: 'sportybet', from: 'bet9ja' }),
  );

  assert.equal(status, 200, 'the leg that stayed available still becomes a code');
  assert.equal(body.bookingCode.code, 'B9RETRY');
  assert.equal(body.partial, true);
  assert.equal(body.legs, 1);
  assert.deepEqual(
    body.perLeg.map((leg) => leg.status),
    ['skipped', 'carried'],
  );
  assert.match(body.perLeg[0].reason, /refused it when the code was created/i);

  assert.equal(stub.sent.length, 2, 'the code is retried');
  assert.deepEqual(
    stub.sent[1],
    [{ eventId: 'sr:match:820002', marketId: '18', outcomeId: '41', specifier: 'total=2.5' }],
    'the retry drops only the refused leg',
  );

  const bounced = body.skipped.find((leg) => leg.index === 0);
  assert.ok(bounced, 'the refused leg is reported as skipped');
  assert.match(bounced.reason, /refused it when the code was created/i);
  assert.ok(bounced.alternatives.length, 'a replacement price is offered for the refused leg');
  assert.ok(
    bounced.alternatives.some((alt) => alt.outcomeId === '32'),
    'the other side of the same line is offered',
  );
  assert.equal(
    bounced.alternatives.some((alt) => alt.outcomeId === '31'),
    false,
    'the refused price is not offered back',
  );
});

test('a slip refused entirely at mint time reports every leg as skipped', async () => {
  const stub = stubFetch({
    legs: [
      bet9jaLeg({ id: '821001', name: 'Ashford Vale - Brookmere City', sgn: 'Over', odds: 1.8, line: 1.5 }),
      bet9jaLeg({ id: '821002', name: 'Dunmore Athletic - Fennwick Town', sgn: 'Over', odds: 1.9, line: 2.5 }),
    ],
    fixtures: [
      sportyFixture({ id: 'sr:match:821001', home: 'Ashford Vale', away: 'Brookmere City' }),
      sportyFixture({ id: 'sr:match:821002', home: 'Dunmore Athletic', away: 'Fennwick Town' }),
    ],
    markets: (eventId) =>
      eventId === 'sr:match:821001'
        ? [totalsMarket({ id: '18', total: 1.5, overId: '51', underId: '52' })]
        : [totalsMarket({ id: '18', total: 2.5, overId: '61', underId: '62' })],
    shareSteps: [{ unavailable: ['51', '61'] }],
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({ code: 'B9NONE', target: 'sportybet', from: 'bet9ja' }),
  );

  assert.equal(status, 422, 'no code exists when nothing survived');
  assert.equal(body.bookingCode, undefined);
  assert.equal(body.perLeg.length, 2);
  assert.deepEqual(
    body.perLeg.map((leg) => leg.status),
    ['skipped', 'skipped'],
  );
  assert.ok(
    body.perLeg.every((leg) => /refused it when the code was created/i.test(leg.reason)),
    'each refusal is explained',
  );
  assert.equal(stub.sent.length, 1, 'no retry is attempted once nothing is left');
});

/** A leg whose market is not a total, so it needs its own key shape. */
function labelledLeg({ id, name, market, sgn, odds, key }) {
  return [
    `${id}$${key}`,
    {
      E_ID: Number(id),
      E_C: '1',
      E_NAME: name,
      GN: 'Test League',
      M_NAME: market,
      SGN: sgn,
      V: String(odds),
      SPORT_ID: 1,
      marketId: '1',
      STARTDATEUTC: new Date(FUTURE).toISOString(),
    },
  ];
}

const resultMarket = (id = '1') => ({
  id,
  desc: '1X2',
  specifier: '',
  outcomes: [
    { id: '1', desc: 'Home', odds: '2.10' },
    { id: '2', desc: 'Draw', odds: '3.40' },
    { id: '3', desc: 'Away', odds: '3.10' },
  ],
});

const goalBounds = () => ({
  id: '450001',
  desc: 'Goal Bounds',
  specifier: '',
  outcomes: [
    { id: '11', desc: '1', odds: '4.90' },
    { id: '22', desc: '2', odds: '3.54' },
  ],
});

test('a 1X2 shorthand pick maps to the result market, not another market that shares its label', async () => {
  const stub = stubFetch({
    legs: [
      labelledLeg({
        id: '830001',
        name: 'Brackenford Town - Calder Vale',
        market: '1X2',
        sgn: '2',
        odds: 3.1,
        key: 'S_1X2',
      }),
    ],
    fixtures: [sportyFixture({ id: 'sr:match:830001', home: 'Brackenford Town', away: 'Calder Vale' })],
    // The trap: "2" is also the label of the two-goals outcome here.
    markets: [goalBounds(), resultMarket()],
    shareCode: 'RESULT',
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({ code: 'B9RESU', target: 'sportybet', from: 'bet9ja' }),
  );

  assert.equal(status, 200);
  assert.equal(body.perLeg[0].carriedAs.market, '1X2');
  assert.equal(body.perLeg[0].carriedAs.selection, 'Away');
  assert.deepEqual(stub.sent[0], [{ eventId: 'sr:match:830001', marketId: '1', outcomeId: '3', specifier: '' }]);
});

test('a double chance shorthand pick maps to the same bet on SportyBet', async () => {
  const stub = stubFetch({
    legs: [
      labelledLeg({
        id: '831001',
        name: 'Fenwick Rovers - Aldergate City',
        market: 'Double Chance',
        sgn: '1X',
        odds: 1.4,
        key: 'S_DC',
      }),
    ],
    fixtures: [sportyFixture({ id: 'sr:match:831001', home: 'Fenwick Rovers', away: 'Aldergate City' })],
    markets: [
      {
        id: '10',
        desc: 'Double Chance',
        specifier: '',
        outcomes: [
          { id: '9', desc: 'Home or Draw', odds: '1.37' },
          { id: '10', desc: 'Home or Away', odds: '1.32' },
          { id: '11', desc: 'Draw or Away', odds: '1.61' },
        ],
      },
    ],
    shareCode: 'DOUBL1',
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({ code: 'B9DOUB', target: 'sportybet', from: 'bet9ja' }),
  );

  assert.equal(status, 200);
  assert.equal(body.perLeg[0].carriedAs.market, 'Double Chance');
  assert.equal(body.perLeg[0].carriedAs.selection, 'Home or Draw');
  assert.deepEqual(stub.sent[0], [{ eventId: 'sr:match:831001', marketId: '10', outcomeId: '9', specifier: '' }]);
});

test('a pick SportyBet does not price is skipped with alternatives for its own fixture', async () => {
  const stub = stubFetch({
    legs: [
      labelledLeg({
        id: '832001',
        name: 'Holmwood United - Stonebury Athletic',
        market: '1X2',
        sgn: 'X',
        odds: 3.4,
        key: 'S_1X2',
      }),
    ],
    fixtures: [sportyFixture({ id: 'sr:match:832001', home: 'Holmwood United', away: 'Stonebury Athletic' })],
    // No plain 1X2, so the draw cannot carry - but the fixture is still priceable.
    markets: [
      {
        id: '60200',
        desc: '1X2 - 1UP',
        specifier: '',
        outcomes: [
          { id: '1', desc: 'Home', odds: '2.30' },
          { id: '2', desc: 'Draw', odds: '3.60' },
          { id: '3', desc: 'Away', odds: '3.00' },
        ],
      },
      goalBounds(),
    ],
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({ code: 'B9ALTS', target: 'sportybet', from: 'bet9ja' }),
  );

  assert.equal(status, 422);
  assert.equal(body.perLeg[0].status, 'skipped');
  const bounced = body.skipped[0];
  assert.equal(bounced.eventId, 'sr:match:832001', 'the fixture is kept so a swap can be searched');
  assert.ok(bounced.alternatives.length, 'a replacement price is offered');
  assert.ok(bounced.alternatives.some((alt) => alt.selection === 'Draw' && alt.marketId === '60200'));
  assert.equal(stub.sent.length, 0);
});

test('a swapped Bet9ja leg carries the chosen price instead of being re-mapped', async () => {
  const stub = stubFetch({
    legs: [
      labelledLeg({
        id: '840001',
        name: 'Monaco City - Angers Town',
        market: 'Home/Away - Over/Under',
        sgn: 'Home Under',
        odds: 1.22,
        key: 'S_HOU@3.5_O',
      }),
    ],
    fixtures: [sportyFixture({ id: 'sr:match:840001', home: 'Monaco City', away: 'Angers Town' })],
    // The original combo market is absent, so without the swap this leg cannot carry.
    markets: [totalsMarket({ id: '18', total: 4.5, overId: '13', underId: '14' })],
    shareCode: 'SWAP01',
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({
      code: 'B9SWAP',
      target: 'sportybet',
      from: 'bet9ja',
      swaps: [
        {
          index: 0,
          eventId: 'sr:match:840001',
          marketId: '37',
          outcomeId: '794',
          specifier: 'total=4.5',
          market: '1X2 & Over/Under 4.5',
          selection: 'Home & Under 4.5',
          odds: 1.65,
        },
      ],
    }),
  );

  assert.equal(status, 200);
  assert.equal(body.bookingCode.code, 'SWAP01');
  assert.equal(body.perLeg[0].status, 'carried');
  assert.equal(body.perLeg[0].carriedAs.selection, 'Home & Under 4.5');
  assert.equal(body.perLeg[0].carriedAs.odds, 1.65);
  assert.deepEqual(stub.sent[0], [
    { eventId: 'sr:match:840001', marketId: '37', outcomeId: '794', specifier: 'total=4.5' },
  ]);
});

/** A 1X2 & Over/Under combo market, priced on one goal line. */
const comboMarket = ({ id, total, homeUnderId, homeUnderOdds, homeOverId, homeOverOdds }) => ({
  id,
  desc: `1X2 & Over/Under ${total}`,
  specifier: `total=${total}`,
  outcomes: [
    { id: homeUnderId, desc: `Home & Under ${total}`, odds: homeUnderOdds },
    { id: homeOverId, desc: `Home & Over ${total}`, odds: homeOverOdds },
  ],
});

test('swap suggestions put the equivalent pick above cheaper, different bets', async () => {
  const stub = stubFetch({
    legs: [
      // "Home Under 3.5": the line lives in the coupon key, not in the selection.
      labelledLeg({
        id: '841001',
        name: 'Riverton Town - Ashford City',
        market: 'Home/Away - Over/Under',
        sgn: 'Home Under',
        odds: 3.2,
        key: 'S_HOU@3.5_O',
      }),
    ],
    fixtures: [sportyFixture({ id: 'sr:match:841001', home: 'Riverton Town', away: 'Ashford City' })],
    // SportyBet prices the 3.5 combo, but the 4.5 combo is much shorter and a
    // plain Under 4.5 is shorter still, so ranking on price alone buried it.
    markets: [
      totalsMarket({ id: '18', total: 4.5, overId: '13', underId: '14', underOdds: '1.10', overOdds: '6.50' }),
      comboMarket({
        id: '37',
        total: 4.5,
        homeUnderId: '794',
        homeUnderOdds: '1.65',
        homeOverId: '795',
        homeOverOdds: '2.40',
      }),
      comboMarket({
        id: '38',
        total: 3.5,
        homeUnderId: '796',
        homeUnderOdds: '3.20',
        homeOverId: '797',
        homeOverOdds: '5.00',
      }),
      resultMarket(),
    ],
  });

  const { status, body } = await withFetch(stub.handler, () =>
    convert({ code: 'B9RANK', target: 'sportybet', from: 'bet9ja' }),
  );

  assert.equal(status, 422);
  const alternatives = body.skipped[0].alternatives;
  assert.ok(alternatives.length, 'alternatives are offered');
  assert.equal(alternatives[0].marketId, '38', 'the same pick on the same line is first');
  assert.equal(alternatives[0].selection, 'Home & Under 3.5');
  assert.equal(alternatives[0].odds, 3.2);

  const order = alternatives.map((alt) => alt.selection);
  assert.ok(
    order.indexOf('Home & Under 3.5') < order.indexOf('Home & Under 4.5'),
    'the same pick on another line still comes before a cheaper, unrelated bet',
  );
  assert.ok(
    order.indexOf('Home & Under 4.5') < order.indexOf('Under 4.5'),
    'keeping both sides of the combo beats dropping one of them for a shorter price',
  );
  assert.ok(
    order.indexOf('Home & Under 4.5') < order.indexOf('Home & Over 3.5'),
    'the same total side outranks the opposite side',
  );
});
