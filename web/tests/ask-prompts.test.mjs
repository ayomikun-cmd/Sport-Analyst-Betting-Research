import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  analyseBooks,
  askCodeIn,
  askOddsTarget,
  parseAskConvert,
  parseAskBuildRequest,
  parseAskTipster,
  parseAskTrimRequest,
} from '../worker.js';

test('bookmaker margin is one per book, not one per outcome', () => {
  // 1/2.1 + 1/3.4 + 1/3.6 = 1.0481 -> 4.81% margin.
  const result = analyseBooks([{ book: 'A', home: 2.1, draw: 3.4, away: 3.6 }], true);
  assert.ok(Math.abs(result.averageMargin - 0.0481) < 0.0005, String(result.averageMargin));
  const two = analyseBooks(
    [
      { book: 'A', home: 2.1, draw: 3.4, away: 3.6 },
      { book: 'B', home: 2.0, draw: 3.3, away: 3.9 },
    ],
    true,
  );
  const marginB = 1 / 2.0 + 1 / 3.3 + 1 / 3.9 - 1;
  assert.ok(Math.abs(two.averageMargin - (0.0481 + marginB) / 2) < 0.0005);
});

test('odds targets survive common spellings', () => {
  assert.equal(askOddsTarget('give me 50-0dds soccer today'), 50);
  assert.equal(askOddsTarget('give me 50 odds'), 50);
  assert.equal(askOddsTarget('5odds please'), 5);
  assert.equal(askOddsTarget('trim to 1k odds'), 1000);
  assert.equal(askOddsTarget('safest 2.5 combined odds'), 2.5);
  assert.equal(askOddsTarget('over 2.5 goals'), null);
});

test('Ask parses a Friday-to-Sunday build request without treating weekdays as team names', () => {
  const parsed = parseAskBuildRequest('build a game from Friday to Sunday with about 200 odds', {
    now: Date.parse('2026-12-03T12:00:00Z'),
  });
  assert.deepEqual(parsed, {
    target: 200,
    marketPreference: 'any',
    startDay: '2026-12-04',
    endDay: '2026-12-06',
  });
});

test('a 50-game card slip is parsed by leg count, not by odds', () => {
  const parsed = parseAskBuildRequest('build a 50 game slip of both teams to receive a card', {
    now: Date.parse('2026-12-12T12:00:00Z'),
  });
  assert.equal(parsed.legs, 50);
  assert.equal(parsed.marketPreference, 'both-teams-card');
  // A card market is not a target build, so an odds number is not required.
  assert.equal(parseAskBuildRequest('build a slip of both teams to receive a card'), null);
});

test('card legs can be asked for by minimum chance instead of a leg count', () => {
  const parsed = parseAskBuildRequest('build both teams to receive a card legs at 65% and up', {
    now: Date.parse('2026-12-12T12:00:00Z'),
  });
  assert.deepEqual(parsed, { target: 1.2, marketPreference: 'both-teams-card', minChance: 65 });
  const ranged = parseAskBuildRequest('give me card legs at least 70 percent tomorrow', {
    now: Date.parse('2026-12-12T12:00:00Z'),
  });
  assert.equal(ranged.minChance, 70);
  assert.equal(ranged.marketPreference, 'both-teams-card');
  assert.equal(ranged.startDay, '2026-12-13');
  assert.equal(ranged.legs, undefined);
});

test('Ask builds card legs from a minimum chance without a leg count', async () => {
  const { default: isolatedWorker } = await import('../worker.js?card-min-chance');
  const originalFetch = globalThis.fetch;
  const tomorrow = lagosDay(Date.now() + 86_400_000);
  const kickoff = Date.parse(`${tomorrow}T12:00:00Z`) - 3_600_000;
  const cardEvent = (id, fair) => ({
    eventId: `sr:match:card-${id}`,
    homeTeamName: `Card Home ${id}`,
    awayTeamName: `Card Away ${id}`,
    estimateStartTime: kickoff + id * 60_000,
    sport: { category: { name: 'England', tournament: { name: 'Premier League' } } },
    markets: [
      {
        id: '1',
        outcomes: [
          { desc: 'Home', odds: '1.50' },
          { desc: 'Draw', odds: '4.00' },
          { desc: 'Away', odds: '7.00' },
        ],
      },
      {
        id: '800508',
        desc: 'Both Teams to Receive a Card',
        outcomes: [
          { id: String(70 + id), desc: 'Yes', odds: String(Number((1 / fair).toFixed(2))), probability: fair },
          { id: String(80 + id), desc: 'No', odds: '3.50', probability: 1 - fair },
        ],
      },
    ],
  });
  const events = [cardEvent(1, 0.72), cardEvent(2, 0.69), cardEvent(3, 0.58)];
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      if (url.searchParams.get('marketId') === '800508') {
        return new Response(JSON.stringify({ data: { tournaments: [{ events }] } }));
      }
      if (url.searchParams.get('tournamentId')) return new Response(JSON.stringify({ data: { tournaments: [] } }));
      return new Response(JSON.stringify({ data: { totalNum: events.length, tournaments: [{ events }] } }));
    }
    return new Response('{}', { status: 503 });
  };
  try {
    const response = await isolatedWorker.fetch(
      new Request('https://sa.test/api/ask', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'build card legs at 65% and up tomorrow', sport: 'football' }),
      }),
      {},
    );
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.build.minChance, 65);
    assert.equal(data.build.minChanceRequested, true);
    assert.equal(data.build.picks.length, 2);
    assert.ok(data.build.picks.every((pick) => pick.fair >= 65));
    assert.equal(data.build.legsRequested, 2);
    assert.match(data.answer, /65%/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Ask parses shots and shots on target Over slips, including all games', () => {
  const now = Date.parse('2026-12-12T10:00:00Z');
  const shots = parseAskBuildRequest('build a 10 game slip of over shots tomorrow', { now });
  assert.equal(shots.marketPreference, 'shots-over');
  assert.equal(shots.legs, 10);
  assert.equal(shots.startDay, '2026-12-13');
  const all = parseAskBuildRequest('build over shots on target for all games tomorrow', { now });
  assert.equal(all.marketPreference, 'shots-on-target-over');
  assert.ok(all.legs >= 100, `expected an all-games cap, got ${all.legs}`);
  assert.equal(all.startDay, '2026-12-13');
  // An Under ask is not turned into an Over slip.
  assert.equal(parseAskBuildRequest('build 10 games of under shots on target', { now }), null);
});

test('a goalkeeper-save slip spans today and tomorrow when asked', () => {
  const parsed = parseAskBuildRequest(
    'generate a 50 game slip of each goalkeeper 1+ save in each half today and tomorrow',
    {
      now: Date.parse('2026-12-12T10:00:00Z'),
    },
  );
  assert.equal(parsed.legs, 50);
  assert.equal(parsed.marketPreference, 'each-keeper-save');
  assert.deepEqual([parsed.startDay, parsed.endDay], ['2026-12-12', '2026-12-13']);
});

test('codes are not confused with odds, books or tipster handles', () => {
  assert.equal(askCodeIn('convert 23C8KF9F to Bet9ja'), '23C8KF9F');
  assert.equal(askCodeIn('give me 50-0dds soccer'), '');
  assert.equal(askCodeIn('how has SureOdds247 done'), '');
  assert.equal(askCodeIn('put it on 1xbet'), '');
  assert.equal(askCodeIn('trim mag1nm to 10 odds'), 'MAG1NM');
});

test('trim understands limits and "this slip"', () => {
  assert.deepEqual(parseAskTrimRequest('trim this slip below 20 odds'), { needCode: true, target: 20, cap: true });
  assert.deepEqual(parseAskTrimRequest('trim this slip below 20 odds', { lastCode: 'mag1nm' }), {
    code: 'MAG1NM',
    target: 20,
    cap: true,
  });
  assert.deepEqual(parseAskTrimRequest('trim YKHY6X to 100 odds', { lastCode: 'MAG1NM' }), {
    code: 'YKHY6X',
    target: 100,
    cap: false,
  });
  assert.equal(parseAskTrimRequest('give me 10 odds'), null);
});

test('tipster record questions are recognised without catching team questions', () => {
  assert.deepEqual(parseAskTipster('how has SureOdds247 done this month'), { handle: 'SureOdds247' });
  assert.deepEqual(parseAskTipster('is @naijatips legit'), { handle: 'naijatips' });
  assert.ok(parseAskTipster('which tipster has the best record?'));
  assert.equal(parseAskTipster('how has Arsenal done this month'), null);
});

test('convert picks the code and destination, and ignores everyday "move"', () => {
  assert.deepEqual(parseAskConvert('convert 23C8KF9F to Bet9ja'), { code: '23C8KF9F', target: 'bet9ja' });
  assert.deepEqual(parseAskConvert('convert this to sporty', { lastCode: 'MAG1NM' }), {
    code: 'MAG1NM',
    target: 'sportybet',
  });
  assert.equal(parseAskConvert('will the odds move before kickoff?'), null);
});

async function ask(body) {
  const response = await worker.fetch(
    new Request('https://sa.test/api/ask', {
      method: 'POST',
      headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    {},
  );
  return { status: response.status, data: await response.json() };
}

test('Ask answers the Oddslane-style prompts without the AI', async () => {
  const tip = await ask({ question: 'how has SureOdds247 done this month' });
  assert.equal(tip.status, 200);
  assert.match(tip.data.answer, /SureOdds247's record/);

  const needCode = await ask({ question: 'trim this slip below 20 odds' });
  assert.match(needCode.data.answer, /Which slip\?.*below 20 odds/);

  const bet9ja = await ask({ question: 'convert 23C8KF9F to Bet9ja' });
  assert.match(bet9ja.data.answer, /can't create a Bet9ja code/);
  assert.deepEqual(bet9ja.data.convert, { code: '23C8KF9F', target: 'sportybet', run: false });

  const sporty = await ask({ question: 'convert it to SportyBet', lastCode: 'MAG1NM' });
  assert.deepEqual(sporty.data.convert, { code: 'MAG1NM', target: 'sportybet', run: true });
});

test('Ask rejects non-object and oversized JSON bodies with safe client errors', async () => {
  for (const body of [null, [], 'not-an-object']) {
    const response = await ask(body);
    assert.equal(response.status, 400);
    assert.match(response.data.error, /JSON object/i);
  }

  const oversized = await ask({ question: '💵'.repeat(1100) });
  assert.equal(oversized.status, 400);
  assert.match(oversized.data.error, /too large/i);
});

import { favouriteStrength, lagosDay } from '../worker.js';

test('lagosDay uses Nigerian time, not UTC', () => {
  assert.equal(lagosDay(Date.parse('2026-12-01T23:30:00Z')), '2026-12-02');
  assert.equal(lagosDay(Date.parse('2026-12-01T22:59:00Z')), '2026-12-01');
});

test('thin competitions are priced after senior ones', () => {
  const market = { consensus: { home: 0.7, draw: 0.2, away: 0.1 } };
  const senior = favouriteStrength({ market, leagueLabel: 'Germany · DFB Pokal' });
  const youth = favouriteStrength({ market, leagueLabel: 'International Youth · U19 European Championship, Women' });
  assert.ok(senior > youth);
});

test('the builder draws on every SportyBet football match that day and skips started ones', async (t) => {
  const originalFetch = globalThis.fetch;
  // Midday, so there is a rest of the day to build from whenever this runs.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(`${lagosDay(Date.now())}T11:00:00Z`) });
  const now = Date.now();
  const today = lagosDay(now);
  // Late kickoffs still on the same Lagos day as now.
  const dayEnd = Date.parse(`${today}T00:00:00Z`) - 3_600_000 + 86_400_000;
  const raw = (id, start, label, prices = ['1.30', '5.00', '9.00']) => ({
    eventId: `sr:match:${id}`,
    homeTeamName: `Home ${id}`,
    awayTeamName: `Away ${id}`,
    estimateStartTime: start,
    sport: { category: { name: 'Testland', tournament: { name: label } } },
    markets: [{ id: '1', outcomes: ['Home', 'Draw', 'Away'].map((desc, i) => ({ desc, odds: prices[i] })) }],
  });
  const upcoming = [
    raw(1, now - 30 * 60_000, 'Cup'), // already kicked off
    ...Array.from({ length: 14 }, (_, i) => raw(10 + i, Math.min(dayEnd - 60_000, now + (20 + i) * 60_000), 'Cup')),
    raw(99, dayEnd + 3 * 3_600_000, 'Cup'), // next day
  ];
  const urls = [];
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    urls.push(url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      if (url.searchParams.get('tournamentId')) return new Response(JSON.stringify({ data: { tournaments: [] } }));
      return new Response(JSON.stringify({ data: { totalNum: upcoming.length, tournaments: [{ events: upcoming }] } }));
    }
    return new Response('{}', { status: 503 });
  };
  try {
    const response = await worker.fetch(
      new Request('https://sa.test/api/build', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({ target: 3, day: today }),
      }),
      {},
    );
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.fixtures, 14);
    assert.ok(data.reachedTarget);
    assert.ok(data.picks.every((pick) => Number.isFinite(Date.parse(pick.oddsUpdated))));
    const ids = data.picks.map((pick) => pick.eventId);
    assert.ok(!ids.includes('sporty:sr:match:1'));
    assert.ok(!ids.includes('sporty:sr:match:99'));
    assert.ok(urls.some((url) => url.searchParams.get('todayGames') === 'true' || url.searchParams.get('timeline')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Ask builds a researched multi-sport shortlist when no sport is specified', async () => {
  const originalFetch = globalThis.fetch;
  const today = lagosDay(Date.now());
  const currentWeekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const fridayOffset = (5 - currentWeekday + 7) % 7;
  const start = new Date(`${today}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() + fridayOffset);
  const rawEvents = Array.from({ length: 3 }, (_, index) => {
    const kickoff = new Date(start);
    kickoff.setUTCDate(kickoff.getUTCDate() + index);
    return {
      eventId: `sr:match:weekend-${index}`,
      homeTeamName: `Home ${index}`,
      awayTeamName: `Away ${index}`,
      estimateStartTime: kickoff.getTime(),
      sport: { category: { name: 'Testland', tournament: { name: 'Cup' } } },
      markets: [
        {
          id: '1',
          outcomes: [
            { desc: 'Home', odds: '1.50' },
            { desc: 'Draw', odds: '5.00' },
            { desc: 'Away', odds: '9.00' },
          ],
        },
      ],
    };
  });
  const nbaEvents = Array.from({ length: 3 }, (_, index) => {
    const kickoff = new Date(start);
    kickoff.setUTCDate(kickoff.getUTCDate() + index);
    const prices = (home, away) => ({
      provider: { displayName: `Book ${home}` },
      moneyline: { home: { close: { odds: String(home) } }, away: { close: { odds: String(away) } } },
    });
    return {
      id: `nba-${index}`,
      date: kickoff.toISOString(),
      competitions: [
        {
          competitors: [
            { homeAway: 'home', team: { displayName: `NBA Home ${index}` } },
            { homeAway: 'away', team: { displayName: `NBA Away ${index}` } },
          ],
          odds: [prices('1.50', '2.70'), prices('1.55', '2.65')],
        },
      ],
    };
  });
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      const tournamentId = url.searchParams.get('tournamentId');
      if (tournamentId) {
        const events = tournamentId === 'sr:tournament:17' ? rawEvents : [];
        return new Response(JSON.stringify({ data: { tournaments: [{ events }] } }));
      }
    }
    if (url.pathname === '/apis/site/v2/sports/basketball/nba/scoreboard') {
      return new Response(JSON.stringify({ events: nbaEvents }));
    }
    if (url.pathname.endsWith('/scoreboard')) return new Response(JSON.stringify({ events: [] }));
    if (url.pathname.endsWith('/event')) {
      return new Response(
        JSON.stringify({
          data: {
            markets: [
              {
                id: '1',
                desc: 'Match result',
                outcomes: [
                  { id: '1', desc: 'Home', odds: '1.50' },
                  { id: '2', desc: 'Draw', odds: '5.00' },
                  { id: '3', desc: 'Away', odds: '9.00' },
                ],
              },
            ],
          },
        }),
      );
    }
    return new Response('{}', { status: 503 });
  };
  try {
    const response = await worker.fetch(
      new Request('https://sa.test/api/ask', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'build a game from Friday to Sunday with about 200 odds' }),
      }),
      {},
    );
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.build.startDay, lagosDay(start.getTime()));
    assert.equal(data.build.endDay, lagosDay(start.getTime() + 2 * 86_400_000));
    assert.equal(data.build.target, 200);
    assert.ok(data.build.picks.length > 0);
    assert.equal(data.build.reachedTarget, false);
    assert.deepEqual(new Set(data.build.picks.map((pick) => pick.sport)), new Set(['soccer', 'basketball']));
    assert.equal(data.build.bookingCode, null);
    assert.match(data.build.bookingCodeMessage, /not all verified as SportyBet-bookable/i);
    assert.match(data.answer, /Football \+ Basketball shortlist/i);
    assert.match(data.answer, /target was not reached/i);
    assert.match(data.answer, /combined odds/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('all-sports build uses the one priced sport and says so', async () => {
  const { default: isolatedWorker } = await import('../worker.js?all-sports-no-fallback');
  const originalFetch = globalThis.fetch;
  const day = lagosDay(Date.now() + 36 * 60 * 60 * 1000);
  const rawEvents = Array.from({ length: 3 }, (_, index) => ({
    eventId: `sr:match:football-only-${index}`,
    homeTeamName: `Home ${index}`,
    awayTeamName: `Away ${index}`,
    estimateStartTime: Date.parse(`${day}T14:00:00Z`) + index * 60 * 60 * 1000,
    sport: { category: { name: 'England', tournament: { name: 'Premier League' } } },
    markets: [
      {
        id: '1',
        outcomes: [
          { desc: 'Home', odds: '1.50' },
          { desc: 'Draw', odds: '5.00' },
          { desc: 'Away', odds: '9.00' },
        ],
      },
    ],
  }));
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      const events = url.searchParams.get('tournamentId') === 'sr:tournament:17' ? rawEvents : [];
      return new Response(JSON.stringify({ data: { tournaments: [{ events }] } }));
    }
    if (url.pathname.endsWith('/scoreboard')) return new Response(JSON.stringify({ events: [] }));
    return new Response('{}', { status: 503 });
  };
  try {
    const response = await isolatedWorker.fetch(
      new Request('https://sa.test/api/build', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({ target: 3, day, sport: 'all' }),
      }),
      {},
    );
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.picks.length, 3);
    assert.match(data.note, /only one sport had priced events/i);
    assert.equal(data.sport, 'football');
    // The slip comes from the normal football path, so it carries what a
    // football build carries: swap options per leg and the market picture.
    assert.equal(data.sportLabel, 'Football');
    for (const pick of data.picks) assert.ok(Array.isArray(pick.alternatives), JSON.stringify(pick));
    assert.ok(Array.isArray(data.leagueBreakdown) && data.leagueBreakdown.length > 0);
    assert.equal(typeof data.winChance, 'number');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a build says what share of the slips built here carried each leg', async () => {
  const { createMemoryStore } = await import('../tipsters.js');
  const { default: isolatedWorker } = await import('../worker.js?slip-share');
  const originalFetch = globalThis.fetch;
  const store = createMemoryStore();
  // Nine slips already went through the builder; this one makes ten.
  for (let index = 0; index < 9; index += 1) await store.incr('sport-analyst:slipshare:total');
  const day = lagosDay(Date.now() + 36 * 60 * 60 * 1000);
  const rawEvents = Array.from({ length: 3 }, (_, index) => ({
    eventId: `sr:match:slip-share-${index}`,
    homeTeamName: `Share Home ${index}`,
    awayTeamName: `Share Away ${index}`,
    estimateStartTime: Date.parse(`${day}T14:00:00Z`) + index * 60 * 60 * 1000,
    sport: { category: { name: 'England', tournament: { name: 'Premier League' } } },
    markets: [
      {
        id: '1',
        outcomes: [
          { desc: 'Home', odds: '1.50' },
          { desc: 'Draw', odds: '5.00' },
          { desc: 'Away', odds: '9.00' },
        ],
      },
    ],
  }));
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      const events = url.searchParams.get('tournamentId') === 'sr:tournament:17' ? rawEvents : [];
      return new Response(JSON.stringify({ data: { tournaments: [{ events }] } }));
    }
    if (url.pathname.endsWith('/scoreboard')) return new Response(JSON.stringify({ events: [] }));
    return new Response('{}', { status: 503 });
  };
  try {
    const response = await isolatedWorker.fetch(
      new Request('https://sa.test/api/build', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({ target: 3, day, sport: 'football' }),
      }),
      { TIPSTER_STORE: store },
    );
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.picks.length, 3);
    for (const pick of data.picks) {
      assert.equal(pick.slipSample, 10, JSON.stringify(pick));
      assert.equal(pick.slipShare, 10, JSON.stringify(pick));
    }
    assert.equal(await store.incr('sport-analyst:slipshare:total'), 11);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('build rejects invalid and overlong date windows before fetching fixtures', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Fixture feed should not be called for invalid dates');
  };
  try {
    for (const body of [
      { target: 20, startDay: '2026-12-08', endDay: '2026-12-07' },
      { target: 20, startDay: '2026-12-01', endDay: '2026-12-08' },
      { target: 20, startDay: '2026-02-31', endDay: '2026-03-01' },
    ]) {
      const response = await worker.fetch(
        new Request('https://sa.test/api/build', {
          method: 'POST',
          headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        {},
      );
      assert.equal(response.status, 400);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

import { pickSide, settleShareEvents } from '../worker.js';

test('pickSide reads positional 1X2 labels', () => {
  const event = { home: { name: 'Arsenal' }, away: { name: 'Chelsea' } };
  assert.equal(pickSide({ selection: '1' }, event), 'home');
  assert.equal(pickSide({ selection: 'X' }, event), 'draw');
  assert.equal(pickSide({ selection: '2' }, event), 'away');
  assert.equal(pickSide({ selection: 'Chelsea' }, event), 'away');
});

const shareEvent = (id, status, isWinning, refundFactor = 0) => ({
  eventId: `sr:match:${id}`,
  homeTeamName: `H${id}`,
  awayTeamName: `A${id}`,
  setScore: status === 3 ? '1:0' : null,
  markets: [
    { id: '1', desc: '1X2', status, outcomes: [{ id: '1', desc: 'Home', odds: '2.00', isWinning, refundFactor }] },
  ],
});

test("a slip settles from the book's own result fields", () => {
  assert.equal(settleShareEvents([shareEvent(1, 3, 1), shareEvent(2, 3, 1)]).status, 'won');
  assert.equal(settleShareEvents([shareEvent(1, 3, 1), shareEvent(2, 3, 0)]).status, 'lost');
  // A lost leg settles the slip even while others are still to play.
  assert.equal(settleShareEvents([shareEvent(1, 0), shareEvent(2, 3, 0)]).status, 'lost');
  assert.equal(settleShareEvents([shareEvent(1, 0), shareEvent(2, 3, 1)]).status, 'open');
  const withVoid = settleShareEvents([shareEvent(1, 3, 1), shareEvent(2, 3, 0, 1)]);
  assert.equal(withVoid.status, 'won');
  assert.equal(withVoid.voids, 1);
  assert.equal(withVoid.settledOdds, 2);
  assert.equal(settleShareEvents([shareEvent(1, 3, 0, 1)]).status, 'push');
  assert.equal(settleShareEvents([shareEvent(1, 3, 1, 0.5)]).status, 'manual');
});

import { contextKeysFor, espnSlug } from '../worker.js';

test('research reaches competitions outside the tracked leagues', () => {
  assert.equal(espnSlug('epl'), 'eng.1');
  assert.equal(espnSlug('espn:ger.dfb_pokal'), 'ger.dfb_pokal');
  assert.deepEqual(contextKeysFor({ league: 'epl' }), ['epl']);
  assert.ok(contextKeysFor({ league: 'football', leagueLabel: 'Germany · DFB Pokal' }).includes('espn:ger.dfb_pokal'));
  assert.ok(contextKeysFor({ leagueLabel: 'Germany · DFB Pokal' })[0] === 'espn:ger.1');
  assert.deepEqual(contextKeysFor({ leagueLabel: 'Slovakia · Slovensky Pohar' }), []);
});
