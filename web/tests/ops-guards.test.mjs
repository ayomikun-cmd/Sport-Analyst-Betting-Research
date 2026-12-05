import assert from 'node:assert/strict';
import test from 'node:test';

import worker, { aiBudget, aiDailyCap, saferPick } from '../worker.js';
import { marketRecord } from '../ledger.js';
import { marketKey, marketLabel } from '../public/market-name.js';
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

// Both safer paths resolve through saferPick, so they cannot drift apart.
function pricedTree() {
  return [
    {
      id: '1',
      desc: '1X2',
      outcomes: [
        { id: '1', desc: 'Home', odds: 2.4 },
        { id: '2', desc: 'Draw', odds: 3.4 },
        { id: '3', desc: 'Away', odds: 2.9 },
      ],
    },
    {
      id: '10',
      desc: 'Double Chance',
      outcomes: [
        { id: '9', desc: 'Home or Draw', odds: 1.42 },
        { id: '10', desc: 'Home or Away', odds: 1.3 },
        { id: '11', desc: 'Draw or Away', odds: 1.55 },
      ],
    },
    {
      id: '18',
      desc: 'Over/Under',
      total: 2.5,
      outcomes: [
        { id: '12', desc: 'Over 2.5', odds: 1.95 },
        { id: '13', desc: 'Under 2.5', odds: 1.85 },
      ],
    },
    {
      id: '18',
      desc: 'Over/Under',
      total: 1.5,
      outcomes: [
        { id: '14', desc: 'Over 1.5', odds: 1.28 },
        { id: '15', desc: 'Under 1.5', odds: 3.6 },
      ],
    },
    {
      id: '999',
      desc: 'Away Team To Score 2 or More Goals in a Row',
      outcomes: [
        { id: '90', desc: 'No', odds: 1.06 },
        { id: '91', desc: 'Yes', odds: 8 },
      ],
    },
  ];
}

test('cover mode swaps to a market that contains the pick the book leans against', () => {
  const tree = pricedTree();
  const pick = saferPick({ eventId: 'sporty:sr:match:1', market: '1X2', selection: 'Away' }, tree);
  assert.equal(pick.market.desc, 'Double Chance');
  assert.equal(pick.outcome.desc, 'Draw or Away');
  assert.ok(pick.fair > 0 && pick.fair < 1);
  assert.equal(pick.sourceSelection.outcomeId, '11');
});

test('cover mode leaves an already-favoured pick alone', () => {
  const tree = pricedTree();
  const pick = saferPick({ eventId: 'sporty:sr:match:1', market: '1X2', selection: 'Home' }, tree);
  assert.equal(pick, null);
});

test('mostLikely mode steps to a mainstream pick and never to an exotic market', () => {
  const tree = pricedTree();
  const pick = saferPick({ eventId: 'sporty:sr:match:1', market: '1X2', pick: 'Home' }, tree, {
    mode: 'mostLikely',
  });
  assert.ok(pick, 'a wider mode still finds a safer priced pick');
  assert.notEqual(pick.market.desc, 'Away Team To Score 2 or More Goals in a Row');
  assert.ok(pick.fair >= 0.55 && pick.fair <= 0.9);
  assert.ok(pick.outcome.odds >= 1.08);
});

// A saved slip keeps only names, so a re-price has to find the market again
// even when the book labels it differently that day.
function treeResponse(markets) {
  return new Response(JSON.stringify({ data: { markets } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

async function repriceLeg(markets, leg) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => treeResponse(markets);
  try {
    const response = await worker.fetch(
      new Request(`${ORIGIN}/api/reprice`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ legs: [leg] }),
      }),
      {},
    );
    return (await response.json()).legs[0];
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('a team-name pick still matches when the market has been relabelled', async () => {
  const leg = await repriceLeg(
    [
      {
        id: '101',
        desc: 'Match result - Juventus',
        specifier: '',
        outcomes: [
          { id: '1', desc: 'Juventus', odds: 1.34 },
          { id: '2', desc: 'Hapoel Be`er Sheva', odds: 8.5 },
        ],
      },
    ],
    { eventId: 'sporty:sr:match:74173100', market: 'Match result', pick: 'Juventus' },
  );
  assert.equal(leg.found, true);
  assert.equal(leg.pick, 'Juventus');
  assert.equal(leg.price, 1.34);
});

test('a generic pick is not matched across unrelated markets', async () => {
  const leg = await repriceLeg(
    [
      {
        id: '29',
        desc: 'GG/NG',
        specifier: '',
        outcomes: [
          { id: '1', desc: 'Yes', odds: 1.8 },
          { id: '2', desc: 'No', odds: 2.0 },
        ],
      },
    ],
    { eventId: 'sporty:sr:match:74173199', market: 'Both halves over 0.5', pick: 'Yes' },
  );
  assert.equal(leg.found, false);
});

const RESULT_TREE = [
  {
    id: '18',
    desc: '1X2',
    specifier: '',
    outcomes: [
      { id: '1', desc: 'Home', odds: 8.25 },
      { id: '2', desc: 'Draw', odds: 4.1 },
      { id: '3', desc: 'Away', odds: 1.38 },
    ],
  },
  {
    id: '101',
    desc: '1st Half Result or Match Result',
    specifier: '',
    outcomes: [
      { id: '4', desc: 'Home', odds: 3.9 },
      { id: '5', desc: 'Draw', odds: 2.0 },
      { id: '6', desc: 'Away', odds: 1.5 },
    ],
  },
  {
    id: '102',
    desc: 'Team Assists',
    specifier: '',
    outcomes: [
      { id: '7', desc: 'Juventus 1+', odds: 1.18 },
      { id: '8', desc: 'Hapoel Be`er Sheva 1+', odds: 1.9 },
    ],
  },
];

test('a team-name result pick resolves to its side of the result market', async () => {
  const leg = await repriceLeg(RESULT_TREE, {
    eventId: 'sporty:sr:match:74173177',
    event: 'Hapoel Be`er Sheva FC vs Juventus',
    market: 'Match result',
    pick: 'Juventus',
  });
  assert.equal(leg.found, true);
  assert.equal(leg.market, '1X2');
  assert.equal(leg.pick, 'Away');
  assert.equal(leg.price, 1.38);
});

test('without the fixture, a team-name pick is left unmatched rather than guessed', async () => {
  const leg = await repriceLeg(RESULT_TREE, {
    eventId: 'sporty:sr:match:74173178',
    market: 'Match result',
    pick: 'Juventus',
  });
  assert.equal(leg.found, false);
});

test('a plain result pick does not land in the half-time/full-time market', async () => {
  const leg = await repriceLeg(RESULT_TREE, {
    eventId: 'sporty:sr:match:74173179',
    market: 'Match result',
    pick: 'Draw',
  });
  assert.equal(leg.found, true);
  assert.equal(leg.market, '1X2');
  assert.equal(leg.price, 4.1);
});

test('the same market named per team lands in one bucket', () => {
  assert.equal(marketKey('Paderborn Over/Under'), marketKey('Over/Under'));
  assert.equal(marketKey('Bayern Munich Over/Under'), marketKey('Over/Under'));
  assert.equal(marketKey('Over/Under (2.5)'), marketKey('Over/Under'));
  assert.equal(marketLabel('Shakhtar D Over/Under'), 'Over/Under');
  assert.equal(marketKey('Asian Handicap -3.5'), marketKey('Asian Handicap'));
  assert.equal(marketKey('GG/NG'), 'gg/ng');
});

test('a longer base market is not folded into a shorter one', () => {
  assert.notEqual(marketKey('1st Half Result or Match Result'), marketKey('Match result'));
  assert.equal(marketLabel('Home Team to Win to Nil'), 'Home Team to Win to Nil');
  assert.equal(marketLabel('Team Assists · Juventus 1+'), 'Team Assists');
});

test('the settled record merges names that only differ by team', () => {
  const rows = [
    { market: 'Over/Under', result: 'won', fair: 0.6 },
    { market: 'Paderborn Over/Under', result: 'lost', fair: 0.5 },
    { market: 'Bayern Munich Over/Under', result: 'won', fair: 0.7 },
    { market: 'Asian Handicap -3.5', result: 'won', fair: 0.8 },
    { market: 'Over/Under', result: 'pending', fair: 0.4 },
  ];
  const buckets = marketRecord(rows);
  assert.equal(buckets.length, 2);
  assert.equal(buckets[0].market, 'Over/Under');
  assert.equal(buckets[0].key, 'over/under');
  assert.equal(buckets[0].legs, 3);
  assert.equal(buckets[0].won, 2);
  assert.equal(buckets[1].market, 'Asian Handicap');
  assert.equal(buckets[1].legs, 1);
});

test('a fixture that misses once is retried before the leg is called dead', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response('busy', { status: 502 });
    return treeResponse([
      {
        id: '18',
        desc: '1X2',
        specifier: '',
        outcomes: [
          { id: '1', desc: 'Home', odds: 1.6 },
          { id: '2', desc: 'Draw', odds: 3.9 },
          { id: '3', desc: 'Away', odds: 5.2 },
        ],
      },
    ]);
  };
  try {
    const response = await worker.fetch(
      new Request(`${ORIGIN}/api/reprice`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          legs: [{ eventId: 'sporty:sr:match:74173186', market: '1X2', pick: 'Home' }],
        }),
      }),
      {},
    );
    const leg = (await response.json()).legs[0];
    assert.equal(leg.found, true);
    assert.equal(leg.price, 1.6);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a fixture that never answers is reported as retryable, not gone', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('busy', { status: 502 });
  try {
    const response = await worker.fetch(
      new Request(`${ORIGIN}/api/reprice`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          legs: [{ eventId: 'sporty:sr:match:74173187', market: '1X2', pick: 'Home' }],
        }),
      }),
      {},
    );
    const leg = (await response.json()).legs[0];
    assert.equal(leg.found, false);
    assert.equal(leg.retryable, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});
