import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import {
  alertsBetween,
  bookChance,
  cardsResult,
  cornersResult,
  fitGoalRates,
  liveStateFromSporty,
  matchApiFixture,
  modelChance,
  normaliseApiFixture,
  normaliseApiResults,
  normaliseInjuries,
  normaliseSportyMarkets,
  pickStatus,
  slipStatus,
} from '../live.js';
import { cleanSubscription, cleanWatches, createPushHub } from '../push.js';
import { createMemoryStore } from '../tipsters.js';

const ORIGIN = 'https://sport-analyst.example';
const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

const raw = (extra = {}) => ({
  eventId: 'sr:match:1',
  homeTeamName: 'Alpha',
  awayTeamName: 'Beta',
  estimateStartTime: Date.UTC(2030, 0, 5, 15),
  sport: { category: { name: 'England', tournament: { name: 'Premier League' } } },
  ...extra,
});

const sel = (marketId, outcomeId, specifier = null) => ({ eventId: 'sr:match:1', marketId, outcomeId, specifier });
const state = (status, home, away, extra = {}) => ({
  status,
  score: { home, away },
  regulation: { home, away },
  home: 'Alpha',
  away: 'Beta',
  minute: 60,
  ...extra,
});

test('SportyBet live payloads read as states, with 90-minute scores kept apart from extra time', () => {
  const live = liveStateFromSporty(
    raw({ status: 1, matchStatus: 'H2', setScore: '1:0', gameScore: ['1:0', '0:0'], playedSeconds: '47:44' }),
  );
  assert.equal(live.status, 'live');
  assert.equal(live.minute, 48);
  assert.deepEqual(live.score, { home: 1, away: 0 });
  assert.equal(live.league, 'England · Premier League');

  assert.equal(liveStateFromSporty(raw({ matchStatus: 'HT', setScore: '0:0', gameScore: ['0:0'] })).status, 'ht');
  assert.equal(liveStateFromSporty(raw({ status: 0, matchStatus: 'Not start' })).status, 'pre');
  assert.equal(liveStateFromSporty(raw({ matchStatus: 'Postponed' })).status, 'void');

  const aet = liveStateFromSporty(raw({ matchStatus: 'AET', setScore: '2:1', gameScore: ['1:0', '0:1', '1:0'] }));
  assert.equal(aet.status, 'ended');
  assert.deepEqual(aet.score, { home: 2, away: 1 });
  assert.deepEqual(aet.regulation, { home: 1, away: 1 });
  assert.equal(aet.extraTime, true);
});

test('picks are tracked live, decided early when they cannot change, and settled at full time', () => {
  const over = { selection: sel('18', '12', 'total=2.5') };
  const under = { selection: sel('18', '13', 'total=2.5') };
  const btts = { selection: sel('29', '76') };
  const home = { selection: sel('1', '1') };
  const dnb = { selection: sel('11', '4') };

  assert.deepEqual(pickStatus(home, null), { status: 'pending' });
  assert.equal(pickStatus(home, state('live', 1, 0)).status, 'winning');
  assert.equal(pickStatus(home, state('live', 0, 1)).status, 'losing');
  assert.equal(pickStatus(dnb, state('live', 1, 1)).status, 'level');
  assert.equal(pickStatus(over, state('live', 1, 1)).status, 'losing');
  assert.deepEqual(pickStatus(over, state('live', 2, 1)), { status: 'won', final: true, early: true, detail: null });
  assert.equal(pickStatus(under, state('live', 2, 1)).status, 'lost');
  assert.equal(pickStatus(under, state('live', 2, 1)).early, true);
  assert.equal(pickStatus(btts, state('live', 1, 1)).status, 'lost', 'both scored decides GG/NG');
  assert.deepEqual(pickStatus(home, state('ended', 2, 2)), { status: 'lost', final: true, detail: null });
  assert.equal(
    pickStatus(home, state('ended', 2, 1, { regulation: { home: 1, away: 1 } })).status,
    'lost',
    'extra time does not count',
  );
  assert.equal(
    pickStatus({ selection: sel('882', 'x'), market: 'Three in a row' }, state('live', 0, 0)).status,
    'unknown',
  );
  assert.equal(pickStatus(home, state('void', 0, 0)).status, 'void');

  assert.equal(slipStatus([{ status: 'won' }, { status: 'void' }]), 'won');
  assert.equal(slipStatus([{ status: 'won' }, { status: 'lost' }]), 'lost');
  assert.equal(slipStatus([{ status: 'winning' }, { status: 'losing' }]), 'losing');
  assert.equal(slipStatus([{ status: 'winning' }, { status: 'pending' }]), 'live');
  assert.equal(slipStatus([{ status: 'pending' }]), 'open');
});

test('total corners picks track from statistics; team and half corner markets are left alone', () => {
  const leg = { selection: sel('166', '12', 'total=9.5'), market: 'Corners - Over/Under', pick: 'Over 9.5' };
  const stats = { corners: { home: 6, away: 4 } };
  assert.deepEqual(cornersResult(leg, stats), { result: 'won', count: 10, side: 'over', line: 9.5 });
  assert.equal(pickStatus(leg, state('live', 0, 0), stats).status, 'won');
  assert.equal(pickStatus(leg, state('live', 0, 0), stats).early, true);
  assert.equal(pickStatus(leg, state('live', 0, 0), { corners: { home: 3, away: 4 } }).status, 'losing');
  assert.equal(cornersResult({ ...leg, market: '1st Half Corners' }, stats), null);
  assert.equal(cornersResult({ ...leg, market: 'Home Team Corners' }, stats), null);
});

test('in-play chances: the book price de-vigged, and a goals model fitted to the live markets', () => {
  const markets = normaliseSportyMarkets([
    {
      id: '1',
      desc: '1X2',
      outcomes: [
        { id: '1', desc: 'Home', odds: '2.10' },
        { id: '2', desc: 'Draw', odds: '3.30' },
        { id: '3', desc: 'Away', odds: '3.60' },
      ],
    },
    {
      id: '18',
      specifier: 'total=2.5',
      desc: 'Over/Under',
      outcomes: [
        { id: '12', desc: 'Over 2.5', odds: '1.95' },
        { id: '13', desc: 'Under 2.5', odds: '1.85' },
      ],
    },
  ]);
  const over = sel('18', '12', 'total=2.5');
  assert.equal(bookChance(over, markets), 0.4868);
  assert.equal(bookChance(sel('18', '12', 'total=3.5'), markets), null);
  const rates = fitGoalRates(markets, { home: 0, away: 0 });
  assert.ok(rates.home > rates.away, 'the favourite gets the higher rate');
  const model = modelChance(over, { home: 0, away: 0 }, rates);
  assert.ok(Math.abs(model.win - 0.4868) < 0.03, `model ${model.win} should sit near the book`);
  assert.equal(modelChance(sel('882', 'x'), { home: 0, away: 0 }, rates), null);
  assert.equal(fitGoalRates([], { home: 0, away: 0 }), null);
});

const apiItem = {
  fixture: { id: 99, status: { short: '2H', elapsed: 63 }, referee: 'A. Ref', venue: { name: 'Ground' } },
  teams: { home: { id: 10, name: 'Alpha FC' }, away: { id: 20, name: 'Beta United' } },
  goals: { home: 1, away: 0 },
  events: [
    {
      time: { elapsed: 23, extra: null },
      team: { id: 10 },
      player: { name: 'Striker' },
      assist: { name: 'Winger' },
      type: 'Goal',
      detail: 'Normal Goal',
    },
    { time: { elapsed: 40 }, team: { id: 20 }, player: { name: 'Hardman' }, type: 'Card', detail: 'Red Card' },
  ],
  statistics: [
    {
      team: { id: 10 },
      statistics: [
        { type: 'Ball Possession', value: '58%' },
        { type: 'Corner Kicks', value: 6 },
        { type: 'Red Cards', value: null },
      ],
    },
    {
      team: { id: 20 },
      statistics: [
        { type: 'Ball Possession', value: '42%' },
        { type: 'Corner Kicks', value: 2 },
        { type: 'Red Cards', value: 1 },
      ],
    },
  ],
  lineups: [
    {
      team: { id: 10, name: 'Alpha FC' },
      formation: '4-3-3',
      coach: { name: 'Boss' },
      startXI: [{ player: { id: 1, name: 'Striker', number: 9, pos: 'F' } }],
      substitutes: [{ player: { id: 2, name: 'Bench', number: 14, pos: 'M' } }],
    },
  ],
  players: [
    {
      team: { id: 10 },
      players: [{ player: { id: 1 }, statistics: [{ games: { rating: '8.1', minutes: 63 }, goals: { total: 1 } }] }],
    },
  ],
};

test('API-Football fixtures, injuries and results normalise into the match centre', () => {
  const centre = normaliseApiFixture(apiItem);
  assert.equal(centre.fixtureId, 99);
  assert.deepEqual(centre.stats.home, { possession: 58, corners: 6, redCards: 0 });
  assert.deepEqual(centre.stats.away, { possession: 42, corners: 2, redCards: 1 });
  assert.deepEqual(centre.events[0], {
    minute: 23,
    extra: null,
    side: 'home',
    type: 'Goal',
    detail: 'Normal Goal',
    player: 'Striker',
    assist: 'Winger',
  });
  assert.equal(centre.events[1].side, 'away');
  assert.equal(centre.lineups[0].startXI[0].rating, 8.1);
  assert.equal(centre.lineups[0].substitutes[0].rating, null);
  assert.equal(centre.referee, 'A. Ref');
  assert.equal(normaliseApiFixture(null), null);

  assert.deepEqual(
    normaliseInjuries([{ team: { id: 20 }, player: { name: 'Crock', type: 'Missing Fixture', reason: 'Knee' } }], 10),
    [{ side: 'away', player: 'Crock', type: 'Missing Fixture', reason: 'Knee' }],
  );

  const results = normaliseApiResults(
    [
      {
        fixture: { date: '2030-01-01T15:00:00Z', status: { short: 'FT' } },
        teams: { home: { id: 10, name: 'Alpha FC' }, away: { id: 30, name: 'Gamma' } },
        goals: { home: 0, away: 2 },
        score: { fulltime: { home: 0, away: 2 } },
      },
      {
        fixture: { date: '2030-01-03T15:00:00Z', status: { short: 'NS' } },
        teams: { home: { id: 10 }, away: { id: 40 } },
        goals: {},
      },
    ],
    10,
  );
  assert.deepEqual(results, [
    { date: '2030-01-01', home: 'Alpha FC', away: 'Gamma', score: '0-2', result: 'L', competition: null },
  ]);
});

test('SportyBet matches pair with API-Football fixtures only on both names and kickoff', () => {
  const score = (a, b) => (String(a).toLowerCase().includes(String(b).toLowerCase().split(' ')[0]) ? 3 : 0);
  const fixtures = [
    {
      fixture: { id: 1, date: '2030-01-05T15:00:00Z' },
      teams: { home: { name: 'Alpha FC' }, away: { name: 'Beta United' } },
    },
    {
      fixture: { id: 2, date: '2030-01-05T15:00:00Z' },
      teams: { home: { name: 'Alpha FC' }, away: { name: 'Omega' } },
    },
  ];
  assert.equal(
    matchApiFixture(fixtures, { home: 'Alpha', away: 'Beta', kickoff: '2030-01-05T15:00:00Z' }, score).fixture.id,
    1,
  );
  assert.equal(
    matchApiFixture(fixtures, { home: 'Alpha', away: 'Beta', kickoff: '2030-01-06T15:00:00Z' }, score),
    null,
  );
  assert.equal(matchApiFixture(fixtures, { home: 'Zeta', away: 'Beta', kickoff: '2030-01-05T15:00:00Z' }, score), null);
});

test('a card pick follows the match centre card counts, live and at full time', () => {
  const leg = {
    selection: { eventId: 'sr:match:1', marketId: '800508', outcomeId: '74' },
    market: 'Both Teams to Receive a Card',
    pick: 'Yes',
  };
  const stats = { home: { yellowCards: 2, redCards: 0 }, away: { yellowCards: 0, redCards: 0 } };
  assert.deepEqual(cardsResult(leg, stats), { result: 'lost', home: 2, away: 0 });
  assert.deepEqual(cardsResult(leg, { home: { yellowCards: 1 }, away: { redCards: 1 } }), {
    result: 'won',
    home: 1,
    away: 1,
  });
  assert.equal(cardsResult(leg, { home: {}, away: {} }), null, 'missing stats are not zero cards');
  const live = pickStatus(leg, { status: 'live' }, { home: { yellowCards: 1 }, away: { yellowCards: 1 } });
  assert.equal(live.status, 'won');
  assert.equal(live.final, true, 'both teams carded cannot be undone');
  const no = pickStatus(
    { ...leg, selection: { ...leg.selection, outcomeId: '76' } },
    { status: 'ended' },
    { home: { yellowCards: 1 }, away: { yellowCards: 0 } },
  );
  assert.equal(no.status, 'won');
  assert.equal(no.final, true);
});

test('alerts cover goals with scorers, cards, half and full time, and picks, and respect preferences', () => {
  const before = {
    state: state('live', 0, 0, { minute: 22 }),
    stats: { home: { redCards: 0, corners: 3 }, away: { redCards: 0, corners: 1 } },
    picks: { k: 'losing' },
  };
  const after = {
    state: state('live', 1, 0, { minute: 24 }),
    stats: { home: { redCards: 0, corners: 4 }, away: { redCards: 1, corners: 1 } },
    events: [{ type: 'Goal', detail: 'Normal Goal', player: 'Striker', minute: 23 }],
    picks: { k: 'winning' },
  };
  const watch = { prefs: {}, picks: [{ key: 'k', label: '1X2: Home' }] };
  const alerts = alertsBetween(before, after, watch);
  assert.deepEqual(
    alerts.map((alert) => [alert.type, alert.title]),
    [
      ['goal', 'GOAL · Alpha'],
      ['card', 'Red card · Beta'],
      ['pick', 'Your pick is winning'],
    ],
  );
  assert.match(alerts[0].body, /Alpha 1-0 Beta · Striker 23'/);
  assert.equal(alertsBetween(before, after, { prefs: { corners: true } }).filter((a) => a.type === 'corner').length, 1);
  assert.equal(alertsBetween(before, after, { prefs: { goals: false, cards: false } }).length, 0);

  const ht = alertsBetween({ state: state('live', 1, 0) }, { state: state('ht', 1, 0) }, {});
  assert.deepEqual(
    ht.map((a) => a.type),
    ['ht'],
  );
  const ft = alertsBetween(
    { state: state('live', 1, 0), picks: { k: 'winning' } },
    { state: state('ended', 1, 0), picks: { k: 'won' } },
    watch,
  );
  assert.deepEqual(
    ft.map((a) => a.title),
    ['Full-time', 'Your pick has WON'],
  );
  const kickoff = alertsBetween({ state: state('pre', 0, 0) }, { state: state('live', 0, 0) }, {});
  assert.deepEqual(
    kickoff.map((a) => a.type),
    ['kickoff'],
  );
});

const SUBSCRIPTION = {
  endpoint: 'https://push.example/send/abc',
  keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
};

test('push hub validates subscriptions, sends changes on each poll, and forgets gone subscriptions', async () => {
  assert.equal(cleanSubscription({ endpoint: 'http://insecure', keys: SUBSCRIPTION.keys }), null);
  let clock = Date.UTC(2030, 0, 5, 15, 30);
  const store = createMemoryStore();
  const sent = [];
  let reply = null;
  const snapshots = [
    { state: state('live', 0, 0), picks: { k: 'losing' } },
    { state: state('live', 1, 0), picks: { k: 'winning' } },
    { state: state('ended', 1, 0), picks: { k: 'won' } },
  ];
  let step = 0;
  const hub = createPushHub({
    store,
    now: () => clock,
    send: async (subscription, payload) => {
      if (reply) throw reply;
      sent.push(JSON.parse(payload));
    },
    snapshot: async () => snapshots[Math.min(step, snapshots.length - 1)],
  });

  await assert.rejects(hub.subscribe(SUBSCRIPTION, [{ eventId: 'not-an-id' }]), /at least one match/);
  const result = await hub.subscribe(SUBSCRIPTION, [
    {
      eventId: 'sr:match:1',
      prefs: { corners: true },
      picks: [{ key: 'k', label: '1X2: Home', selection: { marketId: '1', outcomeId: '1' } }],
    },
  ]);
  assert.deepEqual(result.following, ['sr:match:1']);
  assert.deepEqual(await hub.following(SUBSCRIPTION), ['sr:match:1']);

  assert.equal((await hub.poll()).sent, 0, 'the first poll only records a baseline');
  step = 1;
  assert.equal((await hub.poll()).sent, 2);
  assert.deepEqual(
    sent.map((alert) => alert.type),
    ['goal', 'pick'],
  );
  assert.equal(sent[0].eventId, 'sr:match:1');

  step = 2;
  reply = Object.assign(new Error('gone'), { statusCode: 410 });
  const gone = await hub.poll();
  assert.equal(gone.gone, 1);
  assert.deepEqual(await hub.following(SUBSCRIPTION), [], 'a 410 deletes the subscription');
});

test('push hub stops following a match half an hour after full time', async () => {
  let clock = Date.UTC(2030, 0, 5, 17, 0);
  const store = createMemoryStore();
  const hub = createPushHub({
    store,
    now: () => clock,
    send: async () => {},
    snapshot: async () => ({ state: state('ended', 1, 0), picks: {} }),
  });
  await hub.subscribe(SUBSCRIPTION, [{ eventId: 'sr:match:1' }]);
  await hub.poll();
  assert.deepEqual(await hub.following(SUBSCRIPTION), ['sr:match:1']);
  clock += 31 * 60 * 1000;
  await hub.poll();
  assert.deepEqual(await hub.following(SUBSCRIPTION), []);
});

test('the live slip endpoint reads a code and reports each game and pick', async () => {
  const originalFetch = globalThis.fetch;
  const kickoff = Date.now() - 50 * 60 * 1000;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.includes('/orders/share/')) {
      return jsonResponse({
        data: {
          outcomes: [
            {
              eventId: 'sr:match:7',
              homeTeamName: 'Alpha',
              awayTeamName: 'Beta',
              estimateStartTime: kickoff,
              sport: { category: { name: 'England', tournament: { name: 'Premier League' } } },
              markets: [
                {
                  id: '18',
                  desc: 'Over/Under',
                  specifier: 'total=1.5',
                  outcomes: [{ id: '12', desc: 'Over 1.5', odds: '1.40' }],
                },
              ],
            },
          ],
          ticket: {
            selections: [
              { eventId: 'sr:match:7', marketId: '18', outcomeId: '12', specifier: 'total=1.5', odds: '1.40' },
            ],
          },
        },
      });
    }
    if (url.pathname.endsWith('/factsCenter/event')) {
      return jsonResponse({
        data: {
          eventId: 'sr:match:7',
          status: 1,
          matchStatus: 'H2',
          setScore: '2:0',
          gameScore: ['1:0', '1:0'],
          playedSeconds: '50:10',
          homeTeamName: 'Alpha',
          awayTeamName: 'Beta',
          estimateStartTime: kickoff,
          markets: [
            {
              id: '1',
              desc: '1X2',
              outcomes: [
                { id: '1', odds: '1.10' },
                { id: '2', odds: '8.0' },
                { id: '3', odds: '25' },
              ],
            },
          ],
        },
      });
    }
    return jsonResponse({});
  };
  try {
    const response = await worker.fetch(new Request(`${ORIGIN}/api/live/slip?code=ABC123`), {});
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.code, 'ABC123');
    assert.equal(body.status, 'won');
    const [game] = body.games;
    assert.equal(game.state.minute, 51);
    assert.deepEqual(game.state.score, { home: 2, away: 0 });
    assert.equal(game.picks[0].status, 'won');
    assert.equal(game.picks[0].early, true);
    assert.equal(game.picks[0].key, 'sr:match:7|18|total=1.5|12');
    assert.equal(game.picks[0].bookChance, null, 'decided picks get no chance');
    assert.ok(game.expected.total >= 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a card leg on the live slip settles from ESPN cards once the match ends', async () => {
  const { default: isolatedWorker } = await import('../worker.js?card-live-slip');
  const originalFetch = globalThis.fetch;
  const kickoff = Date.now() - 150 * 60 * 1000;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.includes('/orders/share/')) {
      return jsonResponse({
        data: {
          outcomes: [
            {
              eventId: 'sr:match:card-9',
              homeTeamName: 'Alpha',
              awayTeamName: 'Beta',
              estimateStartTime: kickoff,
              sport: { category: { name: 'England', tournament: { name: 'Premier League' } } },
              markets: [
                {
                  id: '800508',
                  desc: 'Both Teams to Receive a Card',
                  outcomes: [
                    { id: '74', desc: 'Yes', odds: '1.40' },
                    { id: '76', desc: 'No', odds: '2.80' },
                  ],
                },
              ],
            },
          ],
          ticket: {
            selections: [{ eventId: 'sr:match:card-9', marketId: '800508', outcomeId: '74', odds: '1.40' }],
          },
        },
      });
    }
    if (url.pathname.endsWith('/factsCenter/event')) {
      return jsonResponse({
        data: {
          eventId: 'sr:match:card-9',
          status: 3,
          matchStatus: 'FT',
          setScore: '1:0',
          gameScore: ['1:0', '0:0'],
          homeTeamName: 'Alpha',
          awayTeamName: 'Beta',
          estimateStartTime: kickoff,
          markets: [],
        },
      });
    }
    if (url.hostname === 'site.api.espn.com' && url.pathname.endsWith('/scoreboard')) {
      return jsonResponse({
        events: [
          {
            id: 'espn-card-1',
            competitions: [
              {
                status: { type: { completed: true } },
                competitors: [
                  { homeAway: 'home', team: { displayName: 'Alpha' } },
                  { homeAway: 'away', team: { displayName: 'Beta' } },
                ],
              },
            ],
          },
        ],
      });
    }
    if (url.hostname === 'site.api.espn.com' && url.pathname.endsWith('/summary')) {
      return jsonResponse({
        boxscore: {
          teams: [
            {
              homeAway: 'home',
              statistics: [
                { name: 'yellowCards', displayValue: '1' },
                { name: 'redCards', displayValue: '0' },
              ],
            },
            {
              homeAway: 'away',
              statistics: [
                { name: 'yellowCards', displayValue: '2' },
                { name: 'redCards', displayValue: '0' },
              ],
            },
          ],
        },
      });
    }
    return jsonResponse({});
  };
  try {
    const response = await isolatedWorker.fetch(new Request(`${ORIGIN}/api/live/slip?code=ABC123`), {});
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, 'won');
    const [game] = body.games;
    assert.equal(game.picks[0].status, 'won');
    assert.equal(game.picks[0].final, true);
    assert.equal(game.picks[0].detail, '1–2 cards');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('card results on a built slip card come from card counts once matches finish', async () => {
  const { default: isolatedWorker } = await import('../worker.js?card-results-endpoint');
  const originalFetch = globalThis.fetch;
  const past = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const future = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
  let scoreboardCalls = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname === 'site.api.espn.com' && url.pathname.endsWith('/scoreboard')) {
      scoreboardCalls += 1;
      return jsonResponse({
        events: [
          {
            id: 'espn-card-2',
            competitions: [
              {
                status: { type: { completed: true } },
                competitors: [
                  { homeAway: 'home', team: { displayName: 'Alpha' } },
                  { homeAway: 'away', team: { displayName: 'Beta' } },
                ],
              },
            ],
          },
        ],
      });
    }
    if (url.hostname === 'site.api.espn.com' && url.pathname.endsWith('/summary')) {
      return jsonResponse({
        boxscore: {
          teams: [
            {
              homeAway: 'home',
              statistics: [
                { name: 'yellowCards', displayValue: '1' },
                { name: 'redCards', displayValue: '0' },
              ],
            },
            {
              homeAway: 'away',
              statistics: [
                { name: 'yellowCards', displayValue: '2' },
                { name: 'redCards', displayValue: '0' },
              ],
            },
          ],
        },
      });
    }
    return jsonResponse({});
  };
  try {
    const response = await isolatedWorker.fetch(
      new Request(`${ORIGIN}/api/card-results`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          legs: [
            {
              eventId: 'sporty:sr:match:card-1',
              event: 'Alpha vs Beta',
              league: 'England · Premier League',
              kickoff: past,
              pick: 'Yes',
            },
            {
              eventId: 'sporty:sr:match:card-1',
              event: 'Alpha vs Beta',
              league: 'England · Premier League',
              kickoff: past,
              pick: 'No',
            },
            {
              eventId: 'sporty:sr:match:card-2',
              event: 'Alpha vs Beta',
              league: 'England · Premier League',
              kickoff: future,
              pick: 'Yes',
            },
          ],
        }),
      }),
      {},
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(
      data.results.map((row) => row.status),
      ['won', 'lost', 'pending'],
    );
    assert.deepEqual(data.results[0].cards, { home: 1, away: 2 });
    assert.equal(scoreboardCalls, 1, 'the future leg is not looked up');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the match centre adds API-Football detail when a key is set', async () => {
  const originalFetch = globalThis.fetch;
  const kickoff = Date.UTC(2030, 0, 5, 15);
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname === 'v3.football.api-sports.io') {
      calls.push(`${url.pathname}?${url.searchParams}`);
      assert.equal(init.headers['x-apisports-key'], 'apif-key');
      if (url.pathname === '/fixtures' && url.searchParams.get('date'))
        return jsonResponse({
          errors: [],
          response: [
            {
              fixture: { id: 99, date: '2030-01-05T15:00:00+00:00' },
              teams: { home: { name: 'Alpha FC' }, away: { name: 'Beta United' } },
            },
          ],
        });
      if (url.pathname === '/fixtures' && url.searchParams.get('id'))
        return jsonResponse({ errors: [], response: [apiItem] });
      if (url.pathname === '/injuries') return jsonResponse({ errors: [], response: [] });
      return jsonResponse({ errors: [], response: [] });
    }
    if (url.pathname.endsWith('/factsCenter/event')) {
      return jsonResponse({
        data: {
          ...raw({
            eventId: 'sr:match:8',
            homeTeamName: 'Alpha',
            awayTeamName: 'Beta United',
            estimateStartTime: kickoff,
          }),
          status: 1,
          matchStatus: 'H2',
          setScore: '1:0',
          gameScore: ['1:0', '0:0'],
          playedSeconds: '62:00',
          markets: [],
        },
      });
    }
    return jsonResponse({});
  };
  try {
    const response = await worker.fetch(new Request(`${ORIGIN}/api/live/match?eventId=sr:match:8`), {
      API_FOOTBALL_KEY: 'apif-key',
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.sources.detail, 'API-Football');
    assert.equal(body.stats.home.corners, 6);
    assert.equal(body.events.length, 2);
    assert.equal(body.lineups[0].startXI[0].rating, 8.1);
    assert.ok(calls.some((call) => call.startsWith('/fixtures/headtohead?h2h=10-20')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('alert and poll endpoints refuse without configuration or the cron secret', async () => {
  const key = await worker.fetch(new Request(`${ORIGIN}/api/push/key`), {});
  assert.equal(key.status, 503);
  assert.match((await key.json()).error, /VAPID/);
  const configured = await worker.fetch(new Request(`${ORIGIN}/api/push/key`), {
    VAPID_PUBLIC_KEY: 'pub',
    VAPID_PRIVATE_KEY: 'priv',
    VAPID_SUBJECT: 'mailto:alerts@example.com',
  });
  assert.deepEqual(await configured.json(), { publicKey: 'pub' });
  const poll = await worker.fetch(new Request(`${ORIGIN}/api/live/poll`), { CRON_SECRET: 's3cret' });
  assert.equal(poll.status, 401);
  const read = await worker.fetch(
    new Request(`${ORIGIN}/api/live/read`, { method: 'POST', headers: { origin: ORIGIN }, body: '{}' }),
    {},
  );
  assert.equal(read.status, 503);
});

test('long SportyBet event ids are accepted for alerts', () => {
  const watches = cleanWatches([
    { eventId: 'sr:match:111111114287668', picks: [] },
    { eventId: 'sr:match:abc', picks: [] },
    { eventId: `sr:match:${'1'.repeat(21)}`, picks: [] },
  ]);
  assert.deepEqual(Object.keys(watches), ['sr:match:111111114287668']);
});
