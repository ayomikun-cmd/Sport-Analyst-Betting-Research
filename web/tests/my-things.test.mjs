import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { createMemoryStore, tipsterInsights } from '../tipsters.js';
import { MAX_SYNC_DATA } from '../sync.js';
import { joinSaved, keysFor, lock, newCode, readCode, showCode, unlock } from '../public/sync-code.js';
import { backOf, monthMoney, placedOdds, settleBets } from '../public/money.js';
import { normalizeRecords } from '../public/record-store.js';

test('a code reads back however it is typed, and nothing else passes', () => {
  const code = newCode();
  assert.equal(readCode(showCode(code).toLowerCase()), code);
  assert.equal(readCode(` ${showCode(code).replace(/-/g, ' ')} `), code);
  assert.equal(readCode(code.slice(1)), null);
  assert.equal(readCode(`0${code.slice(1)}`), null);
  assert.notEqual(newCode(), code);
});

test('saved things move to a new phone, and only the code opens them', async () => {
  const store = createMemoryStore();
  const call = async (body) => {
    const response = await worker.fetch(
      new Request('https://sa.test/api/sync', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { TIPSTER_STORE: store },
    );
    return { status: response.status, data: await response.json() };
  };
  const code = newCode();
  const { id, key } = await keysFor(code);
  const things = { 'sa.follows': ['moore'], note: '₦100 naïve' };
  const data = await lock(key, things);
  assert.doesNotMatch(Buffer.from(data, 'base64').toString('latin1'), /moore|follows/);

  assert.equal((await call({ action: 'load', id })).status, 404);
  const first = await call({ action: 'save', id, rev: 0, data });
  assert.equal(first.data.rev, 1);
  const loaded = await call({ action: 'load', id });
  assert.deepEqual(await unlock((await keysFor(code)).key, loaded.data.data), things);
  await assert.rejects(unlock((await keysFor(newCode())).key, loaded.data.data));

  // The new phone carries on; the old one may not write over it.
  assert.equal((await call({ action: 'save', id, rev: 1, data })).data.rev, 2);
  assert.equal((await call({ action: 'save', id, rev: 1, data })).status, 409);

  assert.equal((await call({ action: 'save', id: 'short', rev: 0, data })).status, 400);
  assert.equal((await call({ action: 'save', id, rev: 2, data: '<b>' })).status, 400);
  assert.equal((await call({ action: 'save', id, rev: 2, data: 'A'.repeat(MAX_SYNC_DATA + 4) })).status, 413);
  await call({ action: 'remove', id });
  assert.equal((await call({ action: 'load', id })).status, 404);

  // One address cannot fill the database with new codes.
  const statuses = [];
  for (let n = 0; n < 7; n += 1) statuses.push((await call({ action: 'save', id: String(n).repeat(64), data })).status);
  assert.equal(statuses.at(-1), 429);
});

test('restoring joins what both phones have', () => {
  assert.deepEqual(joinSaved(['a', 'b'], ['b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(
    joinSaved([{ code: 'ONE1', told: [1] }], [{ code: 'ONE1' }, { code: 'TWO2' }]).map((row) => row.code),
    ['ONE1', 'TWO2'],
  );
  assert.deepEqual(joinSaved({ a: 1 }, { a: 2, b: 3 }), { a: 1, b: 3 });
  assert.equal(joinSaved(undefined, 5), 5);
  assert.equal(joinSaved(0, 700), 700);
});

const bet = (extra) => ({
  id: extra.id || extra.code,
  slip: 'slip',
  odds: 10,
  stake: 100,
  status: 'open',
  date: '2026-12-10T12:00:00.000Z',
  ...extra,
});

test('the month adds up, with open bets left out of the result', () => {
  const now = new Date('2026-12-29T12:00:00Z');
  const bets = [
    bet({ code: 'WON1', status: 'won', paid: 900 }),
    bet({ code: 'LOST1', status: 'lost' }),
    bet({ code: 'CASH1', status: 'cashed', paid: 60 }),
    bet({ code: 'OPEN1' }),
    bet({ code: 'NOV1', status: 'lost', date: '2026-11-10T12:00:00.000Z' }),
  ];
  const month = monthMoney(bets, now);
  assert.deepEqual(
    [month.bets, month.staked, month.back, month.waiting, month.net, month.won, month.settled],
    [4, 400, 960, 100, 660, 1, 3],
  );
  assert.equal(monthMoney(bets, now, 1).net, -100);
  // January looks back at December of the year before.
  assert.equal(monthMoney(bets, new Date('2027-01-03T12:00:00Z'), 1).bets, 4);
  assert.deepEqual(normalizeRecords(bets), bets);
});

test('placed bets settle themselves, without the odds of a void game', () => {
  const legs = (...results) => results.map((result, index) => ({ eventId: `g${index}`, result }));
  const checks = new Map([
    ['WON1', { status: 'won', legs: legs('won', 'void') }],
    ['LOST1', { status: 'lost', legs: legs('lost', 'pending') }],
    ['VOID1', { status: 'won', legs: legs('void', 'void') }],
    ['RUN1', { status: 'running', legs: legs('won', 'pending') }],
    ['BAD1', { error: 'not read', legs: [] }],
  ]);
  const bets = [...checks.keys()].map((code) => bet({ code }));
  const prices = { g0: { price: 5 }, g1: { price: 2 } };
  const settled = settleBets(bets, checks, () => prices);
  assert.equal(settled.changed, true);
  assert.deepEqual(
    settled.bets.map((row) => [row.code, row.status, backOf(row)]),
    [
      ['WON1', 'won', 500],
      ['LOST1', 'lost', 0],
      ['VOID1', 'push', 100],
      ['RUN1', 'open', null],
      ['BAD1', 'open', null],
    ],
  );
  assert.equal(settleBets(settled.bets, checks).changed, false);
  assert.equal(placedOdds({ legs: prices }, { legs: legs('won', 'pending') }), 10);
  assert.equal(placedOdds({ legs: { g0: { price: 5 } } }, { legs: legs('won', 'pending') }), null);
});

test("a punter's page counts odds bands and near misses", () => {
  const pick = (odds, status, right, wrong, extra = {}) => ({
    valid: true,
    postedAt: '2026-12-01T00:00:00Z',
    odds,
    status,
    settledOdds: odds,
    scored: true,
    score: { right, wrong },
    ...extra,
  });
  const found = tipsterInsights({
    picks: [
      pick(5, 'won', 3, 0),
      pick(9.99, 'lost', 2, 1),
      pick(10, 'lost', 4, 2),
      pick(2000, 'lost', 19, 1),
      pick(50, 'won', 5, 0, { valid: false }),
      pick(null, 'lost', 1, 1, { priced: false }),
      pick(8, 'open', 0, 0, { scored: false }),
    ],
    book: {
      kinds: { goals: { won: 5, lost: 2, priced: 0, returned: 0 }, btts: { won: 1, lost: 1, priced: 0, returned: 0 } },
    },
  });
  assert.deepEqual(
    found.bands.map((band) => [band.label, band.slips, band.won, band.roi]),
    [
      ['Under 10', 2, 1, 150],
      ['10 to 100', 1, 0, -100],
      ['Over 1,000', 1, 0, -100],
    ],
  );
  assert.deepEqual([found.right, found.played, found.lost, found.lostByOne], [6, 9, 4, 3]);
});
