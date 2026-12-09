import test from 'node:test';
import assert from 'node:assert/strict';
import { pickRiskyForTarget, tightenSlip } from '../worker.js';

const leg = (eventId, price, fair) => ({ eventId, price, fair, marketFamily: 'result', marketRole: 'core' });

test('a target the safe legs cannot reach is built from longer prices', () => {
  // Eight fixtures with a safe favourite (1.30) and a longer outcome each.
  const candidates = [];
  for (let index = 0; index < 8; index += 1) {
    candidates.push(leg(`e${index}`, 1.3, 72));
    candidates.push(leg(`e${index}`, 3.4, 27));
    candidates.push(leg(`e${index}`, 6.5, 14));
  }
  const result = pickRiskyForTarget(candidates, 100);
  assert.ok(result, 'a slip is built');
  assert.ok(result.combined >= 100, `reaches the target (got ${result.combined})`);
  assert.equal(new Set(result.picked.map((row) => row.eventId)).size, result.picked.length, 'one leg per fixture');
  assert.ok(result.picked.length <= 10);
  const chance = result.picked.reduce((product, row) => product * (row.fair / 100), 1);
  assert.ok(Math.abs(chance - result.chance) < 1e-12);
});

test('the risky pick keeps the likeliest set that still reaches the target', () => {
  const candidates = [leg('a', 2.2, 42), leg('b', 2.2, 42), leg('c', 2.2, 42), leg('a', 11, 6), leg('b', 11, 6)];
  const result = pickRiskyForTarget(candidates, 10);
  // 2.2^3 = 10.6 at 7.4% beats a single 11.00 at 6%.
  assert.deepEqual(
    result.picked.map((row) => row.price),
    [2.2, 2.2, 2.2],
  );
});

test('a target nothing can reach returns no slip', () => {
  assert.equal(pickRiskyForTarget([leg('a', 1.5, 60), leg('b', 1.5, 60)], 1000), null);
});

test('an overshooting slip swaps any leg, not just the last, to land near the target', () => {
  // 5.5 x 5.9 x 7 = 227 for a 200 target; swapping the first leg for a 4.9
  // on another fixture gives 202.4.
  const picked = [leg('a', 5.5, 16), leg('b', 5.9, 15), leg('c', 7, 13)];
  const candidates = [...picked, leg('d', 4.9, 18), leg('a', 4.4, 20), leg('b', 1.3, 70)];
  const { combined } = tightenSlip(picked, 5.5 * 5.9 * 7, 200, candidates);
  assert.ok(combined >= 200 && combined < 205, `landed at ${combined}`);
  assert.equal(new Set(picked.map((row) => row.eventId)).size, picked.length, 'still one leg per fixture');
  assert.ok(Math.abs(picked.reduce((product, row) => product * row.price, 1) - combined) < 1e-9);
});

test('a leg that is no longer needed is dropped', () => {
  const picked = [leg('a', 2, 50), leg('b', 2, 50), leg('c', 2, 50), leg('d', 1.3, 70)];
  const { combined } = tightenSlip(picked, 2 * 2 * 2 * 1.3, 8, picked.slice());
  assert.equal(combined, 8);
  assert.deepEqual(
    picked.map((row) => row.eventId),
    ['a', 'b', 'c'],
  );
});

test('a slip is never pushed below its target', () => {
  const picked = [leg('a', 3, 33), leg('b', 3, 33)];
  const { combined } = tightenSlip(picked, 9, 8.5, [...picked, leg('c', 2.5, 40)]);
  assert.ok(combined >= 8.5);
});
