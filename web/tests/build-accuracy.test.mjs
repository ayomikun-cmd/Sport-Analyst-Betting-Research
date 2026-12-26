import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  askBuildFixtureQuery,
  lagosDay,
  parseAskAdjust,
  parseAskBuildLeagues,
  parseAskBuildRequest,
} from '../worker.js';

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

test('"this weekend" is the Saturday and Sunday of the current week', () => {
  const thursday = parseAskBuildRequest('build 50 odds for this weekend', {
    now: Date.parse('2026-12-03T12:00:00Z'),
  });
  assert.deepEqual([thursday.startDay, thursday.endDay], ['2026-12-05', '2026-12-06']);

  const saturday = parseAskBuildRequest('build 50 odds for this weekend', {
    now: Date.parse('2026-12-05T12:00:00Z'),
  });
  assert.deepEqual([saturday.startDay, saturday.endDay], ['2026-12-05', '2026-12-06']);

  // Sunday is the weekend already under way, not six days ahead.
  const sunday = parseAskBuildRequest('build 50 odds for this weekend', {
    now: Date.parse('2026-12-06T12:00:00Z'),
  });
  assert.deepEqual([sunday.startDay, sunday.endDay], ['2026-12-06', '2026-12-06']);
});

test('"accuracy mode" scopes the build instead of naming a fixture', () => {
  assert.equal(askBuildFixtureQuery('build me a 60 odds slip for this weekend in accuracy mode'), '');
  const parsed = parseAskBuildRequest('build me a 60 odds slip for this weekend in accuracy mode', {
    now: Date.parse('2026-12-03T12:00:00Z'),
  });
  assert.equal(parsed.target, 60);
  assert.equal(parsed.profile, 'accuracy');
  assert.deepEqual([parsed.startDay, parsed.endDay], ['2026-12-05', '2026-12-06']);

  const fixture = askBuildFixtureQuery('build Arsenal v Chelsea at 20 odds');
  assert.match(fixture, /arsenal/);
  assert.match(fixture, /chelsea/);
});

test('a fresh build sentence does not inherit the previous slip frame', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  try {
    const question = 'build a 60 odds football slip for this weekend in accuracy mode';
    // "accuracy mode" also reads as a follow-up word, so the previous build's
    // single day used to win over the weekend in the sentence.
    const response = await worker.fetch(
      new Request('https://sa.test/api/ask', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({
          question,
          sport: 'football',
          day: '2026-12-05',
          lastBuild: {
            target: 60,
            startDay: '2026-12-05',
            endDay: '2026-12-05',
            sport: 'football',
            profile: 'accuracy',
          },
        }),
      }),
      {},
    );
    const data = await response.json();
    const parsed = parseAskBuildRequest(question);
    const when = parsed.startDay === parsed.endDay ? parsed.startDay : `${parsed.startDay} through ${parsed.endDay}`;
    assert.match(String(data.error || ''), new RegExp(`from ${when}\\.`));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a verbless build sentence with a follow-up word keeps its own target and range', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  for (const [question, profile] of [
    ['safest 60 odds football slip for this weekend', 'accuracy'],
    ['safer 60 odds football slip for this weekend', undefined],
    ['different picks, 60 odds football slip for this weekend', undefined],
  ]) {
    const parsed = parseAskBuildRequest(question, { now });
    assert.ok(parsed, question);
    assert.equal(parsed.target, 60, question);
    assert.deepEqual([parsed.startDay, parsed.endDay], ['2026-12-05', '2026-12-06'], question);
    assert.equal(parsed.profile, profile, question);
    assert.equal(askBuildFixtureQuery(question), '', question);
  }
  // No target and no range stays a follow-up: the previous slip is adjusted.
  assert.equal(parseAskBuildRequest('different picks', { now }), null);
});

test('"safest", "safer" and "different picks" sentences do not inherit the last slip frame', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  try {
    for (const question of [
      'safest 60 odds football slip for this weekend',
      'safer 60 odds football slip for this weekend',
      'different picks, 60 odds football slip for this weekend',
    ]) {
      const response = await worker.fetch(
        new Request('https://sa.test/api/ask', {
          method: 'POST',
          headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
          body: JSON.stringify({
            question,
            sport: 'football',
            day: '2026-12-05',
            lastBuild: {
              target: 120,
              startDay: '2026-12-05',
              endDay: '2026-12-05',
              sport: 'football',
              profile: 'accuracy',
            },
          }),
        }),
        {},
      );
      const data = await response.json();
      const parsed = parseAskBuildRequest(question);
      const when = parsed.startDay === parsed.endDay ? parsed.startDay : `${parsed.startDay} through ${parsed.endDay}`;
      assert.match(String(data.error || ''), new RegExp(`from ${when}\\.`), question);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a follow-up that names its own range is not built on the old dates', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  try {
    const question = 'safest picks this weekend';
    // No target, so this is a follow-up - but the weekend in the sentence is
    // the frame to use, not the previous slip's single day.
    assert.equal(parseAskBuildRequest(question), null);
    const response = await worker.fetch(
      new Request('https://sa.test/api/ask', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({
          question,
          sport: 'football',
          day: '2026-12-05',
          lastBuild: {
            target: 60,
            startDay: '2026-12-05',
            endDay: '2026-12-05',
            sport: 'football',
            profile: 'accuracy',
          },
        }),
      }),
      {},
    );
    const data = await response.json();
    const parsed = parseAskBuildRequest('build 60 odds for this weekend');
    const when = parsed.startDay === parsed.endDay ? parsed.startDay : `${parsed.startDay} through ${parsed.endDay}`;
    assert.match(String(data.error || ''), new RegExp(`from ${when}\\.`));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('without an AI key, a message that carries a target still builds', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  try {
    const response = await worker.fetch(
      new Request('https://sa.test/api/ask', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'i want a 60 odds accumulator for saturday' }),
      }),
      {},
    );
    const data = await response.json();
    // The feeds are offline here, so the honest answer is a build that could not
    // find priced fixtures - never the AI path.
    assert.ok(!data.aiError, `expected a build, got ${data.aiError}`);
    assert.match(String(data.error || ''), /priced markets|target/i);
    assert.equal(response.status, 404);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const LONGSHOT =
  'build a longshot accumulator between tuesday to thursday containing champions league games europa league championship conference league saudi league looking for a 90-120 odds';

const RESULT_MARKET = {
  id: '1',
  desc: 'Match Result',
  outcomes: [
    { id: '1', desc: 'home', odds: '1.50' },
    { id: '2', desc: 'draw', odds: '4.00' },
    { id: '3', desc: 'away', odds: '8.00' },
  ],
};

const SAFE_TOTAL = {
  id: '18',
  desc: 'Total Goals',
  specifier: 'total=4.5',
  outcomes: [
    { id: '12', desc: 'Under 4.5', odds: '1.24' },
    { id: '13', desc: 'Over 4.5', odds: '4.20' },
  ],
};

function rawEvent({ id, kickoff, category, tournament }) {
  return {
    eventId: `sr:match:${id}`,
    homeTeamName: `Home ${id}`,
    awayTeamName: `Away ${id}`,
    estimateStartTime: kickoff,
    sport: { category: { name: category, tournament: { name: tournament } } },
    markets: [RESULT_MARKET],
  };
}

function stubFeeds(events, { tree = [RESULT_MARKET, SAFE_TOTAL], onShare } = {}) {
  const original = globalThis.fetch;
  const calls = { share: 0 };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      if (url.searchParams.get('tournamentId')) return jsonResponse({ data: { tournaments: [] } });
      return jsonResponse({ data: { totalNum: events.length, tournaments: [{ events }] } });
    }
    if (url.pathname.endsWith('/event')) return jsonResponse({ data: { markets: tree } });
    if (url.pathname.endsWith('/orders/share')) {
      calls.share += 1;
      if (onShare) return onShare(JSON.parse(init.body || '{}'));
      const selections = JSON.parse(init.body || '{}').selections;
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: 'MANUAL1', ticket: { selections } },
      });
    }
    if (url.pathname.endsWith('/scoreboard')) return jsonResponse({ events: [] });
    return jsonResponse({}, 503);
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

function post(worker, path, body, origin = 'https://sa.test') {
  return worker.fetch(
    new Request(`https://sa.test${path}`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    {},
  );
}

test('the longshot request keeps every league it names', () => {
  assert.deepEqual(parseAskBuildLeagues(LONGSHOT), [
    'Champions League',
    'Europa League',
    'Conference League',
    'Championship',
    'Saudi Pro League',
  ]);
  const parsed = parseAskBuildRequest(LONGSHOT, { now: Date.parse('2026-12-03T12:00:00Z') });
  assert.equal(parsed.target, 120);
  assert.deepEqual(parsed.leagues, [
    'Champions League',
    'Europa League',
    'Conference League',
    'Championship',
    'Saudi Pro League',
  ]);
  // Accuracy is the Ask default, not something the sentence has to say.
  assert.equal(parsed.profile, undefined);
  assert.deepEqual(parseAskBuildLeagues('build me 20 odds'), []);
});

test('follow-ups on a slip lower the target, ask for safer legs, or reshuffle', () => {
  const frame = {
    target: 120,
    startDay: '2026-12-08',
    endDay: '2026-12-10',
    sport: 'football',
    profile: 'accuracy',
    pickedEventIds: ['sporty:sr:match:1', 'sporty:sr:match:2'],
  };
  assert.equal(parseAskAdjust('lower to 60 odds', frame).target, 60);
  assert.equal(parseAskAdjust('lower odds', frame).target, 72);
  assert.equal(parseAskAdjust('safest picks', frame).profile, 'accuracy');
  assert.deepEqual(parseAskAdjust('different picks', frame).excludeEventIds, [
    'sporty:sr:match:1',
    'sporty:sr:match:2',
  ]);
  assert.equal(parseAskAdjust('what changed at half time?', frame), null);
  assert.equal(parseAskAdjust('lower odds', null), null);
});

test('accuracy builds take the safe goal line the standard builder skips', async () => {
  const { default: worker } = await import('../worker.js?accuracy-line');
  const day = lagosDay(Date.now() + 30 * 60 * 60 * 1000);
  const kickoff = Date.parse(`${day}T18:00:00Z`);
  const feeds = stubFeeds([rawEvent({ id: 41001, kickoff, category: 'England', tournament: 'Premier League' })]);
  try {
    const standard = await (await post(worker, '/api/build', { target: 1.2, day, profile: 'standard' })).json();
    assert.equal(standard.picks[0].pick, 'home');

    const accuracy = await (await post(worker, '/api/build', { target: 1.2, day, profile: 'accuracy' })).json();
    assert.equal(accuracy.profile, 'accuracy');
    assert.equal(accuracy.picks[0].pick, 'Under 4.5');
    assert.ok(accuracy.picks[0].fair > 70, String(accuracy.picks[0].fair));
    // The editor can offer the other priced option on the same fixture.
    assert.ok(Array.isArray(accuracy.picks[0].alternatives));
    assert.ok(accuracy.picks[0].alternatives.length >= 1);
    assert.ok(accuracy.picks[0].alternatives[0].sportySelection);
  } finally {
    feeds.restore();
  }
});

test('a league-scoped build only books fixtures from those competitions', async () => {
  const { default: worker } = await import('../worker.js?league-scope');
  const day = lagosDay(Date.now() + 30 * 60 * 60 * 1000);
  const kickoff = Date.parse(`${day}T17:45:00Z`);
  const feeds = stubFeeds([
    rawEvent({ id: 42001, kickoff, category: 'Europe', tournament: 'UEFA Conference League' }),
    rawEvent({ id: 42002, kickoff, category: 'England', tournament: 'Championship' }),
  ]);
  try {
    const scoped = await (
      await post(worker, '/api/build', { target: 1.2, day, leagues: ['Conference League'] })
    ).json();
    assert.equal(scoped.fixtures, 1);
    assert.equal(scoped.picks.length, 1);
    assert.match(scoped.picks[0].league, /Conference League/);
    assert.deepEqual(scoped.leagues, ['conference league']);

    const missing = await post(worker, '/api/build', { target: 1.2, day, leagues: ['Saudi Pro League'] });
    assert.equal(missing.status, 404);
    assert.match((await missing.json()).error, /Saudi Pro League/i);
  } finally {
    feeds.restore();
  }
});

test('a follow-up reshuffles the slip already in the thread', async () => {
  const { default: worker } = await import('../worker.js?follow-up');
  const day = lagosDay(Date.now() + 30 * 60 * 60 * 1000);
  const kickoff = Date.parse(`${day}T18:00:00Z`);
  const feeds = stubFeeds(
    [1, 2, 3, 4].map((index) =>
      rawEvent({ id: 61000 + index, kickoff, category: 'England', tournament: 'Premier League' }),
    ),
  );
  try {
    const first = await (
      await post(worker, '/api/ask', {
        question: 'build me a 1.2 odds accumulator',
        sport: 'football',
        day,
      })
    ).json();
    assert.ok(first.build?.picks?.length, JSON.stringify(first));
    const picked = first.build.picks.map((pick) => pick.eventId);

    const next = await (
      await post(worker, '/api/ask', {
        question: 'different picks',
        sport: 'football',
        lastBuild: {
          target: first.build.target,
          startDay: first.build.startDay,
          endDay: first.build.endDay,
          sport: 'football',
          profile: 'accuracy',
          pickedEventIds: picked,
        },
      })
    ).json();
    assert.ok(next.build, JSON.stringify(next));
    assert.ok(next.build.picks.length > 0);
    assert.ok(next.build.picks.every((pick) => !picked.includes(pick.eventId)));
  } finally {
    feeds.restore();
  }
});

test('reopening a saved slip re-prices its legs from the fixture, not stored ids', async () => {
  const { default: worker } = await import('../worker.js?reprice');
  const day = lagosDay(Date.now() + 30 * 60 * 60 * 1000);
  const kickoff = Date.parse(`${day}T18:00:00Z`);
  const feeds = stubFeeds([rawEvent({ id: 71001, kickoff, category: 'England', tournament: 'Premier League' })]);
  try {
    // What a saved conversation actually keeps: fixture, market, pick and price.
    const saved = { eventId: 'sporty:sr:match:71001', market: 'Total Goals', pick: 'Under 4.5', price: 1.24 };
    const response = await post(worker, '/api/reprice', { legs: [saved] });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.repriced, 1);
    assert.equal(data.missing, 0);
    const [leg] = data.legs;
    assert.equal(leg.found, true);
    assert.equal(leg.price, 1.24);
    assert.ok(leg.fair > 50, String(leg.fair));
    assert.deepEqual(leg.sportySelection, {
      eventId: 'sr:match:71001',
      marketId: '18',
      specifier: 'total=4.5',
      outcomeId: '12',
    });
    // The swap list carries its own ids so a replacement can be minted too.
    const swap = leg.alternatives.find((row) => row.pick === 'Over 4.5');
    assert.ok(swap, JSON.stringify(leg.alternatives));
    assert.equal(swap.sportySelection.outcomeId, '13');

    const minted = await (await post(worker, '/api/rebuild', { selections: [leg.sportySelection] })).json();
    assert.equal(minted.bookingCode.code, 'MANUAL1');

    // A pick the book has taken down stays on the slip, flagged.
    const gone = await (
      await post(worker, '/api/reprice', {
        legs: [{ eventId: 'sporty:sr:match:71001', market: 'Total Goals', pick: 'Under 9.5' }],
      })
    ).json();
    assert.equal(gone.missing, 1);
    assert.equal(gone.legs[0].found, false);
  } finally {
    feeds.restore();
  }
});

test('a rebuild drops only the legs SportyBet refuses', async () => {
  const { default: worker } = await import('../worker.js?rebuild-retry');
  let share = 0;
  const feeds = stubFeeds([], {
    onShare: (body) => {
      share += 1;
      if (share === 1) {
        return jsonResponse({
          bizCode: 10000,
          isAvailable: false,
          data: { unavailableOutcomes: [{ outcomeId: '12' }], ticket: { selections: body.selections } },
        });
      }
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: 'KEPT1', ticket: { selections: body.selections } },
      });
    },
  });
  try {
    const moved = { eventId: 'sr:match:55601', marketId: '18', specifier: 'total=4.5', outcomeId: '12' };
    const held = { eventId: 'sr:match:55602', marketId: '1', specifier: null, outcomeId: '1' };
    const response = await post(worker, '/api/rebuild', { selections: [moved, held] });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.bookingCode.code, 'KEPT1');
    assert.deepEqual(data.dropped, [0]);
    assert.deepEqual(data.selections, [held]);
    assert.match(data.note, /moved 1 leg/i);
    assert.equal(share, 2);
  } finally {
    feeds.restore();
  }
});

test('the manual editor mints a code from the exact legs it was given', async () => {
  const { default: worker } = await import('../worker.js?rebuild');
  const feeds = stubFeeds([]);
  try {
    const selection = { eventId: 'sr:match:55501', marketId: '18', specifier: 'total=4.5', outcomeId: '12' };
    const ok = await post(worker, '/api/rebuild', { selections: [selection] });
    assert.equal(ok.status, 200);
    const created = await ok.json();
    assert.equal(created.bookingCode.code, 'MANUAL1');
    assert.equal(created.dropped, undefined);
    assert.equal(created.legs, 1);
    assert.deepEqual(created.selections, [selection]);
    assert.equal(feeds.calls.share, 1);

    const bad = await post(worker, '/api/rebuild', {
      selections: [{ eventId: 'sr:match:55501', marketId: 'drop table', outcomeId: '12' }],
    });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /SportyBet market/i);

    const empty = await post(worker, '/api/rebuild', { selections: [] });
    assert.equal(empty.status, 400);

    const many = await post(worker, '/api/rebuild', {
      selections: Array.from({ length: 21 }, () => selection),
    });
    assert.equal(many.status, 400);
    assert.match((await many.json()).error, /between 1 and 20/i);

    const crossOrigin = await post(worker, '/api/rebuild', { selections: [selection] }, 'https://evil.test');
    assert.equal(crossOrigin.status, 403);
  } finally {
    feeds.restore();
  }
});

test('a leg the goals model strongly disputes is swapped for another priced leg on the same fixture', async () => {
  const { default: worker } = await import('../worker.js?goals-model');
  const day = lagosDay(Date.now() + 30 * 60 * 60 * 1000);
  const kickoff = Date.parse(`${day}T18:00:00Z`);
  const raw = {
    eventId: 'sr:match:82001',
    homeTeamName: 'Alpha United',
    awayTeamName: 'Beta City',
    estimateStartTime: kickoff,
    sport: { category: { name: 'England', tournament: { name: 'Premier League' } } },
    markets: [
      {
        id: '1',
        desc: 'Match Result',
        outcomes: [
          { id: '1', desc: 'home', odds: '1.85' },
          { id: '2', desc: 'draw', odds: '3.60' },
          { id: '3', desc: 'away', odds: '4.20' },
        ],
      },
    ],
  };
  const tree = [
    {
      id: '1',
      desc: 'Match Result',
      outcomes: [
        { id: '1', desc: 'Home', odds: '1.85' },
        { id: '2', desc: 'Draw', odds: '3.60' },
        { id: '3', desc: 'Away', odds: '4.20' },
      ],
    },
    {
      id: '29',
      desc: 'GG/NG',
      outcomes: [
        { id: '74', desc: 'Yes', odds: '1.50' },
        { id: '76', desc: 'No', odds: '2.60' },
      ],
    },
    {
      id: '18',
      desc: 'Over/Under',
      specifier: 'total=2.5',
      outcomes: [
        { id: '12', desc: 'Over 2.5', odds: '2.10' },
        { id: '13', desc: 'Under 2.5', odds: '1.80' },
      ],
    },
  ];
  const teamName = (id) => (id === '101' ? 'Alpha United' : 'Beta City');
  const completed = (id, homeId, awayId, homeScore, awayScore, date) => ({
    id: String(id),
    competitions: [
      {
        date,
        status: { type: { completed: true } },
        competitors: [
          {
            team: { id: homeId, displayName: teamName(homeId) },
            homeAway: 'home',
            score: { value: homeScore, displayValue: String(homeScore) },
            winner: homeScore > awayScore,
          },
          {
            team: { id: awayId, displayName: teamName(awayId) },
            homeAway: 'away',
            score: { value: awayScore, displayValue: String(awayScore) },
            winner: awayScore > homeScore,
          },
        ],
      },
    ],
  });
  let minted = null;
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      if (url.searchParams.get('tournamentId')) return jsonResponse({ data: { tournaments: [] } });
      return jsonResponse({ data: { totalNum: 1, tournaments: [{ events: [raw] }] } });
    }
    if (url.pathname.endsWith('/event')) return jsonResponse({ data: { markets: tree } });
    if (url.pathname.endsWith('/teams')) {
      if (url.pathname.includes('/soccer/eng.1/')) {
        return jsonResponse({
          sports: [
            {
              leagues: [
                {
                  teams: [
                    { team: { id: '101', displayName: 'Alpha United' } },
                    { team: { id: '102', displayName: 'Beta City' } },
                  ],
                },
              ],
            },
          ],
        });
      }
      return jsonResponse({ sports: [{ leagues: [{ teams: [] }] }] });
    }
    if (url.pathname.endsWith('/schedule')) {
      const id = (url.pathname.match(/teams\/(\d+)\/schedule/) || [])[1];
      const games =
        id === '102'
          ? Array.from({ length: 5 }, (_, index) => completed(index + 1, '102', '101', 0, 1, `2026-12-0${index + 1}`))
          : Array.from({ length: 5 }, (_, index) => completed(index + 11, '101', '102', 1, 0, `2026-12-0${index + 1}`));
      return jsonResponse({ events: games });
    }
    if (url.pathname.endsWith('/orders/share')) {
      minted = JSON.parse(init.body || '{}').selections;
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: 'MODEL1', ticket: { selections: minted } },
      });
    }
    return jsonResponse({});
  };
  try {
    const response = await post(worker, '/api/build', { target: 1.2, day });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.picks.length, 1);
    const leg = data.picks[0];
    // The disputed GG/NG Yes pick is replaced by Under 2.5 on the same game.
    assert.equal(leg.market, 'Over/Under');
    assert.equal(leg.pick, 'Under 2.5');
    assert.equal(leg.price, 1.8);
    // The book de-vig stays the main chance; the model is a separate number.
    assert.equal(leg.fair, 53.8);
    assert.ok(leg.model && leg.model.disputed === false);
    assert.ok(leg.model.probability > 0.6, String(leg.model?.probability));
    assert.match(leg.modelNote, /^Model gives/);
    assert.ok(leg.modelSwapped);
    assert.equal(leg.modelSwapped.market, 'GG/NG');
    assert.equal(leg.modelSwapped.pick, 'Yes');
    assert.equal(leg.modelSwapped.price, 1.5);
    assert.equal(leg.modelSwapped.fair, 63.4);
    assert.equal(leg.modelSwapped.model.disputed, true);
    assert.match(leg.modelSwapped.note, /short by/i);
    assert.equal(data.reachedTarget, true);
    assert.equal(data.combined, 1.8);
    assert.deepEqual(minted, [{ eventId: 'sr:match:82001', marketId: '18', specifier: 'total=2.5', outcomeId: '13' }]);
    assert.match(data.note, /goals model strongly disputed 1 picked leg/i);
  } finally {
    globalThis.fetch = original;
  }
});
