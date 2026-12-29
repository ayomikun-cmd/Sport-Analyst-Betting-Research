import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSlip, createKickoffWatch, isDue, slipAlert, slipProblems } from '../kickoff-check.js';
import { createSchedule } from '../schedule.js';
import { createMemoryStore } from '../tipsters.js';
import { recheckHtml } from '../public/slip-view.js';

const NOW = Date.parse('2026-12-29T18:00:00Z');
const inMinutes = (minutes) => new Date(NOW + minutes * 60_000).toISOString();
const leg = (eventId, extra = {}) => ({
  eventId,
  event: `${eventId} vs Away`,
  label: 'Winner: Home',
  started: false,
  open: true,
  news: { checked: true, against: false },
  ...extra,
});

test('a slip is due from about an hour before its first game until five minutes before', () => {
  assert.equal(isDue(inMinutes(90), NOW), false);
  assert.equal(isDue(inMinutes(60), NOW), true);
  assert.equal(isDue(inMinutes(5), NOW), true);
  assert.equal(isDue(inMinutes(2), NOW), false);
  assert.equal(isDue(null, NOW), false);
});

test('a closed pick and a side missing regulars are problems, a started game is not', () => {
  const found = slipProblems([
    leg('fine'),
    leg('closed', { open: false }),
    leg('short', { news: { checked: true, against: true } }),
    leg('started', { started: true, open: false }),
  ]);
  assert.deepEqual(
    found.map((row) => row.id),
    ['closed', 'short'],
  );
});

test('a bad pick gets a replacement slip, or the same slip without it', async () => {
  const legs = [leg('good'), leg('bad', { news: { checked: true, against: true } })];
  const read = async () => ({ ok: true, legs });
  const swapped = await checkSlip({
    code: 'AAA111',
    read,
    replace: async (problems) => ({ code: 'NEW111', legs: 2, odds: 9, skipped: problems.map((row) => row.id) }),
    without: () => assert.fail('a replacement was found'),
  });
  assert.deepEqual(swapped.repaired.skipped, ['bad']);
  assert.equal(swapped.newsChecked, 2);

  const dropped = await checkSlip({
    code: 'AAA111',
    read,
    replace: async () => null,
    without: async (kept) => ({ code: 'CUT111', legs: kept.length, odds: 4 }),
  });
  assert.deepEqual([dropped.repaired.code, dropped.repaired.legs], ['CUT111', 1]);
});

test('a pick closed for a moment is looked at again before it is called bad', async () => {
  const options = {
    code: 'AAA111',
    read: async () => ({ ok: true, legs: [leg('a'), leg('b', { open: false })] }),
    without: async () => null,
  };
  assert.equal((await checkSlip({ ...options, firstTry: true })).retry, true);
  const second = await checkSlip(options);
  assert.equal(second.problems.length, 1);
  assert.equal(second.repaired, null);
});

function setup(check) {
  const clock = { now: NOW };
  const calls = [];
  const alerts = [];
  const watch = createKickoffWatch({
    store: createMemoryStore(),
    now: () => clock.now,
    check: async (code, firstTry) => {
      calls.push([code, firstTry]);
      return check(code, firstTry);
    },
    tell: async (ids, alert) => alerts.push([ids, alert]),
  });
  return { watch, clock, calls, alerts };
}
const bad = {
  ok: true,
  games: 2,
  newsChecked: 2,
  problems: [{ event: 'A vs B', pick: 'Winner: Home', why: 'SportyBet has closed this pick' }],
  repaired: { code: 'NEW111', legs: 1, odds: 3 },
};

test('a saved slip is checked once, an hour before kickoff, and the phone that saved it is told', async () => {
  const { watch, clock, calls, alerts } = setup(() => bad);
  await watch.add([{ code: 'AAA111', starts: inMinutes(180) }], 'phone');
  await watch.add([{ code: 'AAA111', starts: inMinutes(180) }], 'phone');
  assert.equal(await watch.tick(), 0);
  clock.now += 120 * 60_000;
  assert.equal(await watch.tick(), 1);
  assert.deepEqual(alerts[0][0], ['phone']);
  assert.equal(alerts[0][1].title, 'Use NEW111 instead of AAA111');
  assert.equal((await watch.result('AAA111')).repaired.code, 'NEW111');
  clock.now += 5 * 60_000;
  await watch.add([{ code: 'AAA111', starts: inMinutes(180) }], 'phone');
  assert.equal(await watch.tick(), 0);
  assert.equal(calls.length, 1);
});

test('a check that failed is tried again, then given up', async () => {
  const { watch, clock, calls } = setup(() => ({ ok: false, retry: true, error: 'busy' }));
  await watch.add([{ code: 'AAA111', starts: inMinutes(60) }]);
  for (let round = 0; round < 5; round += 1) {
    await watch.tick();
    clock.now += 5 * 60_000;
  }
  assert.deepEqual(
    calls.map((call) => call[1]),
    [true, false, false],
  );
});

test('a slip with no problems sends nothing, and one that started is dropped', async () => {
  const { watch, clock, calls, alerts } = setup(() => ({ ...bad, problems: [], repaired: null }));
  await watch.add([
    { code: 'AAA111', starts: inMinutes(30) },
    { code: 'BBB222', starts: inMinutes(300) },
    { code: 'CCC333', starts: inMinutes(-10) },
  ]);
  await watch.tick();
  clock.now += 400 * 60_000;
  await watch.tick();
  assert.deepEqual(calls, [['AAA111', true]]);
  assert.equal(alerts.length, 0);
});

test('the timer counts as running only while its calls keep coming', async () => {
  const clock = { now: NOW };
  const schedule = createSchedule({ store: createMemoryStore(), now: () => clock.now });
  assert.equal((await schedule.status()).running, false);
  await schedule.ran();
  clock.now += 10 * 60_000;
  assert.equal((await schedule.status()).running, true);
  clock.now += 10 * 60_000;
  assert.equal((await schedule.status()).running, false);
});

test('the page says what went bad and which code to use, with names escaped', () => {
  const look = { ...bad, at: inMinutes(0), problems: [{ ...bad.problems[0], event: '<b>A</b>' }] };
  const html = recheckHtml(look);
  assert.match(html, /1 pick went bad/);
  assert.match(html, /shareCode=NEW111/);
  assert.doesNotMatch(html, /<b>A<\/b>/);
  assert.match(recheckHtml({ ...look, problems: [], repaired: null }), /every pick is still open/);
  assert.equal(recheckHtml(null), '');
  assert.match(slipAlert('AAA111', { ...look, repaired: null }).title, /Check AAA111 before you bet/);
});
