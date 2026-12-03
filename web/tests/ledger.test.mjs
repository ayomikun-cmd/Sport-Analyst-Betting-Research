import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { settleShareEvents } from '../worker.js';
import { createLedger, ledgerCsv, ledgerEntry, scoreLegs } from '../ledger.js';
import { createMemoryStore } from '../tipsters.js';

const NOW = Date.UTC(2030, 0, 5, 9, 0);
const at = (h) => new Date(Date.UTC(2030, 0, 5, h)).toISOString();

const pick = (eventId, hour, price, fair, extra = {}) => ({
  event: `Home ${eventId} vs Away ${eventId}`,
  league: 'Premier League',
  kickoff: at(hour),
  market: 'Double chance',
  marketFamily: 'double-chance',
  marketRole: 'core',
  pick: 'Home or draw',
  price,
  fair,
  sportySelection: { eventId: `sr:match:${eventId}`, marketId: '10', specifier: null, outcomeId: '9' },
  ...extra,
});

function sharePayload(results) {
  return {
    outcomes: results.map(([eventId, isWinning]) => ({
      eventId: `sr:match:${eventId}`,
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      setScore: isWinning ? '2:0' : '0:1',
      markets: [{ id: '10', status: 3, outcomes: [{ id: '9', odds: '1.5', isWinning }] }],
    })),
    ticket: {
      selections: results.map(([eventId]) => ({ eventId: `sr:match:${eventId}`, marketId: '10', outcomeId: '9' })),
    },
  };
}

test('ledger entries keep pre-kickoff legs, turn percentages into probabilities and record context', () => {
  const entry = ledgerEntry({
    code: 'abc123',
    picks: [pick(1, 15, 1.5, 62.5), pick(2, 8, 1.4, 70), { ...pick(3, 16, 1.3, 75), sportySelection: null }],
    target: 5,
    now: NOW,
  });
  assert.equal(entry.code, 'ABC123');
  assert.equal(entry.legs.length, 1, 'kicked-off and unmapped legs are left out');
  const [leg] = entry.legs;
  assert.equal(leg.fair, 0.625);
  assert.equal(leg.implied, 0.6667);
  assert.equal(leg.hoursToKickoff, 6);
  assert.equal(leg.key, 'sr:match:1|10||9');
  assert.equal(entry.target, 5);
  assert.equal(ledgerEntry({ code: 'X', picks: [pick(2, 8, 1.4, 70)], now: NOW }), null);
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

test('the ledger settles finished slips from SportyBet and exports one row per selection', async () => {
  let clock = NOW;
  const lookups = [];
  const ledger = createLedger({
    store: createMemoryStore(),
    settle: settleShareEvents,
    now: () => clock,
    fetchShare: async (code) => {
      lookups.push(code);
      return code === 'SLIP1'
        ? sharePayload([
            [1, 1],
            [2, 0],
          ])
        : sharePayload([[1, 1]]);
    },
  });
  await ledger.record({ code: 'SLIP1', picks: [pick(1, 15, 1.5, 62), pick(2, 17, 1.8, 51)], target: 2.7 });
  // The same selection on a second slip is one observation, not two.
  await ledger.record({ code: 'SLIP2', picks: [pick(1, 15, 1.45, 63)] });

  assert.deepEqual(await ledger.settle(), { lookups: 0, settled: 0 }, 'nothing is read before the matches end');
  clock = Date.UTC(2030, 0, 5, 21);
  assert.deepEqual(await ledger.settle(), { lookups: 2, settled: 2 });
  assert.deepEqual(await ledger.settle(), { lookups: 0, settled: 0 }, 'settled slips are not read again');
  assert.deepEqual(lookups, ['SLIP1', 'SLIP2']);

  const rows = await ledger.rows();
  assert.deepEqual(
    rows.map((row) => [row.selection.eventId, row.price, row.result]),
    [
      ['sr:match:1', 1.5, 'won'],
      ['sr:match:2', 1.8, 'lost'],
    ],
  );
  const report = await ledger.report();
  assert.deepEqual(report.slips, { logged: 2, settled: 2, won: 1, roi: Number(((1.45 - 1 - 1) / 2).toFixed(4)) });
  assert.equal(report.legs.legs, 2);
  assert.equal(report.enoughData, false);

  const csv = ledgerCsv(rows).trim().split('\n');
  assert.equal(csv.length, 3);
  assert.match(csv[0], /^logged_at,kickoff,/);
  assert.match(csv[1], /,sr:match:1,10,,9,won,2:0$/);
});

test('CSV cells cannot smuggle spreadsheet formulas', () => {
  const [row] = ledgerEntry({ code: 'C1', picks: [pick(1, 15, 1.5, 60, { event: '=HYPERLINK("x")' })], now: NOW }).legs;
  const csv = ledgerCsv([{ ...row, loggedAt: 'x', result: 'pending' }]);
  assert.match(csv, /"'=HYPERLINK\(""x""\)"/);
});

test('the ledger API reports, exports CSV, and explains when there is no database', async () => {
  const origin = 'https://sport-analyst.example';
  const missing = await worker.fetch(new Request(`${origin}/api/ledger`), {});
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).error, /Upstash/);

  const store = createMemoryStore();
  const ledger = createLedger({ store, settle: settleShareEvents, fetchShare: async () => null, now: () => NOW });
  await ledger.record({ code: 'SLIP1', picks: [pick(1, 15, 1.5, 62)] });
  const env = { TIPSTER_STORE: store };

  const report = await worker.fetch(new Request(`${origin}/api/ledger`), env);
  assert.equal(report.status, 200);
  const body = await report.json();
  assert.equal(body.slips.logged, 1);
  assert.equal(body.legs.pending, 1);

  const csv = await worker.fetch(new Request(`${origin}/api/ledger/export.csv`), env);
  assert.equal(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal((await csv.text()).trim().split('\n').length, 2);
});
