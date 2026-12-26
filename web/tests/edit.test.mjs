import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import {
  choosePicks,
  createEditScorecard,
  currentPick,
  fairChance,
  legsForTarget,
  plainPick,
  slipStatus,
  swapOptions,
} from '../edit.js';
import { createMemoryStore } from '../tipsters.js';

const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, message);
const market = (id, specifier, desc, outcomes, extra = {}) => ({
  id,
  specifier,
  desc,
  outcomes: outcomes.map(([outcomeId, name, odds]) => ({ id: outcomeId, desc: name, odds })),
  active: true,
  ...extra,
});
const result = market('1', null, '1X2', [
  ['1', 'Home', 2],
  ['2', 'Draw', 3.5],
  ['3', 'Away', 3.6],
]);
const legOn = (marketId, outcomeId, specifier = null) => ({
  eventId: 'sr:match:1',
  home: 'Lens',
  away: 'Brest',
  sourceSelection: { eventId: 'sr:match:1', marketId, outcomeId, specifier },
});
const pick = (price, fair, family = 'result') => ({ price, fair, value: fair === null ? null : fair * price, family });
const row = (original, options = []) => ({ leg: {}, original, options });

test('chance is the price without the margin, and double chance comes from the 1X2', () => {
  const total = 1 / 2 + 1 / 3.5 + 1 / 3.6;
  const double = market('10', null, 'Double Chance', [
    ['9', 'Home or Draw', 1.25],
    ['10', 'Home or Away', 1.25],
    ['11', 'Draw or Away', 1.7],
  ]);
  close(fairChance(result, '1', [result]), 0.5 / total);
  close(fairChance(double, '9', [result, double]), (0.5 + 1 / 3.5) / total);
  assert.equal(fairChance(double, '9', [double]), null, 'no 1X2 to read it from');
  const overlapping = market('900', null, 'Overlapping', [
    ['1', 'A', 1.3],
    ['2', 'B', 1.3],
  ]);
  assert.equal(fairChance(overlapping, '1', [overlapping]), null, 'outcomes that overlap are not trusted');
});

test('picks read with team names', () => {
  assert.equal(plainPick('Home (+1.5)', 'Lens', 'Brest'), 'Lens +1.5');
  assert.equal(plainPick('Draw or Away', 'Lens', 'Brest'), 'Draw or Brest');
  assert.equal(plainPick('Home or Away', 'Lens', 'Brest'), 'No draw');
  assert.equal(plainPick('Home', 'A$&B', 'Brest'), 'A$&B');
});

test('a swap must beat the old pick at similar odds, on an open half line', () => {
  const goals = (specifier, over, under, extra) =>
    market(
      '18',
      specifier,
      'Over/Under',
      [
        ['12', 'Over', over],
        ['13', 'Under', under],
      ],
      extra,
    );
  const handicap = market('16', 'hcp=-0.5', 'Handicap', [
    ['1714', 'Home (-0.5)', 2.02],
    ['1715', 'Away (+0.5)', 1.9],
  ]);
  const tree = [
    result,
    goals('total=2.5', 2.05, 1.9),
    goals('total=3', 2, 1.99),
    goals('total=3.5', 2.05, 1.94, { active: false }),
    goals('total=1.5', 1.2, 4.8),
    handicap,
  ];
  const leg = legOn('1', '1');
  const original = currentPick(leg, tree);
  assert.equal(original.price, 2);
  const options = swapOptions(leg, original, tree);
  assert.ok(options.length);
  for (const option of options) {
    assert.ok(['total=2.5', 'hcp=-0.5'].includes(option.selection.specifier), option.selection.specifier);
    assert.ok(option.value > original.value);
    assert.ok(option.price >= 1.7 && option.price <= 2.5);
  }
  assert.ok(options.every((option, index) => !index || options[index - 1].value >= option.value));

  assert.deepEqual(swapOptions(leg, original, tree, { sameKind: true }), []);
  assert.equal(currentPick(legOn('18', '12', 'total=3.5'), tree), null, 'a suspended pick is gone');
});

test('likely picks only replaces an unlikely pick, and a likely pick never becomes unlikely', () => {
  const goals = (line, over, under) =>
    market('18', `total=${line}`, 'Over/Under', [
      ['12', 'Over', over],
      ['13', 'Under', under],
    ]);
  const tree = [result, goals('2.5', 1.6, 2.4), goals('1.5', 1.17, 5.2)];
  const unlikely = legOn('18', '13', 'total=2.5');
  const original = currentPick(unlikely, tree);
  assert.ok(original.fair < 0.5);
  const options = swapOptions(unlikely, original, tree, { likely: true });
  assert.deepEqual(
    options.map((option) => option.pick),
    ['Over'],
    'the 1.17 pick is likely too, but pays too little',
  );
  const [swapped] = choosePicks([{ leg: unlikely, original, options }], { likely: true });
  assert.match(swapped.why, /old pick had about a 40% chance\. This one has about 60%/);
  assert.deepEqual(
    swapOptions(legOn('1', '3'), currentPick(legOn('1', '3'), [result]), [result], { likely: true }),
    [],
  );

  // 1.90 at 50.3% must not move to a better-value pick that lands less than half the time.
  const even = goals('3.5', 1.9, 1.92);
  const cheap = market('16', 'hcp=-0.5', 'Handicap', [
    ['1714', 'Home (-0.5)', 2.08],
    ['1715', 'Away (+0.5)', 1.92],
  ]);
  const leg = legOn('18', '12', 'total=3.5');
  const start = currentPick(leg, [even, cheap]);
  assert.ok(start.fair >= 0.5);
  assert.ok(swapOptions(leg, start, [even, cheap]).every((option) => option.fair >= 0.5));
});

test('a mixed slip does not drift into all overs and unders', () => {
  const goals = pick(1.5, 0.64, 'goals');
  const other = pick(1.5, 0.63, 'handicap');
  const rows = Array.from({ length: 6 }, () => row(pick(1.5, 0.6), [goals, other]));
  const families = choosePicks(rows).map((entry) => entry.pick.family);
  assert.equal(families.filter((family) => family === 'goals').length, 3);
  assert.equal(families.filter((family) => family === 'handicap').length, 3);

  const [kept] = choosePicks([row(pick(1.5, 0.6))]);
  assert.equal(kept.swapped, false);
  assert.equal(kept.why, null);
});

test('the target is met with the best chance any set of legs offers', () => {
  const picks = [pick(1.5, 0.64), pick(2, 0.45), pick(1.3, 0.72), pick(3, 0.32), pick(1.8, 0.5), pick(1.4, 0.7)];
  const rows = picks.map((entry) => ({ pick: entry }));
  const score = (set) => ({
    price: set.reduce((total, entry) => total * entry.pick.price, 1),
    chance: set.reduce((total, entry) => total * entry.pick.fair, 1),
  });
  for (const target of [2, 5, 12]) {
    let best = 0;
    for (let mask = 1; mask < 1 << rows.length; mask += 1) {
      const { price, chance } = score(rows.filter((_, index) => mask & (1 << index)));
      if (price >= target) best = Math.max(best, chance);
    }
    const chosen = legsForTarget(rows, target, 50);
    const got = score(chosen.rows);
    assert.equal(chosen.reached, true);
    assert.ok(got.price >= target, `${got.price} reaches ${target}`);
    assert.ok(got.chance >= best * 0.98, `${got.chance} is the best chance, ${best}`);
  }
  assert.deepEqual(legsForTarget(rows, 1000, 50), { rows: legsForTarget(rows, null, 50).rows, reached: false });
  assert.equal(legsForTarget(rows, null, 4).rows.length, 4);
});

test('slip status follows its legs', () => {
  assert.equal(slipStatus(['won', 'void']), 'won');
  assert.equal(slipStatus(['won', 'pending']), 'open');
  assert.equal(slipStatus(['lost', 'pending']), 'lost');
  assert.equal(slipStatus(['won', 'partial']), 'unknown');
});

test('the scorecard settles old and new picks, keeps early results and counts a repeated swap once', async () => {
  const kickoff = Date.UTC(2030, 0, 5, 15);
  let clock = kickoff - 3_600_000;
  const results = {};
  const store = createMemoryStore();
  const card = createEditScorecard({ store, readResults: async (code) => results[code] || null, now: () => clock });
  const full = (n, name, price, fair, family) => ({
    selection: { eventId: `sr:match:${n}`, marketId: name, outcomeId: '1', specifier: null },
    market: name,
    pick: name,
    ...pick(price, fair, family),
  });
  const make = (n, late = 0) => ({
    leg: { eventId: `sr:match:${n}`, event: `M${n}`, kickoff: new Date(kickoff + late).toISOString() },
    original: full(n, 'old', 2, 0.45),
    pick: full(n, 'new', 1.5, 0.64, 'goals'),
    swapped: true,
  });
  const same = make(3, 86_400_000);
  same.pick = same.original;
  same.swapped = false;
  const rows = [make(1), make(2), same];
  await card.record({ id: 'a'.repeat(16), code: 'OLD', editedCode: 'NEW1', target: 3, rows, kept: rows });
  await card.record({ id: 'b'.repeat(16), code: 'OLD', editedCode: 'NEW2', target: 2, rows, kept: rows.slice(0, 1) });
  assert.equal((await card.settle()).checked, 0, 'nothing has finished');

  const map = (...values) => new Map(values.map((value, index) => [`sr:match:${index + 1}`, value]));
  clock = kickoff + 4 * 3_600_000;
  results.OLD = map('lost', 'won', 'pending');
  results.NEW1 = map('won', 'won', 'pending');
  results.NEW2 = map('won');
  await card.settle();
  let report = await card.report(['a'.repeat(16)]);
  assert.equal(report.swaps.count, 2, 'match 1 is on both edits and counts once');
  assert.deepEqual([report.swaps.before.won, report.swaps.after.won], [1, 2]);
  assert.equal(report.swaps.before.per100, 100);
  assert.equal(report.swaps.after.per100, 150);
  assert.equal(report.kinds[0].label, 'Result');
  assert.equal(report.enoughData, false);
  assert.equal(report.mine[0].original.status, 'lost');
  assert.equal(report.mine[0].edit.status, 'open');

  // The original expires before its last match; the unchanged leg still settles.
  clock += 86_400_000;
  delete results.OLD;
  results.NEW1 = map('pending', 'pending', 'won');
  await card.settle();
  report = await card.report(['a'.repeat(16)]);
  assert.deepEqual(report.edited, { won: 2, lost: 0 });
  assert.deepEqual([report.mine[0].original.won, report.mine[0].original.lost], [2, 1]);

  clock += 20 * 86_400_000;
  await card.settle();
  report = await card.report();
  assert.equal(report.open, 0);
  assert.equal(report.edits, 2, 'finished edits are not counted twice');
});

test('a pick SportyBet drops from a settled code is marked as having no result', async () => {
  const kickoff = Date.UTC(2030, 0, 5, 15);
  let clock = kickoff - 3_600_000;
  const store = createMemoryStore();
  const readResults = async (code) => new Map(code === 'NEW1' ? [['sr:match:1', 'won']] : []);
  const card = createEditScorecard({ store, readResults, now: () => clock });
  const side = (marketId) => ({
    selection: { eventId: 'sr:match:1', marketId, outcomeId: '12', specifier: null },
    market: marketId,
    pick: marketId,
    ...pick(1.5, 0.6, 'goals'),
  });
  const rows = [
    {
      leg: { eventId: 'sr:match:1', event: 'M1', kickoff: new Date(kickoff).toISOString() },
      original: side('60180'),
      pick: side('18'),
      swapped: true,
    },
  ];
  await card.record({ id: 'c'.repeat(16), code: 'OLD', editedCode: 'NEW1', target: 2, rows, kept: rows });
  clock = kickoff + 4 * 3_600_000;
  await card.settle();
  let report = await card.report(['c'.repeat(16)]);
  assert.equal(report.mine[0].original.status, 'open', 'it may still arrive the same day');
  assert.equal(report.unscored, 0);
  clock = kickoff + 25 * 3_600_000;
  await card.settle();
  report = await card.report(['c'.repeat(16)]);
  assert.equal(report.mine[0].original.status, 'unknown');
  assert.equal(report.mine[0].original.noResult, 1);
  assert.equal(report.mine[0].edit.status, 'won');
  assert.deepEqual([report.swaps.count, report.unscored, report.open], [0, 1, 0]);
});

test('POST /api/edit mints an edited code, retries without a refused pick and records it', async () => {
  const originalFetch = globalThis.fetch;
  const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  const soon = Date.now() + 5 * 3_600_000;
  const starts = [soon, soon, soon, soon, Date.now() - 60_000];
  const selections = starts.map((_, n) => ({
    eventId: `sr:match:77${n}`,
    marketId: '1',
    specifier: null,
    outcomeId: '1',
  }));
  const posted = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      posted.push(body.selections);
      const refused = body.selections.filter((entry) => entry.eventId === 'sr:match:770');
      if (refused.length) return json({ bizCode: 19000, data: { unavailableOutcomes: refused } });
      return json({ bizCode: 10000, data: { shareCode: 'EDITED', ticket: { selections: body.selections } } });
    }
    if (url.pathname.endsWith('/orders/share/ORIG77')) {
      return json({
        bizCode: 10000,
        data: {
          ticket: { selections },
          outcomes: selections.map((selection, n) => ({
            eventId: selection.eventId,
            homeTeamName: `Home ${n}`,
            awayTeamName: `Away ${n}`,
            estimateStartTime: starts[n],
            markets: [{ id: '1', desc: '1X2', outcomes: [{ id: '1', desc: 'Home', odds: '2.00' }] }],
          })),
        },
      });
    }
    if (url.pathname.endsWith('/factsCenter/event')) {
      const row = (id, desc, odds) => ({ id, desc, odds: String(odds), isActive: 1 });
      return json({
        data: {
          markets: [
            {
              id: '1',
              desc: '1X2',
              status: 0,
              outcomes: [row('1', 'Home', 2), row('2', 'Draw', 3.3), row('3', 'Away', 3.4)],
            },
            {
              id: '16',
              desc: 'Asian Handicap',
              specifier: 'hcp=-0.5',
              status: 0,
              outcomes: [row('1714', 'Home (-0.5)', 2.04), row('1715', 'Away (+0.5)', 1.88)],
            },
          ],
        },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const env = { TIPSTER_STORE: createMemoryStore() };
  const origin = 'https://sport-analyst.example';
  const post = (body) =>
    worker.fetch(
      new Request(`${origin}/api/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify(body),
      }),
      env,
    );
  try {
    const response = await post({ code: 'orig77', target: 4 });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.bookingCode.code, 'EDITED');
    assert.equal(data.reached, true);
    assert.equal(data.legs.length, 2);
    assert.ok(data.combined >= 4);
    assert.equal(data.legs[0].from.pick, `${data.legs[0].event.split(' v ')[0]}`);
    assert.match(data.legs[0].pick, /-0\.5$/);
    assert.match(data.legs[0].why, /keeps about/);
    assert.equal(posted.length, 2);
    assert.ok(posted[1].every((entry) => entry.marketId === '16' && entry.eventId !== 'sr:match:770'));
    assert.deepEqual(data.left.map((entry) => entry.reason).sort(), [
      'Already kicked off.',
      'Not needed to reach your odds.',
      'SportyBet would not accept this pick.',
    ]);

    const score = await (await worker.fetch(new Request(`${origin}/api/edit/score?ids=${data.id},nope`), env)).json();
    assert.equal(score.mine.length, 1);
    assert.equal(score.mine[0].original.legs, 3, 'the refused match is on neither side');
    assert.equal(score.mine[0].editedCode, 'EDITED');

    const none = await post({ code: 'ORIG77', target: 4, likely: true });
    assert.equal(none.status, 422);
    assert.match((await none.json()).error, /None of these matches has a likely pick/);

    assert.equal((await post({ code: 'ORIG77', target: 1 })).status, 400);
    assert.equal((await post({ code: '' })).status, 400);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
