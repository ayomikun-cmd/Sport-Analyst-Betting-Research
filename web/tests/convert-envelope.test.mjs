import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const FUTURE = Date.now() + 6 * 3600_000;

/**
 * Every test gets its own clubs. SportyBet's fixture search is memoised by team
 * name for five minutes, so reusing "Rovers v Town" across tests would make a
 * later test read the first test's fixture and market tree.
 */
const homeOf = (id) => `Homen${id}`;
const awayOf = (id) => `Awayn${id}`;
const matchup = (id) => `${homeOf(id)} - ${awayOf(id)}`;

/** One leg in the shape Bet9ja's coupon host returns it. */
function bet9jaLeg({ id, market, sgn, odds, key, start = FUTURE }) {
  return [
    `${id}$${key}`,
    {
      E_ID: Number(id),
      E_C: '1',
      E_NAME: matchup(id),
      GN: 'Test League',
      M_NAME: market,
      SGN: sgn,
      V: String(odds),
      SPORT_ID: 1,
      marketId: '94',
      STARTDATEUTC: new Date(start).toISOString(),
    },
  ];
}

function sportyFixture({ id, start = FUTURE }) {
  return {
    eventId: `sr:match:${id}`,
    homeTeamName: homeOf(id),
    awayTeamName: awayOf(id),
    estimateStartTime: start,
    sport: { category: { tournament: { id: 'sr:tournament:17', name: 'Premier League' } } },
  };
}

const totalsMarket = ({ id, desc = 'Over/Under', total, prefix = '', overOdds = '1.85', underOdds = '1.95' }) => ({
  id,
  desc,
  specifier: `total=${total}`,
  outcomes: [
    { id: `${prefix}over`, desc: `Over ${total}`, odds: overOdds },
    { id: `${prefix}under`, desc: `Under ${total}`, odds: underOdds },
  ],
});

const resultMarket = () => ({
  id: '1',
  desc: '1X2',
  specifier: '',
  outcomes: [
    { id: '1', desc: 'Home', odds: '2.10' },
    { id: '2', desc: 'Draw', odds: '3.40' },
    { id: '3', desc: 'Away', odds: '3.10' },
  ],
});

/** Stubs the hosts the Bet9ja path touches. */
function stubFetch({ legs, fixtures = [], markets = [], shareCode = 'ENVLP1' }) {
  const sent = [];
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

async function post(url, body) {
  const response = await worker.fetch(
    new Request(url, {
      method: 'POST',
      headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    {},
  );
  return { status: response.status, body: await response.json() };
}

const convertEnvelope = (body) => post('https://sport-analyst.example/api/convert-code?format=json', body);
const convertDefault = (body) => post('https://sport-analyst.example/api/convert-code', body);

const CODE = { code: 'B9ENV1', target: 'sportybet', from: 'bet9ja' };

test('?format=json returns the envelope, while the default response keeps its shape and carries it too', async () => {
  const id = '910001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Over/Under', sgn: 'Over', odds: 1.85, key: 'S_OU@1.5' })],
    fixtures: [sportyFixture({ id })],
    markets: [totalsMarket({ id: '18', total: 1.5, prefix: 'a' })],
  });

  const envelope = await withFetch(stub.handler, () => convertEnvelope(CODE));
  assert.equal(envelope.status, 200);
  assert.equal(envelope.body.schemaVersion, 1);
  assert.equal(envelope.body.perLeg, undefined, 'the envelope is the whole body, not a field in another shape');
  assert.equal(envelope.body.source.book, 'Bet9ja');
  assert.equal(envelope.body.source.code, 'B9ENV1');
  assert.match(envelope.body.source.reviewedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(envelope.body.resolution.matched, 1);
  assert.equal(envelope.body.resolution.unmatched, 0);
  assert.equal(envelope.body.resolution.ambiguous, null, 'ambiguity is unknown, not zero');
  assert.equal(envelope.body.resolution.mintedSportybetCode, 'ENVLP1');
  assert.equal(envelope.body.slipStructure, 'single');

  const [leg] = envelope.body.legs;
  assert.equal(leg.legId, 0);
  assert.equal(leg.fixture.eventId, `sr:match:${id}`);
  assert.equal(leg.fixture.home, homeOf(id));
  assert.equal(leg.fixture.leagueLabel, 'Test League');
  assert.equal(leg.market.family, 'totals');
  assert.equal(leg.selection.side, 'over');
  assert.equal(leg.selection.subject, 'match');
  assert.equal(leg.line.value, 1.5);
  assert.equal(leg.line.kind, 'half');
  assert.equal(leg.period, 'full');
  assert.equal(leg.status, 'mapped');
  assert.deepEqual(leg.support, { expressible: true });
  assert.deepEqual(leg.implies, []);
  assert.equal(leg.alternatives.length, 0);

  const plain = await withFetch(stub.handler, () => convertDefault(CODE));
  assert.equal(plain.status, 200);
  assert.equal(plain.body.bookingCode.code, 'ENVLP1');
  assert.equal(plain.body.perLeg.length, 1, 'the app keeps its own response shape');
  assert.equal(plain.body.envelope.schemaVersion, 1, 'and the envelope rides along');
});

/* ---- one test per gap row in the decoding spec ------------------------- */

test('gap 1: a corners leg decodes to the corners family with its line and carries', async () => {
  const id = '911001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Corners Over/Under', sgn: 'Over', odds: 1.9, key: 'S_COR@9.5' })],
    fixtures: [sportyFixture({ id })],
    markets: [totalsMarket({ id: '5', desc: 'Total Corners', total: 9.5, prefix: 'c' })],
  });

  const { status, body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  assert.equal(status, 200);
  const [leg] = body.legs;
  assert.equal(leg.market.family, 'corners');
  assert.equal(leg.selection.side, 'over');
  assert.equal(leg.line.value, 9.5);
  assert.equal(leg.line.kind, 'half');
  assert.equal(leg.status, 'mapped');
  assert.equal(leg.support.expressible, true);
  assert.equal(stub.sent[0][0].marketId, '5', 'the corner market is the one minted');
});

test('gap 2: a cards pick lands on the cards market and says referee data is missing', async () => {
  const id = '912001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Bookings Over/Under', sgn: 'Over', odds: 1.8, key: 'S_OU@3.5' })],
    fixtures: [sportyFixture({ id })],
    // The goals line comes first and must not be taken for the cards one.
    markets: [
      totalsMarket({ id: '18', total: 3.5 }),
      totalsMarket({ id: '7', desc: 'Total Cards', total: 3.5, prefix: 'k' }),
    ],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.equal(leg.market.family, 'cards');
  assert.equal(leg.status, 'mapped');
  assert.equal(stub.sent[0][0].marketId, '7');
  assert.equal(leg.support.expressible, true);
  assert.match(leg.support.note, /referee/i);
});

test('gap 3: a correct-score pick is flagged as not expressible, not silently dropped', async () => {
  const id = '913001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Correct Score', sgn: '2:1', odds: 8.5, key: 'S_CS' })],
    fixtures: [sportyFixture({ id })],
    markets: [],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.equal(leg.market.family, 'correct_score');
  assert.equal(leg.support.expressible, false);
  assert.equal(leg.support.gap, 'correct_score');
  assert.match(leg.support.reason, /score field/i);
});

test('gap 4: a player market is flagged as needing a player entity', async () => {
  const id = '914001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Anytime Goalscorer', sgn: 'J. Smith', odds: 3.2, key: 'S_AGS' })],
    fixtures: [sportyFixture({ id })],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.equal(leg.market.family, 'scorer');
  assert.equal(leg.support.expressible, false);
  assert.equal(leg.support.gap, 'player_props');
});

test('gap 5: a team total carries its owning side in selection.subject', async () => {
  const id = '915001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Team Total Goals', sgn: 'Home Over 1.5', odds: 2.05, key: 'S_TT@1.5' })],
    fixtures: [sportyFixture({ id })],
    markets: [totalsMarket({ id: '20', desc: 'Home Team Total Goals', total: 1.5, prefix: 'h' })],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.equal(leg.market.family, 'totals');
  assert.equal(leg.selection.subject, 'home');
  assert.equal(leg.selection.side, 'over');
  assert.deepEqual(leg.selection.sides, ['home', 'over']);
});

test('gap 6: an Asian quarter line is recorded as a quarter, so a push split is not lost', async () => {
  const id = '916001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Asian Handicap', sgn: 'Home', odds: 1.95, key: 'S_AH@0.25' })],
    fixtures: [sportyFixture({ id })],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.equal(leg.line.value, 0.25);
  assert.equal(leg.line.kind, 'quarter');
  assert.equal(leg.line.canPush, false);
});

test('gap 7: a whole line is marked as one that can push', async () => {
  const id = '917001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Over/Under', sgn: 'Over', odds: 1.9, key: 'S_OU@3' })],
    fixtures: [sportyFixture({ id })],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.equal(leg.line.value, 3);
  assert.equal(leg.line.kind, 'whole');
  assert.equal(leg.line.canPush, true);
});

test('gap 8: an interval market is decoded as interval_15, not as a full match', async () => {
  const id = '918001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: '1-15 Minutes Over/Under', sgn: 'Over', odds: 1.7, key: 'S_OU@0.5' })],
    fixtures: [sportyFixture({ id })],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.equal(leg.period, 'interval_15');
});

test('gap 9: slip structure distinguishes a same-game multi from an accumulator', async () => {
  const one = '919001';
  const sameGame = stubFetch({
    legs: [
      bet9jaLeg({ id: one, market: 'Over/Under', sgn: 'Over', odds: 1.8, key: 'S_OU@1.5' }),
      bet9jaLeg({ id: one, market: '1X2', sgn: '1', odds: 1.9, key: 'S_1X2' }),
    ],
    fixtures: [sportyFixture({ id: one })],
    markets: [totalsMarket({ id: '18', total: 1.5, prefix: 's' }), resultMarket()],
  });

  const same = await withFetch(sameGame.handler, () => convertEnvelope(CODE));
  assert.equal(same.body.legs.length, 2);
  assert.equal(same.body.resolution.matched, 2);
  assert.equal(same.body.slipStructure, 'same_game_multi');

  const two = '919002';
  const three = '919003';
  const acca = stubFetch({
    legs: [
      bet9jaLeg({ id: two, market: 'Over/Under', sgn: 'Over', odds: 1.8, key: 'S_OU@1.5' }),
      bet9jaLeg({ id: three, market: 'Over/Under', sgn: 'Over', odds: 1.9, key: 'S_OU@2.5' }),
    ],
    fixtures: [sportyFixture({ id: two }), sportyFixture({ id: three })],
    markets: (eventId) =>
      eventId === `sr:match:${two}`
        ? [totalsMarket({ id: '18', total: 1.5, prefix: 'x' })]
        : [totalsMarket({ id: '18', total: 2.5, prefix: 'y' })],
  });

  const across = await withFetch(acca.handler, () => convertEnvelope(CODE));
  assert.equal(across.body.slipStructure, 'accumulator');
});

test('gap 10: a conditioned market records the condition it implies', async () => {
  const id = '920001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Win To Nil', sgn: 'Home', odds: 2.6, key: 'S_WTN' })],
    fixtures: [sportyFixture({ id })],
    // No 1X2 outcome shares the label, so this cannot silently become a result leg.
    markets: [
      {
        id: '450001',
        desc: 'Goal Bounds',
        specifier: '',
        outcomes: [
          { id: 'g1', desc: '1', odds: '4.90' },
          { id: 'g2', desc: '2', odds: '3.54' },
        ],
      },
    ],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.deepEqual(leg.implies, ['team_clean_sheet']);
  assert.equal(leg.market.family, 'other');
  assert.equal(leg.support.expressible, false);
  assert.equal(leg.support.gap, 'unclassified');
});

test('gap 11: every price records where it came from and when it was quoted', async () => {
  const id = '921001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Over/Under', sgn: 'Over', odds: 1.85, key: 'S_OU@1.5' })],
    fixtures: [sportyFixture({ id })],
    markets: [totalsMarket({ id: '18', total: 1.5, prefix: 'p' })],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.equal(leg.odds, 1.85);
  assert.equal(leg.priceSource, 'source_book');
  assert.equal(leg.quotedAt, body.source.reviewedAt);
});

test('gap 12: a voided leg is reported as void, not counted in the code', async () => {
  const id = '922001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Void', sgn: 'Home', odds: 2, key: 'S_VOID' })],
    fixtures: [sportyFixture({ id })],
    markets: [resultMarket()],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.equal(leg.status, 'void');
  assert.equal(body.resolution.matched, 0);
  assert.equal(body.resolution.unmatched, 1);
  assert.equal(body.source.book, 'Bet9ja');
});

test('a skipped leg carries alternatives decoded into family, side and line', async () => {
  const id = '923001';
  const stub = stubFetch({
    legs: [bet9jaLeg({ id, market: 'Corners Over/Under', sgn: 'Over', odds: 1.9, key: 'S_COR@9.5' })],
    fixtures: [sportyFixture({ id })],
    // A nearer corner line is priced, so the 9.5 leg cannot carry but has a swap.
    markets: [totalsMarket({ id: '5', desc: 'Total Corners', total: 8.5, prefix: 'q' })],
  });

  const { body } = await withFetch(stub.handler, () => convertEnvelope(CODE));
  const [leg] = body.legs;
  assert.equal(leg.status, 'skipped');
  assert.ok(leg.reason, 'the skip has a reason');
  assert.ok(leg.alternatives.length, 'a replacement is offered');
  const [alt] = leg.alternatives;
  assert.equal(alt.family, 'corners');
  assert.equal(alt.side, 'over');
  assert.equal(alt.line.value, 8.5);
  assert.equal(alt.line.kind, 'half');
  assert.equal(body.skipped.length, 1);
});
