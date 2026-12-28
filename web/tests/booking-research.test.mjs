import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { h2hRecordForTeam, marketGuideFor, marketModel, parseAskTrimRequest } from '../worker.js';
import { createLedger } from '../ledger.js';
import { createMemoryStore } from '../tipsters.js';

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

async function oddsWithTeamCatalog({ sport, homeTeamName, awayTeamName, catalogs }) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      return jsonResponse({
        data: {
          tournaments: [
            {
              events: [
                {
                  eventId: `sr:match:${sport === 'ukraine' ? 990101 : 990102}`,
                  homeTeamName,
                  awayTeamName,
                  estimateStartTime: Date.now() + 86_400_000,
                  markets: [
                    {
                      id: '1',
                      outcomes: [
                        { desc: 'home', odds: '1.50' },
                        { desc: 'draw', odds: '3.50' },
                        { desc: 'away', odds: '5.00' },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/ukr.1/teams')) return new Response(null, { status: 404 });
    const catalog = Object.entries(catalogs).find(([league]) => url.pathname.endsWith(`/${league}/teams`));
    if (catalog) {
      return jsonResponse({
        sports: [
          {
            leagues: [
              {
                teams: catalog[1].map((team) => ({ team })),
              },
            ],
          },
        ],
      });
    }
    return jsonResponse({});
  };

  try {
    const response = await worker.fetch(new Request(`https://sport-analyst.example/api/odds?sport=${sport}`), {});
    assert.equal(response.status, 200);
    return response.json();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('head-to-head record counts wins, draws and losses only for the matched team id', () => {
  const record = h2hRecordForTeam(
    [
      { homeId: '10', awayId: '20', homeScore: 2, awayScore: 0 },
      { homeId: '20', awayId: '10', homeScore: 1, awayScore: 1 },
      { homeId: '10', awayId: '20', homeScore: 0, awayScore: 1 },
      { homeId: '30', awayId: '20', homeScore: 3, awayScore: 0 },
      { homeId: '10', awayId: '20', homeScore: null, awayScore: 0 },
    ],
    10,
  );

  assert.deepEqual(record, { wins: 1, draws: 1, losses: 1, meetings: 3 });
});

test('Ukrainian team logos fall back to UEFA team lists when ESPN has no domestic list', async () => {
  const data = await oddsWithTeamCatalog({
    sport: 'ukraine',
    homeTeamName: 'Shakhtar D',
    awayTeamName: 'Dynamo Kyiv',
    catalogs: {
      'uefa.champions': [
        {
          displayName: 'Shakhtar Donetsk',
          logos: [{ href: 'https://logos.example/shakhtar.png' }],
        },
      ],
      'uefa.europa': [],
    },
  });

  assert.equal(data.events[0].home.logo, 'https://logos.example/shakhtar.png');
});

test('logo lookup matches Lillestroem to ESPN Lillestrom', async () => {
  const data = await oddsWithTeamCatalog({
    sport: 'norway',
    homeTeamName: 'Lillestroem SK',
    awayTeamName: 'Bodo/Glimt',
    catalogs: {
      'nor.1': [
        {
          displayName: 'Lillestrom',
          logos: [{ href: 'https://logos.example/lillestrom.png' }],
        },
      ],
    },
  });

  assert.equal(data.events[0].home.logo, 'https://logos.example/lillestrom.png');
});

test('special-market guides retain the book rule and avoid unsupported full-time proxies', () => {
  const settlementGuide =
    'If two goals are scored by minute 30, the selection wins; otherwise normal full-time totals apply.';
  const guide = marketGuideFor('Over/Under - Early Goals', settlementGuide);
  assert.equal(guide.key, 'early-goals');
  assert.equal(guide.settlementGuide, settlementGuide);

  const early = marketModel(
    {
      market: 'Over/Under - Early Goals',
      selection: 'Over 2.5',
      specifier: 'minsnr=30|total=2.5',
    },
    null,
    null,
    null,
  );
  assert.equal(early.probability, undefined);
  assert.match(early.reason, /minute-level goal timing/);

  const halves = marketModel({ market: 'Both Halves Under 1.5', selection: 'No' }, null, null, null);
  assert.equal(halves.probability, undefined);
  assert.match(halves.reason, /each half separately/);

  const winHalf = marketModel({ market: 'Away Team to Win Either Half', selection: 'Away' }, null, null, null);
  assert.equal(winHalf.probability, undefined);
  assert.match(winHalf.reason, /outscored its opponent in either half/);

  const bounds = marketModel({ market: 'Goal Bounds', selection: '3-5+' }, null, null, null);
  assert.equal(bounds.probability, undefined);
  assert.match(bounds.reason, /settlement meaning/);
});

test('combined-market models preserve OR complements and require both double-chance conditions', () => {
  const event = { home: { name: 'Home FC' }, away: { name: 'Away FC' } };
  const context = {
    form: {
      home: { results: [{ score: '2-0' }, { score: '1-0' }, { score: '2-1' }] },
      away: { results: [{ score: '1-2' }, { score: '0-1' }, { score: '0-0' }] },
    },
  };
  const yes = marketModel({ market: 'Away Team to Win or Over 2.5', selection: 'Yes' }, event, context, null);
  const no = marketModel({ market: 'Away Team to Win or Over 2.5', selection: 'No' }, event, context, null);
  assert.ok(Number.isFinite(yes.probability));
  assert.ok(Number.isFinite(no.probability));
  assert.ok(Math.abs(yes.probability + no.probability - 1) < 1e-10);

  const combined = marketModel(
    {
      market: 'Double Chance & Over/Under',
      selection: 'Home/Away & Over 2.5',
    },
    event,
    context,
    null,
  );
  assert.equal(combined.label, 'home/away & over 2.5');
  assert.ok(Number.isFinite(combined.probability));
  assert.ok(combined.probability >= 0 && combined.probability <= 1);
});

test('QRD8WL market families stay distinct and unsupported statistics remain unpriced', () => {
  assert.equal(marketGuideFor('2nd Half - Over/Under').key, 'second-half');
  assert.equal(marketGuideFor('Excluded Number of Goals - First Half').key, 'excluded-goals');
  assert.equal(marketGuideFor('Double Chance - 1UP').key, 'one-up');
  assert.equal(marketGuideFor('Shots Over/Under').key, 'shots-total');
  assert.equal(marketGuideFor('Home Team To Score 3 or More Goals in a Row').key, 'three-in-a-row');

  const shots = marketModel({ market: 'Shots Over/Under', selection: 'Over 24.5' }, null, null, null);
  assert.equal(shots.probability, undefined);
  assert.match(shots.reason, /form feed has no data/);
});

test('Ask parses a slip-trim command as a target-odds operation, not a new build', () => {
  assert.deepEqual(parseAskTrimRequest('QRD8WL trim this down to the best 20 odds'), {
    code: 'QRD8WL',
    target: 20,
    cap: false,
  });
  assert.equal(parseAskTrimRequest('Build me a 20 odds football slip'), null);
});

test('Ask routes a booking-code trim request through the slip trimmer and returns loaded results', async () => {
  const originalFetch = globalThis.fetch;
  const ids = ['sr:match:70101', 'sr:match:70102'];
  const selections = ids.map((eventId) => ({ eventId, marketId: '1', outcomeId: '1', specifier: null }));
  const outcomes = ids.map((eventId, index) => ({
    eventId,
    homeTeamName: `Home ${index + 1}`,
    awayTeamName: `Away ${index + 1}`,
    estimateStartTime: Date.now() + 86_400_000,
    markets: [
      {
        id: '1',
        desc: 'Match Result',
        outcomes: [
          { id: '1', desc: 'home', odds: '1.50' },
          { id: '2', desc: 'draw', odds: '4.00' },
          { id: '3', desc: 'away', odds: '8.00' },
        ],
      },
    ],
  }));
  const tree = outcomes[0].markets;
  let createdSelections = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/QRD8WL')) {
      return jsonResponse({
        bizCode: 10000,
        data: { ticket: { selections }, outcomes },
      });
    }
    if (url.pathname.endsWith('/event')) return jsonResponse({ data: { markets: tree } });
    if (url.pathname.endsWith('/orders/share')) {
      createdSelections = JSON.parse(init.body).selections;
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: 'TRIM20', ticket: { selections: createdSelections } },
      });
    }
    return jsonResponse({});
  };

  try {
    const response = await worker.fetch(
      new Request('https://sport-analyst.example/api/ask', {
        method: 'POST',
        headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'QRD8WL trim this down to the best 20 odds', sport: 'all' }),
      }),
      {},
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.match(data.answer, /2\.25 combined odds/);
    assert.match(data.answer, /did not reach the 20 target/);
    assert.equal(data.trim.kept.length, 2);
    assert.equal(data.trim.bookingCode.code, 'TRIM20');
    assert.deepEqual(createdSelections, selections);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('build chooses the highest-probability priced market, mints it, and refuses unavailable selections', async () => {
  const originalFetch = globalThis.fetch;
  // Two hours out, on that kickoff's own Lagos day, so the fixture is still
  // bookable whatever time the suite runs.
  const kickoff = Date.now() + 2 * 3_600_000;
  const today = new Date(kickoff + 3_600_000).toISOString().slice(0, 10);
  let rejectShare = false;
  let marketPreference = 'any';
  let submittedSelections = null;

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share')) {
      submittedSelections = JSON.parse(init.body).selections;
      if (rejectShare) {
        return jsonResponse({
          bizCode: 10000,
          isAvailable: false,
          data: {
            shareCode: 'UNSAFE',
            unavailableOutcomes: [{ outcomeId: '1' }],
            ticket: { selections: submittedSelections },
          },
        });
      }
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: {
          shareCode: 'AB12CD',
          shareURL: 'https://www.sportybet.com/ng/?shareCode=AB12CD',
          ticket: { selections: submittedSelections },
        },
      });
    }

    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      const marketId = url.searchParams.get('marketId');
      const fixture = {
        eventId: 'sr:match:98765432',
        estimateStartTime: kickoff,
        homeTeamName: 'Alpha United',
        awayTeamName: 'Beta Town',
        markets: [
          {
            id: '1',
            outcomes: [
              { desc: 'home', odds: '1.50' },
              { desc: 'draw', odds: '4.00' },
              { desc: 'away', odds: '8.00' },
            ],
          },
        ],
      };
      // The streak market is read from the bulk feed, as on the live site.
      const streakFixture = {
        ...fixture,
        markets: [
          {
            id: '60020',
            desc: 'Any Team To Score 3 or More Goals in a Row',
            outcomes: [
              { id: '74', desc: 'Yes', odds: '7.00' },
              { id: '76', desc: 'No', odds: '1.10' },
            ],
          },
        ],
      };
      const event =
        marketId === '60020'
          ? [streakFixture]
          : url.searchParams.get('tournamentId') === 'sr:tournament:17'
            ? [fixture]
            : [];
      return jsonResponse({ data: { tournaments: [{ events: event }] } });
    }

    if (url.pathname.endsWith('/event')) {
      return jsonResponse({
        data: {
          markets: [
            {
              id: '1',
              desc: 'Match Result',
              outcomes: [
                { id: '1', desc: 'home', odds: '1.50' },
                { id: '2', desc: 'draw', odds: '4.00' },
                { id: '3', desc: 'away', odds: '8.00' },
              ],
            },
            {
              id: '10',
              desc: 'Double Chance',
              outcomes: [
                { id: '9', desc: 'Home or Draw', odds: '1.25' },
                { id: '10', desc: 'Home or Away', odds: '1.55' },
                { id: '11', desc: 'Draw or Away', odds: '2.70' },
              ],
            },
            {
              id: '11',
              desc: 'Draw No Bet',
              outcomes: [
                { id: '4', desc: 'Home', odds: '1.30' },
                { id: '5', desc: 'Away', odds: '3.50' },
              ],
            },
            {
              id: '19',
              desc: 'Alpha United Over/Under',
              specifier: 'total=0.5',
              outcomes: [
                { id: '12', desc: 'Over 0.5', odds: '1.15' },
                { id: '13', desc: 'Under 0.5', odds: '5.00' },
              ],
            },
            {
              // Reads like a team total but is cards: never a leg.
              id: '900304',
              desc: 'Home Team Total Bookings',
              specifier: 'total=0.5',
              outcomes: [
                { id: '12', desc: 'Over 0.5', odds: '1.01' },
                { id: '13', desc: 'Under 0.5', odds: '15.00' },
              ],
            },
            {
              id: '882',
              desc: 'Any Team to Score 3 Goals in a Row',
              outcomes: [
                { id: 'yes', desc: 'Yes', odds: '7.00' },
                { id: 'no', desc: 'No', odds: '1.10' },
              ],
            },
            {
              // Shorter home-only No: allowed only when the any-team market is absent.
              id: '8821',
              desc: 'Home Team To Score 3 or More Goals in a Row',
              outcomes: [
                { id: 'yes', desc: 'Yes', odds: '12.00' },
                { id: 'no', desc: 'No', odds: '1.04' },
              ],
            },
          ],
        },
      });
    }

    if (url.pathname.endsWith('/scoreboard')) return jsonResponse({ events: [] });
    return jsonResponse({});
  };

  const ledgerStore = createMemoryStore();
  const build = async () => {
    const response = await worker.fetch(
      new Request('https://sport-analyst.example/api/build', {
        method: 'POST',
        headers: {
          origin: 'https://sport-analyst.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ target: 1.2, day: today, marketPreference }),
      }),
      { TIPSTER_STORE: ledgerStore },
    );
    assert.equal(response.status, 200);
    return response.json();
  };

  try {
    const buildStarted = Date.now();
    const result = await build();
    assert.deepEqual(result.bookingCode, {
      code: 'AB12CD',
      url: '/go/sportybet/AB12CD',
    });
    assert.equal(result.picks[0].market, 'Double Chance');
    assert.equal(result.picks[0].pick, 'Home or Draw');
    assert.equal(result.picks[0].fair, 88);
    assert.ok(Date.parse(result.picks[0].oddsUpdated) >= buildStarted);
    assert.equal(result.reachedTarget, true);
    assert.deepEqual(submittedSelections, [
      {
        eventId: 'sr:match:98765432',
        marketId: '10',
        specifier: null,
        outcomeId: '9',
      },
    ]);
    assert.match(result.bookingCodeMessage, /Bet9ja, BetKing, GokaBet, 1xBet/);

    // The build is written to the prediction ledger: the picked leg and the
    // options it was chosen over, with the fixture's wider market.
    const ledgerRows = await createLedger({ store: ledgerStore, fetchResults: async () => [] }).rows();
    const pickedRow = ledgerRows.find((row) => row.picked);
    assert.equal(pickedRow.selection.marketId, '10');
    assert.equal(pickedRow.fair, 0.88);
    assert.equal(pickedRow.result, 'pending');
    assert.equal(pickedRow.fixture.home, 'Alpha United');
    assert.ok(pickedRow.fixture.market.home > 0.6);
    assert.ok(
      ledgerRows.some((row) => !row.picked),
      'unpicked options are logged too',
    );

    marketPreference = 'draw-no-bet';
    const dnb = await build();
    assert.equal(dnb.picks[0].market, 'Draw No Bet');
    assert.equal(dnb.picks[0].pick, 'Home');
    assert.equal(dnb.picks[0].probabilityType, 'chance of avoiding a loss, including a draw refund');
    assert.equal(submittedSelections[0].marketId, '11');

    marketPreference = 'team-to-score';
    const teamToScore = await build();
    assert.equal(teamToScore.picks[0].market, 'Alpha United Over/Under');
    assert.equal(teamToScore.picks[0].pick, 'Over 0.5');
    assert.equal(submittedSelections[0].marketId, '19');

    marketPreference = 'three-in-a-row-no';
    const streak = await build();
    assert.equal(streak.picks[0].market, 'Any Team To Score 3 or More Goals in a Row');
    assert.equal(streak.picks[0].pick, 'No');
    assert.equal(submittedSelections[0].marketId, '60020');

    marketPreference = 'any';
    rejectShare = true;
    const originalError = console.error;
    console.error = () => {};
    let rejected;
    try {
      rejected = await build();
    } finally {
      console.error = originalError;
    }
    assert.equal(rejected.bookingCode, null);
    assert.match(rejected.bookingCodeMessage, /could not make every selected outcome available/i);
    assert.doesNotMatch(JSON.stringify(rejected.bookingCode), /UNSAFE/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('health lists the supplemental research competitions without adding them to the feed set', async () => {
  const response = await worker.fetch(new Request('https://sport-analyst.example/api/health'), {});
  const data = await response.json();
  const keys = ['portugal', 'turkey', 'scotland', 'austria', 'switzerland', 'denmark', 'sweden', 'poland'];

  for (const key of keys) assert.ok(data.leagues[key], `${key} should be available for slip research`);
  assert.equal(
    data.football.some((league) => keys.includes(league.key)),
    false,
  );
});

test('Ask answers broad sports questions with conversation history and no selected fixture', async () => {
  const originalFetch = globalThis.fetch;
  let submittedMessages;
  let submitted;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/scoreboard')) return jsonResponse({ events: [] });
    if (url.host === 'api.groq.com' && url.pathname === '/openai/v1/chat/completions') {
      assert.equal(init.headers.authorization, 'Bearer test-key');
      submitted = JSON.parse(init.body || '{}');
      submittedMessages = submitted.messages;
      return jsonResponse({
        id: 'chatcmpl_test',
        object: 'chat.completion',
        model: submitted.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'No upcoming NBA fixtures were returned by the feed.' },
            finish_reason: 'stop',
          },
        ],
      });
    }
    return jsonResponse({});
  };

  try {
    const response = await worker.fetch(
      new Request('https://sport-analyst.example/api/ask', {
        method: 'POST',
        headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
        body: JSON.stringify({
          question: 'Which NBA games are available today?',
          sport: 'nba',
          history: [
            { role: 'user', content: 'I am looking at basketball.' },
            { role: 'assistant', content: 'I will check NBA fixtures.' },
          ],
        }),
      }),
      { GROQ_API_KEY: 'test-key' },
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.match(data.answer, /No upcoming NBA fixtures/);
    assert.ok(Array.isArray(submittedMessages));
    assert.equal(submitted.model, 'openai/gpt-oss-120b');
    assert.equal(submitted.reasoning_effort, 'medium');
    assert.ok(submitted.max_completion_tokens > 0);
    assert.equal(submittedMessages[0].role, 'system');
    assert.match(submittedMessages[0].content, /Sport Analyst/);
    assert.equal(submittedMessages[1].role, 'user');
    assert.equal(submittedMessages[2].role, 'assistant');
    assert.match(submittedMessages[3].content, /currentFixtures/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SportyBet code conversion reissues the exact source selections', async () => {
  const originalFetch = globalThis.fetch;
  const selection = { eventId: 'sr:match:12345', marketId: '18', specifier: 'total=2.5', outcomeId: '12' };
  let sharedSelection = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/SRC123')) {
      return jsonResponse({
        bizCode: 10000,
        data: {
          ticket: { selections: [selection] },
          outcomes: [
            {
              eventId: selection.eventId,
              homeTeamName: 'Alpha',
              awayTeamName: 'Beta',
              estimateStartTime: Date.now() + 86_400_000,
              markets: [{ id: '18', outcomes: [{ id: '12', desc: 'Over 2.5', odds: '1.9' }] }],
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/orders/share')) {
      sharedSelection = JSON.parse(init.body).selections;
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: 'NEW123', ticket: { selections: sharedSelection } },
      });
    }
    return jsonResponse({});
  };

  try {
    const response = await worker.fetch(
      new Request('https://sport-analyst.example/api/convert-code', {
        method: 'POST',
        headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'https://www.sportybet.com/ng/?shareCode=SRC123', target: 'sportybet' }),
      }),
      {},
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.bookingCode.code, 'NEW123');
    assert.deepEqual(data.legsList, [
      {
        event: 'Alpha v Beta',
        market: null,
        selection: 'Over 2.5',
        odds: 1.9,
      },
    ]);
    assert.deepEqual(sharedSelection, [selection]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('combining SportyBet codes deduplicates selections and creates a new code', async () => {
  const originalFetch = globalThis.fetch;
  const first = { eventId: 'sr:match:10001', marketId: '1', specifier: null, outcomeId: '1' };
  const second = { eventId: 'sr:match:10002', marketId: '1', specifier: null, outcomeId: '2' };
  let mintedSelections = null;
  const source = (selection, team) => ({
    bizCode: 10000,
    data: {
      ticket: { selections: [selection] },
      outcomes: [
        {
          eventId: selection.eventId,
          homeTeamName: `${team} Home`,
          awayTeamName: `${team} Away`,
          estimateStartTime: Date.now() + 86_400_000,
          markets: [{ id: selection.marketId, outcomes: [{ id: selection.outcomeId, desc: 'home', odds: '2.0' }] }],
        },
      ],
    },
  });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/AAA111')) return jsonResponse(source(first, 'A'));
    if (url.pathname.endsWith('/orders/share/BBB222')) return jsonResponse(source(first, 'A'));
    if (url.pathname.endsWith('/orders/share/CCC333')) return jsonResponse(source(second, 'C'));
    if (url.pathname.endsWith('/orders/share')) {
      mintedSelections = JSON.parse(init.body).selections;
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: 'MERGE1', ticket: { selections: mintedSelections } },
      });
    }
    return jsonResponse({});
  };

  try {
    const request = (previewOnly) =>
      worker.fetch(
        new Request('https://sport-analyst.example/api/combine', {
          method: 'POST',
          headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
          body: JSON.stringify({ codes: ['AAA111', 'BBB222', 'CCC333'], previewOnly }),
        }),
        {},
      );
    const previewResponse = await request(true);
    assert.equal(previewResponse.status, 200);
    const preview = await previewResponse.json();
    assert.equal(preview.preview, true);
    assert.equal(preview.bookingCode, null);
    assert.equal(mintedSelections, null);
    assert.equal(preview.legs.length, 2);
    assert.deepEqual(preview.duplicates, ['A Home v A Away']);

    const response = await request(false);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.bookingCode.code, 'MERGE1');
    assert.equal(data.legs.length, 2);
    assert.deepEqual(data.duplicates, ['A Home v A Away']);
    assert.deepEqual(mintedSelections, [first, second]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('non-SportyBet destinations fail clearly without minting a code', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('must not contact bookmaker');
  };
  try {
    const response = await worker.fetch(
      new Request('https://sport-analyst.example/api/convert-code', {
        method: 'POST',
        headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'SRC123', target: 'bet9ja' }),
      }),
      {},
    );
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Bet9ja, BetKing, GokaBet and 1xBet/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('trim creates a new code from the exact kept SportyBet selection', async () => {
  const originalFetch = globalThis.fetch;
  const selection = { eventId: 'sr:match:55555', marketId: '1', specifier: null, outcomeId: '1' };
  let mintedSelections = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/TRIM1')) {
      return jsonResponse({
        bizCode: 10000,
        data: {
          ticket: { selections: [selection] },
          outcomes: [
            {
              eventId: selection.eventId,
              homeTeamName: 'Alpha',
              awayTeamName: 'Beta',
              estimateStartTime: Date.now() + 86_400_000,
              markets: [
                {
                  id: '1',
                  desc: '1X2',
                  outcomes: [
                    { id: '1', desc: 'home', odds: '1.50' },
                    { id: '2', desc: 'draw', odds: '4.00' },
                    { id: '3', desc: 'away', odds: '8.00' },
                  ],
                },
              ],
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/event')) {
      return jsonResponse({
        data: {
          markets: [
            {
              id: '1',
              desc: '1X2',
              outcomes: [
                { id: '1', desc: 'home', odds: '1.50' },
                { id: '2', desc: 'draw', odds: '4.00' },
                { id: '3', desc: 'away', odds: '8.00' },
              ],
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/orders/share')) {
      mintedSelections = JSON.parse(init.body).selections;
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: 'TRIM2', ticket: { selections: mintedSelections } },
      });
    }
    return jsonResponse({});
  };

  try {
    const response = await worker.fetch(
      new Request('https://sport-analyst.example/api/trim', {
        method: 'POST',
        headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'TRIM1', target: 1.2 }),
      }),
      {},
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.bookingCode.code, 'TRIM2');
    assert.deepEqual(mintedSelections, [selection]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('trim keeps a slip above 20 legs and still creates a SportyBet code under the share-code limit', async () => {
  const originalFetch = globalThis.fetch;
  const selections = Array.from({ length: 24 }, (_, index) => ({
    eventId: `sr:match:${80001 + index}`,
    marketId: '1',
    specifier: null,
    outcomeId: '1',
  }));
  const markets = [
    {
      id: '1',
      desc: '1X2',
      outcomes: [
        { id: '1', desc: 'home', odds: '1.50' },
        { id: '2', desc: 'draw', odds: '4.00' },
        { id: '3', desc: 'away', odds: '6.00' },
      ],
    },
  ];
  let mintedSelections = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/TRIM40')) {
      return jsonResponse({
        bizCode: 10000,
        data: {
          ticket: { selections },
          outcomes: selections.map((selection) => ({
            eventId: selection.eventId,
            homeTeamName: `Home ${selection.eventId.slice(-3)}`,
            awayTeamName: `Away ${selection.eventId.slice(-3)}`,
            estimateStartTime: Date.now() + 86_400_000,
            markets,
          })),
        },
      });
    }
    if (url.pathname.endsWith('/event')) return jsonResponse({ data: { markets } });
    if (url.pathname.endsWith('/orders/share')) {
      mintedSelections = JSON.parse(init.body).selections;
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: 'TRIM40B', ticket: { selections: mintedSelections } },
      });
    }
    return jsonResponse({});
  };

  try {
    const response = await worker.fetch(
      new Request('https://sport-analyst.example/api/trim', {
        method: 'POST',
        headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'TRIM40', target: 12000 }),
      }),
      {},
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.kept.length, 24);
    assert.ok(data.kept.length > 20 && data.kept.length <= 40);
    assert.equal(data.bookingCode.code, 'TRIM40B');
    assert.deepEqual(mintedSelections, selections);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('trim offers the fixture most likely mainstream pick when the leg has no cover swap', async () => {
  const originalFetch = globalThis.fetch;
  const selection = { eventId: 'sr:match:90001', marketId: '18', specifier: 'total=2.5', outcomeId: '12' };
  const markets = [
    {
      id: '1',
      desc: '1X2',
      outcomes: [
        { id: '1', desc: 'Home', odds: '1.50' },
        { id: '2', desc: 'Draw', odds: '4.00' },
        { id: '3', desc: 'Away', odds: '6.00' },
      ],
    },
    {
      id: '18',
      desc: 'Over/Under',
      specifier: 'total=2.5',
      outcomes: [
        { id: '12', desc: 'Over 2.5', odds: '1.55' },
        { id: '13', desc: 'Under 2.5', odds: '2.40' },
      ],
    },
  ];
  let mintedSelections = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/TRIMML')) {
      return jsonResponse({
        bizCode: 10000,
        data: {
          ticket: { selections: [selection] },
          outcomes: [
            {
              eventId: selection.eventId,
              homeTeamName: 'Alpha',
              awayTeamName: 'Beta',
              estimateStartTime: Date.now() + 86_400_000,
              markets,
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/event')) return jsonResponse({ data: { markets } });
    if (url.pathname.endsWith('/orders/share')) {
      mintedSelections = JSON.parse(init.body).selections;
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: 'TRIMSW', ticket: { selections: mintedSelections } },
      });
    }
    return jsonResponse({});
  };

  try {
    const response = await worker.fetch(
      new Request('https://sport-analyst.example/api/trim', {
        method: 'POST',
        headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'TRIMML', target: 1.2 }),
      }),
      {},
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.swapped.length, 1);
    assert.equal(data.swapped[0].from.selection, 'Over 2.5');
    assert.equal(data.swapped[0].to.market, '1X2');
    assert.equal(data.swapped[0].to.selection, 'Home');
    assert.equal(data.swapped[0].to.odds, 1.5);
    assert.match(data.swapped[0].why, /de-vig/);
    assert.deepEqual(mintedSelections, [{ eventId: 'sr:match:90001', marketId: '1', specifier: null, outcomeId: '1' }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a leg the destination cannot carry gets closest real swaps and can be rebuilt', async () => {
  const originalFetch = globalThis.fetch;
  // The source leg names its market but has no outcome id, so it cannot carry over.
  const selection = { eventId: 'sr:match:70001', marketId: '18', odds: '1.85' };
  let minted = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/SRC777')) {
      return jsonResponse({
        bizCode: 10000,
        data: {
          ticket: { selections: [selection] },
          outcomes: [
            {
              eventId: 'sr:match:70001',
              homeTeamName: 'Alpha',
              awayTeamName: 'Beta',
              estimateStartTime: Date.now() + 86_400_000,
              markets: [{ id: '18', desc: 'Total Goals', outcomes: [{ id: '12', desc: 'Over 2.5', odds: '1.95' }] }],
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/event')) {
      return jsonResponse({
        data: {
          markets: [
            {
              id: '18',
              desc: 'Total Goals',
              specifier: 'total=2.5',
              outcomes: [
                { id: '12', desc: 'Over 2.5', odds: '1.95' },
                { id: '13', desc: 'Under 2.5', odds: '1.87' },
              ],
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/orders/share')) {
      minted = JSON.parse(init.body).selections;
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: 'SWAP01', ticket: { selections: minted } },
      });
    }
    return jsonResponse({});
  };

  try {
    const post = (body) =>
      worker.fetch(
        new Request('https://sport-analyst.example/api/convert-code', {
          method: 'POST',
          headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        {},
      );

    const response = await post({ code: 'SRC777', target: 'sportybet' });
    assert.equal(response.status, 422);
    const data = await response.json();
    assert.equal(data.skipped.length, 1);
    assert.equal(data.skipped[0].eventId, 'sr:match:70001');
    assert.ok(data.skipped[0].alternatives.length >= 2);
    assert.equal(data.skipped[0].alternatives[0].marketId, '18');
    assert.equal(data.skipped[0].alternatives[0].reason, 'Same market');
    assert.equal(minted, null);

    const swapped = await post({
      code: 'SRC777',
      target: 'sportybet',
      swaps: [
        {
          index: 0,
          eventId: 'sr:match:70001',
          marketId: '18',
          outcomeId: '13',
          specifier: 'total=2.5',
          market: 'Total Goals',
          selection: 'Under 2.5',
          odds: 1.87,
        },
      ],
    });
    assert.equal(swapped.status, 200);
    const swappedData = await swapped.json();
    assert.equal(swappedData.bookingCode.code, 'SWAP01');
    assert.equal(swappedData.partial, false);
    assert.deepEqual(minted, [{ eventId: 'sr:match:70001', marketId: '18', outcomeId: '13', specifier: 'total=2.5' }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
