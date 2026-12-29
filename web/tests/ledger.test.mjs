import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { cardsFromEspnSummary, teamMatchesBefore } from '../worker.js';
import {
  createLedger,
  lagosDayWindow,
  ledgerCsv,
  ledgerEntry,
  resultFromSporty,
  scoreLegs,
  settleFromCards,
  settleFromScore,
} from '../ledger.js';
import { createMemoryStore } from '../tipsters.js';

const NOW = Date.UTC(2030, 0, 5, 9, 0);
const at = (h) => new Date(Date.UTC(2030, 0, 5, h)).toISOString();

const option = (eventId, hour, price, fair, selection = {}, extra = {}) => ({
  event: `Home ${eventId} vs Away ${eventId}`,
  kickoff: at(hour),
  market: 'Double chance',
  marketFamily: 'double-chance',
  marketRole: 'core',
  pick: 'Home or draw',
  price,
  fair,
  sportySelection: { eventId: `sr:match:${eventId}`, marketId: '10', specifier: null, outcomeId: '9', ...selection },
  ...extra,
});

const fixture = (eventId, hour, extra = {}) => ({
  eventId: `sr:match:${eventId}`,
  home: `Home ${eventId}`,
  away: `Away ${eventId}`,
  league: 'England · Premier League',
  kickoff: at(hour),
  market: { home: 0.55, draw: 0.25, away: 0.2, over25: 0.52, btts: 0.5 },
  ...extra,
});

const ended = (eventId, halves) => ({
  eventId: `sr:match:${eventId}`,
  matchStatus: 'Ended',
  gameScore: halves,
  setScore: null,
});

test('a ledger entry logs every priced option before kickoff and marks the picked ones', () => {
  const entry = ledgerEntry({
    code: 'abc123',
    picks: [option(1, 15, 1.5, 62.5)],
    candidates: [
      option(1, 15, 1.5, 62.5),
      option(1, 15, 2.1, 45, { marketId: '18', specifier: 'total=2.5', outcomeId: '12' }),
      option(2, 8, 1.4, 70),
      { ...option(3, 16, 1.3, 75), sportySelection: null },
    ],
    fixtures: [fixture(1, 15), fixture(2, 8), fixture(9, 20)],
    target: 5,
    now: NOW,
  });
  assert.equal(entry.code, 'ABC123');
  assert.deepEqual(
    entry.legs.map((leg) => [leg.key, leg.picked]),
    [
      ['sr:match:1|10||9', true],
      ['sr:match:1|18|total=2.5|12', false],
    ],
    'kicked-off and unmapped options are left out; duplicates collapse',
  );
  assert.equal(entry.legs[0].fair, 0.625);
  assert.equal(entry.legs[0].implied, 0.6667);
  assert.equal(entry.legs[0].hoursToKickoff, 6);
  assert.equal(entry.combined, 1.5);
  assert.deepEqual(Object.keys(entry.fixtures), ['sr:match:1'], 'only fixtures with logged options are kept');
  assert.equal(ledgerEntry({ code: 'X', picks: [option(2, 8, 1.4, 70)], now: NOW }), null);
});

test('selections settle from the 90-minute score by their market rules', () => {
  const s = (marketId, outcomeId, specifier = null) => ({ eventId: 'e', marketId, outcomeId, specifier });
  const score = (home, away) => ({ home, away });
  assert.equal(settleFromScore(s('1', '1'), score(2, 1)), 'won');
  assert.equal(settleFromScore(s('1', '2'), score(2, 1)), 'lost');
  assert.equal(settleFromScore(s('10', '9'), score(1, 1)), 'won');
  assert.equal(settleFromScore(s('10', '10'), score(1, 1)), 'lost');
  assert.equal(settleFromScore(s('10', '11'), score(0, 2)), 'won');
  assert.equal(settleFromScore(s('11', '4'), score(1, 1)), 'void', 'draw no bet refunds a draw');
  assert.equal(settleFromScore(s('11', '5'), score(0, 1)), 'won');
  assert.equal(settleFromScore(s('16', '1714', 'hcp=-0.5'), score(1, 0)), 'won');
  assert.equal(settleFromScore(s('16', '1715', 'hcp=-0.5'), score(1, 1)), 'won');
  assert.equal(settleFromScore(s('16', '1714', 'hcp=-1'), score(2, 1)), 'void');
  assert.equal(settleFromScore(s('16', '1714', 'hcp=-0.25'), score(2, 1)), null, 'quarter lines are not settled');
  assert.equal(settleFromScore(s('18', '12', 'total=2.5'), score(2, 1)), 'won');
  assert.equal(settleFromScore(s('18', '13', 'total=2.5'), score(2, 1)), 'lost');
  assert.equal(settleFromScore(s('19', '12', 'total=0.5'), score(0, 3)), 'lost');
  assert.equal(settleFromScore(s('20', '12', 'total=0.5'), score(0, 3)), 'won');
  assert.equal(settleFromScore(s('29', '74'), score(1, 1)), 'won');
  assert.equal(settleFromScore(s('29', '76'), score(1, 1)), 'lost');
  assert.equal(settleFromScore(s('33', '74'), score(2, 0)), 'won');
  assert.equal(settleFromScore(s('34', '74'), score(2, 0)), 'lost');
  assert.equal(settleFromScore(s('882', 'no'), score(2, 0)), null, 'unknown markets stay unsettled');
  assert.equal(settleFromScore(s('800508', '74'), score(2, 0)), null, 'a card market has no score rule');
});

test('both teams to receive a card settles from each team card count', () => {
  const s = (outcomeId) => ({ eventId: 'e', marketId: '800508', outcomeId, specifier: null });
  assert.equal(settleFromCards(s('74'), { home: 1, away: 2 }), 'won');
  assert.equal(settleFromCards(s('74'), { home: 2, away: 0 }), 'lost');
  assert.equal(settleFromCards(s('76'), { home: 2, away: 0 }), 'won');
  assert.equal(settleFromCards(s('76'), { home: 1, away: 1 }), 'lost');
  assert.equal(settleFromCards(s('74'), null), null, 'no card counts, no verdict');
  assert.equal(settleFromCards({ eventId: 'e', marketId: '29', outcomeId: '74' }, { home: 1, away: 1 }), null);
});

test('ESPN card counts read yellow and red per side and never invent a zero', () => {
  const side = (homeAway, stats) => ({
    homeAway,
    statistics: stats.map(([name, displayValue]) => ({ name, displayValue })),
  });
  const summary = (home, away) => ({ boxscore: { teams: [side('home', home), side('away', away)] } });
  assert.deepEqual(
    cardsFromEspnSummary(
      summary(
        [
          ['yellowCards', '2'],
          ['redCards', '0'],
        ],
        [
          ['yellowCards', '1'],
          ['redCards', '1'],
        ],
      ),
    ),
    { home: 2, away: 2 },
  );
  assert.deepEqual(cardsFromEspnSummary(summary([['yellowCards', '0']], [['redCards', '1']])), {
    home: 0,
    away: 1,
  });
  assert.equal(cardsFromEspnSummary(summary([], [['yellowCards', '3']])), null, 'one side with no stats is no verdict');
  assert.equal(cardsFromEspnSummary({}), null);
});

test('a card leg settles once the card counts are read, and counts in its market record', async () => {
  let clock = NOW;
  const cardCalls = [];
  const ledger = createLedger({
    store: createMemoryStore(),
    now: () => clock,
    fetchResults: async () => [ended(1, ['1:0', '1:0'])],
    fetchCards: async (row) => {
      cardCalls.push(row.eventId);
      return { home: 1, away: 0 };
    },
  });
  await ledger.record({
    code: 'CARDS1',
    picks: [
      option(
        1,
        15,
        2.4,
        41,
        { marketId: '800508', outcomeId: '74' },
        { market: 'Both Teams to Receive a Card', pick: 'Yes' },
      ),
    ],
    candidates: [],
    fixtures: [fixture(1, 15)],
    target: 2.4,
  });
  clock = Date.UTC(2030, 0, 5, 21);
  const settled = await ledger.settle({ days: 1, cards: 4 });
  assert.deepEqual(cardCalls, ['sr:match:1']);
  assert.equal(settled.cardLookups, 1);
  const rows = await ledger.rows();
  const card = rows.find((row) => row.key.includes('800508'));
  assert.equal(card.result, 'lost', 'the away team never got a card');
  // The second run needs no card fetch: the counts are stored with the result.
  assert.equal((await ledger.settle({ days: 1, cards: 4 })).cardLookups, 0);
});

test('SportyBet results read as 90-minute scores; postponements void; live games wait', () => {
  assert.deepEqual(resultFromSporty(ended(1, ['1:0', '1:2'])), {
    status: 'ended',
    home: 2,
    away: 2,
    htHome: 1,
    htAway: 0,
  });
  assert.equal(
    resultFromSporty({ ...ended(1, ['1:0', '0:1', '1:0', '4:3']), matchStatus: 'AP' }).home,
    1,
    'extra time and penalties do not count',
  );
  assert.equal(resultFromSporty({ matchStatus: 'Ended', gameScore: [], setScore: '3:1' }).away, 1);
  assert.deepEqual(resultFromSporty({ matchStatus: 'Postponed' }), { status: 'void' });
  assert.equal(resultFromSporty({ matchStatus: 'H2', gameScore: ['1:0'] }), null);
});

test('scoring reports Brier, log loss, ROI and calibration, ignoring voids and pending legs', () => {
  const rows = [
    { fair: 0.7, implied: 0.75, price: 1.33, result: 'won' },
    { fair: 0.7, implied: 0.75, price: 1.33, result: 'won' },
    { fair: 0.7, implied: 0.75, price: 1.33, result: 'lost' },
    { fair: 0.5, implied: 0.53, price: 1.9, result: 'won' },
    { fair: 0.5, implied: 0.53, price: 1.9, result: 'void' },
    { fair: 0.6, implied: 0.63, price: 1.6, result: 'pending' },
  ];
  const score = scoreLegs(rows);
  assert.equal(score.legs, 4);
  assert.equal(score.won, 3);
  assert.equal(score.brier, Number(((0.09 + 0.09 + 0.49 + 0.25) / 4).toFixed(4)));
  assert.ok(score.logLoss > 0);
  assert.equal(score.roiPerLeg, Number(((0.33 + 0.33 - 1 + 0.9) / 4).toFixed(4)));
  assert.deepEqual(
    score.calibration.map((row) => [row.range, row.legs, row.actual]),
    [
      ['50-60%', 1, 1],
      ['70-80%', 3, 0.6667],
    ],
  );
});

test('the ledger settles from the results list, adds form as of kickoff, and exports one row per selection', async () => {
  let clock = NOW;
  const resultCalls = [];
  const formCalls = [];
  const ledger = createLedger({
    store: createMemoryStore(),
    now: () => clock,
    fetchResults: async (start, end, wanted) => {
      resultCalls.push({ start, end, wanted: [...wanted].sort() });
      return [ended(1, ['1:0', '1:0']), ended(2, ['0:0', '0:1']), ended(99, ['5:0', '0:0'])];
    },
    fetchForm: async (row) => {
      formCalls.push(row.eventId);
      return row.eventId === 'sr:match:2'
        ? null
        : {
            home: { played: 6, ppg: 2.1, gf: 1.8, ga: 0.7 },
            away: { played: 6, ppg: 1, gf: 1, ga: 1.5 },
            h2h: { played: 2, homePpg: 1.5 },
          };
    },
  });
  await ledger.record({
    code: 'SLIP1',
    picks: [option(1, 15, 1.5, 62), option(2, 17, 1.8, 51)],
    candidates: [option(1, 15, 2.2, 44, { marketId: '29', outcomeId: '74' })],
    fixtures: [fixture(1, 15), fixture(2, 17)],
    target: 2.7,
  });
  // The same selection from a later build is one observation, not two.
  clock += 60_000;
  await ledger.record({ candidates: [option(1, 15, 1.45, 63)], fixtures: [fixture(1, 15)] });

  assert.deepEqual((await ledger.settle()).lookups, 0, 'nothing is read before the matches end');
  clock = Date.UTC(2030, 0, 5, 21);
  assert.deepEqual(await ledger.settle({ forms: 5 }), {
    lookups: 1,
    settled: 2,
    formLookups: 2,
    cardLookups: 0,
    goalLookups: 0,
    closingLookups: 0,
  });
  assert.deepEqual(resultCalls[0], {
    start: lagosDayWindow('2030-01-05')[0],
    end: lagosDayWindow('2030-01-05')[1],
    wanted: ['sr:match:1', 'sr:match:2'],
  });
  assert.deepEqual(await ledger.settle({ forms: 5 }), {
    lookups: 0,
    settled: 0,
    formLookups: 0,
    cardLookups: 0,
    goalLookups: 0,
    closingLookups: 0,
  });
  assert.deepEqual(formCalls, ['sr:match:1', 'sr:match:2']);

  const rows = await ledger.rows();
  assert.deepEqual(
    rows.map((row) => [row.key, row.price, row.picked, row.result]),
    [
      ['sr:match:1|10||9', 1.5, true, 'won'],
      ['sr:match:2|10||9', 1.8, true, 'lost'],
      ['sr:match:1|29||74', 2.2, false, 'lost'],
    ],
  );
  assert.equal(rows[0].form.home.ppg, 2.1);
  assert.equal(rows[1].form.missing, true);

  const report = await ledger.report();
  assert.deepEqual(report.slips, { logged: 1, settled: 1, won: 0, roi: -1 });
  assert.equal(report.legs.legs, 3);
  assert.equal(report.legs.withForm, 2);
  assert.equal(report.picked.legs, 2);
  assert.equal(report.enoughData, false);

  const csv = ledgerCsv(rows).trim().split('\n');
  assert.equal(csv.length, 4);
  assert.match(csv[0], /^logged_at,kickoff,hours_to_kickoff,source,picked,league,home,away,/);
  assert.match(csv[1], /,1,England · Premier League,Home 1,Away 1,/);
  assert.match(csv[1], /,6,2\.1,1\.8,0\.7,6,1,1,1\.5,2,1\.5,/);
  assert.match(csv[1], /,sr:match:1,10,,9,won,2,0$/);
});

test('a slip that runs over several days settles each kickoff day, not only its first', async () => {
  let clock = NOW;
  const calls = [];
  const ledger = createLedger({
    store: createMemoryStore(),
    now: () => clock,
    fetchResults: async (start, end, wanted) => {
      calls.push({ start, wanted: [...wanted].sort() });
      if (start === lagosDayWindow('2030-01-05')[0]) return [ended(1, ['1:0', '1:0'])];
      if (start === lagosDayWindow('2030-01-06')[0]) return [ended(2, ['1:0', '1:0'])];
      return [];
    },
  });
  const day2 = new Date(Date.UTC(2030, 0, 6, 12)).toISOString();
  await ledger.record({
    code: 'WEEKEND',
    picks: [option(1, 15, 1.5, 62), { ...option(2, 15, 1.5, 62), kickoff: day2 }],
    candidates: [],
    fixtures: [fixture(1, 15), { ...fixture(2, 15), kickoff: day2 }],
  });
  clock = Date.UTC(2030, 0, 5, 21);
  await ledger.settle({ days: 4 });
  assert.deepEqual(
    calls.map((call) => call.wanted),
    [['sr:match:1']],
    'only the first day is due so far',
  );
  assert.deepEqual(
    (await ledger.rows()).map((row) => row.result),
    ['won', 'pending'],
  );
  clock = Date.UTC(2030, 0, 6, 21);
  const second = await ledger.settle({ days: 4 });
  assert.equal(second.lookups, 1);
  assert.equal(second.settled, 1);
  assert.equal(calls.at(-1).start, lagosDayWindow('2030-01-06')[0]);
  assert.deepEqual(calls.at(-1).wanted, ['sr:match:2']);
  assert.deepEqual(
    (await ledger.rows()).map((row) => row.result),
    ['won', 'won'],
  );
  assert.equal((await ledger.report()).slips.won, 1);
});

test('form only counts matches completed before kickoff', () => {
  const match = (id, date, homeId, homeScore, awayId, awayScore, completed = true) => ({
    id,
    competitions: [
      {
        date,
        status: { type: { completed } },
        competitors: [
          { homeAway: 'home', team: { id: homeId }, score: String(homeScore) },
          { homeAway: 'away', team: { id: awayId }, score: String(awayScore) },
        ],
      },
    ],
  });
  const schedule = {
    events: [
      match('a', '2030-01-01T15:00Z', '7', 2, '8', 0),
      match('b', '2030-01-03T15:00Z', '9', 1, '7', 1),
      match('c', '2030-01-05T15:00Z', '7', 0, '8', 3),
      match('d', '2030-01-09T15:00Z', '7', 0, '8', 0, false),
    ],
  };
  const rows = teamMatchesBefore([schedule, schedule], '7', Date.parse('2030-01-05T15:00Z'));
  assert.deepEqual(
    rows.map((row) => [row.gf, row.ga, row.opponentId, row.home]),
    [
      [1, 1, '9', false],
      [2, 0, '8', true],
    ],
    'the match being predicted, later matches and duplicates are excluded',
  );
});

test('CSV cells cannot smuggle spreadsheet formulas', () => {
  const [row] = ledgerEntry({
    code: 'C1',
    picks: [option(1, 15, 1.5, 60, {}, { pick: '=HYPERLINK("x")' })],
    now: NOW,
  }).legs;
  const csv = ledgerCsv([{ ...row, loggedAt: 'x', result: 'pending' }]);
  assert.match(csv, /"'=HYPERLINK\(""x""\)"/);
});

test('the ledger API reports, exports CSV, and explains when there is no database', async () => {
  const origin = 'https://sport-analyst.example';
  const missing = await worker.fetch(new Request(`${origin}/api/ledger`), {});
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).error, /Upstash/);

  const store = createMemoryStore();
  const ledger = createLedger({ store, fetchResults: async () => [], now: () => NOW });
  await ledger.record({ code: 'SLIP1', picks: [option(1, 15, 1.5, 62)], fixtures: [fixture(1, 15)] });
  const env = { TIPSTER_STORE: store };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ data: { tournaments: [] } }));
  try {
    const report = await worker.fetch(new Request(`${origin}/api/ledger`), env);
    assert.equal(report.status, 200);
    const body = await report.json();
    assert.equal(body.slips.logged, 1);
    assert.equal(body.legs.pending, 1);

    const csv = await worker.fetch(new Request(`${origin}/api/ledger/export.csv`), env);
    assert.equal(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal((await csv.text()).trim().split('\n').length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
