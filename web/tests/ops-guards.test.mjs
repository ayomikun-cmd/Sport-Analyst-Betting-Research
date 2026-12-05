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

test('a shared slip round-trips as the exact snapshot that was posted', async () => {
  const env = { TIPSTER_STORE: createMemoryStore() };
  const shared = await worker.fetch(
    new Request(`${ORIGIN}/api/share`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        combined: 14.42,
        target: 12,
        code: 'ABCD1234',
        picks: [{ event: 'A vs B', league: 'EPL', market: '1X2', pick: 'Home', price: 2.1, fair: 44 }],
      }),
    }),
    env,
  );
  const created = await shared.json();

  assert.equal(shared.status, 200);
  assert.match(created.id, /^[a-z0-9]{10}$/);
  assert.equal(created.url, `/?slip=${created.id}`);

  const read = await worker.fetch(new Request(`${ORIGIN}/api/share?id=${created.id}`), env);
  const snapshot = await read.json();
  assert.equal(read.status, 200);
  assert.equal(snapshot.combined, 14.42);
  assert.equal(snapshot.code, 'ABCD1234');
  assert.deepEqual(snapshot.picks[0], {
    event: 'A vs B',
    league: 'EPL',
    market: '1X2',
    pick: 'Home',
    price: 2.1,
    fair: 44,
    kickoff: null,
  });
});

test('a share link that does not exist, and a share post from another origin, are refused', async () => {
  const env = { TIPSTER_STORE: createMemoryStore() };
  const missing = await worker.fetch(new Request(`${ORIGIN}/api/share?id=abcdef1234`), env);
  assert.equal(missing.status, 404);

  const foreign = await worker.fetch(
    new Request(`${ORIGIN}/api/share`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ picks: [{ event: 'A vs B', pick: 'Home' }] }),
    }),
    env,
  );
  assert.equal(foreign.status, 403);
});

test('the market record comes from cache and never touches the results feed', async () => {
  const store = createMemoryStore();
  let memberCalls = 0;
  const counted = {
    ...store,
    members: async (key) => {
      memberCalls += 1;
      return store.members(key);
    },
  };
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error('this test has no network');
  };
  try {
    const first = await worker.fetch(new Request(`${ORIGIN}/api/ledger/markets`), { TIPSTER_STORE: counted });
    const body = await first.json();
    assert.equal(first.status, 200);
    assert.deepEqual(body.markets, []);
    assert.equal(body.settled, 0);
    const afterFirst = memberCalls;
    assert.ok(afterFirst >= 1);

    const second = await worker.fetch(new Request(`${ORIGIN}/api/ledger/markets`), { TIPSTER_STORE: counted });
    assert.equal(second.status, 200);
    // Second read is answered from memory, without a settle or a Redis scan.
    assert.equal(memberCalls, afterFirst);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});
