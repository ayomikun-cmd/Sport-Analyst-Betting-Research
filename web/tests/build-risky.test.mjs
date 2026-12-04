import test from 'node:test';
import assert from 'node:assert/strict';
import { pickRiskyForTarget } from '../worker.js';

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
