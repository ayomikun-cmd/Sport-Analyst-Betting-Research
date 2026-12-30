import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedger, halfPick, settleFromScore } from '../ledger.js';
import { gapByMatch, lessonPoints, lostBecause, signPoints, signReport } from '../lessons.js';
import { liveStateFromSporty as liveState, pickStatus } from '../live.js';
import { checkSlip, createKickoffWatch, slipProblems } from '../kickoff-check.js';
import { swapOptions } from '../edit.js';
import { createMemoryStore } from '../tipsters.js';

const pick = (id, result, extra = {}) => ({
  selection: { eventId: `m${id}`, marketId: '1', outcomeId: '1', specifier: null },
  market: '1X2',
  pick: 'Home',
  fair: 0.6,
  price: 1.6,
  picked: true,
  result,
  fixture: { event: `Game ${id}`, market: { home: 0.6, draw: 0.22, away: 0.18, over25: 0.45 } },
  ...extra,
});
const away = { selection: { marketId: '1', outcomeId: '3' } };
const awayPick = (id, result) => {
  const row = pick(id, result, { fair: 0.6 });
  return { ...row, selection: { ...row.selection, ...away.selection } };
};
const signOf = (rows, id) => signReport(rows).find((sign) => sign.id === id);

test('five seasons decide until our own record is big enough', () => {
  assert.equal(signOf([], 'odds-rose').state, 'learned');
  assert.equal(signOf([], 'long-shot').points, -1.8);
  // Tested, but the gap is not clear enough to act on.
  assert.equal(signOf([], 'draw-big-favourite').state, 'watching');
  assert.deepEqual(lessonPoints(signReport([])), { 'odds-rose': -4.8, 'long-shot': -1.8 });
});

test('a bad month does not teach something five seasons deny', () => {
  const month = Array.from({ length: 33 }, (_, index) => awayPick(index, index < 15 ? 'won' : 'lost'));
  const sign = signOf(month, 'away-side');
  assert.equal(sign.points, 0);
  assert.equal(sign.state, 'cleared');
  assert.equal(lostBecause({ ...month.at(-1), closingPrice: 1.6 }, signReport(month)).verdict, 'luck');
  // A long record that keeps saying so is believed in the end.
  const years = Array.from({ length: 1500 }, (_, index) => awayPick(index, index % 20 < 9 ? 'won' : 'lost'));
  assert.equal(signOf(years, 'away-side').state, 'learned');
});

test('a sign with no research is learned from our own picks alone, wins counted too', () => {
  const out = (id, result) => pick(id, result, { newsAgainst: true });
  const bad = Array.from({ length: 120 }, (_, index) => out(index, index % 10 < 4 ? 'won' : 'lost'));
  assert.equal(signOf(bad, 'missing-players').state, 'learned');
  assert.equal(signOf(bad, 'missing-players').points, -6);
  const fine = Array.from({ length: 120 }, (_, index) => out(index, index % 10 < 6 ? 'won' : 'lost'));
  assert.equal(signOf(fine, 'missing-players').state, 'watching');
  assert.equal(signOf(bad.slice(0, 60), 'missing-players').state, 'watching');
});

test('picks on one match count once', () => {
  const same = Array.from({ length: 50 }, () => pick(1, 'lost'));
  assert.equal(gapByMatch(same).matches, 1);
});

test('a lost pick is bad luck unless something warned against it', () => {
  const report = signReport([]);
  assert.equal(lostBecause(pick(1, 'lost'), report).verdict, 'unknown');
  const luck = lostBecause(pick(1, 'lost', { closingPrice: 1.61 }), report);
  assert.equal(luck.verdict, 'luck');
  assert.match(luck.why, /60% chance and nothing warned/);
  const known = lostBecause(pick(1, 'lost', { closingPrice: 1.7 }), report);
  assert.equal(known.verdict, 'avoidable');
  assert.match(known.why, /from 1\.60 to 1\.70/);
  const under = pick(1, 'lost', { selection: { eventId: 'm1', marketId: '18', outcomeId: '13' } });
  under.fixture.market.over25 = 0.6;
  assert.equal(lostBecause(under, report).verdict, 'watching');
});

test('only signs seen while choosing take points off a pick', () => {
  const learned = lessonPoints(signReport([]));
  const longShot = { ...awayPick(1), fair: 22, closingPrice: 9 };
  assert.equal(signPoints(longShot, learned), -1.8);
  assert.equal(signPoints(pick(1), learned), 0);
  assert.equal(signPoints(longShot, null), 0);
});

test('an edit marks down learned signs and never swaps to a pick team news is against', () => {
  const market = (id, odds) => ({
    id,
    desc: id,
    specifier: null,
    active: true,
    outcomes: odds.map((price, index) => ({ id: String(index + 1), desc: `o${index + 1}`, odds: price })),
  });
  const tree = [market('219', [1.92, 1.92]), market('29', [1.95, 1.95])];
  const selection = { eventId: 'e', marketId: '5', outcomeId: '1', specifier: null };
  const start = { selection, family: 'other', price: 1.92, fair: 0.45, value: 0.9 };
  const leg = { eventId: 'e', home: 'A', away: 'B' };
  const best = swapOptions(leg, start, tree)[0].selection.marketId;
  const lean = (option) => (option.selection.marketId === best ? -0.06 : 0);
  assert.notEqual(swapOptions(leg, start, tree, { lean })[0].selection.marketId, best);
  assert.deepEqual(swapOptions(leg, start, tree, { against: () => true }), []);
});

test('half-time and second-half bets settle on the goals of that half', () => {
  const score = { home: 2, away: 1, htHome: 1, htAway: 1 };
  const settle = (marketId, outcomeId, specifier = null) => settleFromScore({ marketId, outcomeId, specifier }, score);
  assert.equal(settle('60', '2'), 'won');
  assert.equal(settle('60', '1'), 'lost');
  assert.equal(settle('83', '1'), 'won');
  assert.equal(settle('68', '12', 'total=1.5'), 'won');
  assert.equal(settle('90', '12', 'total=1.5'), 'lost');
  assert.equal(settle('75', '74'), 'won');
  assert.equal(settleFromScore({ marketId: '60', outcomeId: '2' }, { home: 1, away: 1 }), null);
  assert.equal(halfPick({ marketId: '1' }, score), null);
});

test('the live tracker follows a first-half draw and closes it at half-time', () => {
  const draw = { selection: { marketId: '60', outcomeId: '2' } };
  const second = { selection: { marketId: '83', outcomeId: '1' } };
  const state = (matchStatus, gameScore, status = 1) =>
    liveState({ eventId: 'sr:match:1', matchStatus, gameScore, setScore: gameScore.at(-1), status });
  const early = state('H1', ['0:0']);
  assert.equal(pickStatus(draw, early).status, 'winning');
  assert.equal(pickStatus(second, early).status, 'pending');
  const half = pickStatus(draw, state('HT', ['1:1']));
  assert.deepEqual([half.status, half.final, half.detail], ['won', true, 'Half-time 1–1']);
  const later = state('H2', ['1:1', '1:0']);
  assert.equal(pickStatus(draw, later).status, 'won');
  assert.equal(pickStatus(second, later).status, 'winning');
  const over = state('Ended', ['1:1', '0:2'], 4);
  assert.equal(pickStatus(draw, over).status, 'won');
  assert.equal(pickStatus(second, over).status, 'lost');
  assert.equal(pickStatus(draw, state('Ended', ['3:1'], 4)).status, 'unknown');
});

test('odds that rose since the slip was made are a problem before kickoff', async () => {
  const leg = (eventId, price) => ({ eventId, event: eventId, label: 'Home', price, open: true, started: false });
  const legs = [leg('a', 1.6), leg('b', 1.52), leg('c', 2)];
  const found = slipProblems(legs, { a: 1.5, b: 1.5 });
  assert.deepEqual(
    found.map((row) => row.id),
    ['a'],
  );
  assert.match(found[0].why, /rose from 1\.50 to 1\.60/);
  assert.deepEqual(slipProblems(legs), []);

  let clock = Date.parse('2030-01-05T08:00:00Z');
  const watch = createKickoffWatch({
    store: createMemoryStore(),
    now: () => clock,
    check: (code, firstTry, was) =>
      checkSlip({
        code,
        firstTry,
        was,
        read: async () => ({ ok: true, legs }),
        without: async (good) => ({ code: 'NEW', legs: good.length }),
      }),
  });
  const starts = '2030-01-05T12:00:00Z';
  await watch.add([{ code: 'OLD', starts, prices: { a: 1.5, b: 1.5 } }]);
  // Opening My slips again later must not move the starting odds.
  await watch.add([{ code: 'OLD', starts, prices: { a: 1.6, b: 1.5 } }]);
  clock = Date.parse('2030-01-05T11:00:00Z');
  await watch.tick();
  const saved = await watch.result('OLD');
  assert.equal(saved.problems.length, 1);
  assert.deepEqual(saved.repaired, { code: 'NEW', legs: 2 });
});

test('built and edited picks get a closing price and end up in the lessons', async () => {
  let clock = Date.parse('2030-01-05T09:00:00Z');
  const asked = [];
  const ledger = createLedger({
    store: createMemoryStore(),
    now: () => clock,
    fetchClosing: async (match, selections) => {
      asked.push(match.eventId);
      return Object.fromEntries(
        selections.map((row) => [`${row.eventId}|${row.marketId}|${row.specifier ?? ''}|${row.outcomeId}`, 1.8]),
      );
    },
    fetchResults: async () => [{ eventId: 'sr:match:1', matchStatus: 'Ended', gameScore: ['0:1', '0:0'] }],
  });
  const slip = (code, source) => ({
    code,
    source,
    picks: [
      {
        event: 'A vs B',
        kickoff: '2030-01-06T15:00:00Z',
        market: '1X2',
        pick: 'Home',
        price: 1.6,
        fair: 60,
        news: { checked: true, against: false },
        sportySelection: { eventId: 'sr:match:1', marketId: '1', outcomeId: '1', specifier: null },
      },
    ],
    fixtures: [{ eventId: 'sr:match:1', event: 'A vs B', home: 'A', away: 'B', market: { home: 0.6 } }],
  });
  await ledger.record(slip('BUILT1', 'build'));
  await ledger.record(slip('EDITED', 'edit'));
  assert.equal(await ledger.closings(), 0);
  clock = Date.parse('2030-01-06T14:10:00Z');
  assert.equal(await ledger.closings(), 1);
  assert.equal(await ledger.closings(), 0);
  assert.deepEqual(asked, ['sr:match:1']);
  clock = Date.parse('2030-01-06T19:00:00Z');
  await ledger.settle();
  const report = await ledger.report();
  assert.equal(report.slips.logged, 1);
  assert.deepEqual(report.lessons.lost, { total: 1, avoidable: 1, watching: 0, luck: 0, unknown: 0 });
  assert.match(report.lessons.recent[0].why, /1\.60 to 1\.80/);
  assert.deepEqual(report.lessons.shared[0].codes, ['BUILT1', 'EDITED']);
});
