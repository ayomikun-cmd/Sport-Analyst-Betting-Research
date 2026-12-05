import assert from 'node:assert/strict';
import test from 'node:test';

import worker, { aiBudget, aiDailyCap } from '../worker.js';
import { createMemoryStore } from '../tipsters.js';

const ORIGIN = 'https://sport-analyst.example';

test('a mint request spends the daily mint budget, not just the minute bucket', async () => {
  const keys = [];
  const response = await worker.fetch(
    new Request(`${ORIGIN}/api/reprice`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.8' },
      body: JSON.stringify({ legs: [{ eventId: 'sporty:sr:match:12345', market: '1X2', pick: 'Home' }] }),
    }),
    {
      MINT_RATE_LIMITER: {
        limit: async ({ key }) => {
          keys.push(key);
          return { success: false };
        },
      },
    },
  );
  const body = await response.json();

  assert.equal(response.status, 429);
  // One key for the client, so build/rebuild/reprice share a single budget.
  assert.deepEqual(keys, ['mint:203.0.113.8']);
  assert.match(body.error, /slip-building limit/i);
});

test('the AI daily cap is off until a positive number is configured', () => {
  assert.equal(aiDailyCap({}), 0);
  assert.equal(aiDailyCap({ AI_DAILY_CAP: '0' }), 0);
  assert.equal(aiDailyCap({ AI_DAILY_CAP: 'not-a-number' }), 0);
  assert.equal(aiDailyCap({ AI_DAILY_CAP: '25' }), 25);
});

test('the AI budget counts calls per Lagos day and stops at the cap', async () => {
  const store = createMemoryStore();
  const env = { AI_DAILY_CAP: '2', TIPSTER_STORE: store };

  assert.deepEqual(await aiBudget(env), { allowed: true, cap: 2, used: 1 });
  assert.deepEqual(await aiBudget(env), { allowed: true, cap: 2, used: 2 });
  const spent = await aiBudget(env);
  assert.equal(spent.allowed, false);
  assert.equal(spent.used, 3);
});

test('an unset cap never blocks narration', async () => {
  assert.equal((await aiBudget({ TIPSTER_STORE: createMemoryStore() })).allowed, true);
});

test('the canary refuses to run without the cron secret', async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/api/canary`), {});
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'Not allowed' });
});
