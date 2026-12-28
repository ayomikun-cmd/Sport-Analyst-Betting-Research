import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { forgetSportyLists, readSportyList } from '../worker.js';

const full = { bizCode: 10000, data: { totalNum: 1, tournaments: [{ id: 't', events: [{}] }] } };
const empty = { bizCode: 10000, data: { totalNum: 0, tournaments: [] } };
const answers = (...bodies) => {
  const calls = { count: 0 };
  const request = async () => {
    const body = bodies[Math.min(calls.count, bodies.length - 1)];
    calls.count += 1;
    return Response.json(body);
  };
  return { calls, request };
};

test.beforeEach(forgetSportyLists);

test('an empty list is asked for once more', async () => {
  const { calls, request } = answers(empty, full);
  assert.equal((await readSportyList(request, { expect: true })).totalNum, 1);
  assert.equal(calls.count, 2);
});

test('a list that must have games fails when it stays empty', async () => {
  const { calls, request } = answers(empty);
  await assert.rejects(readSportyList(request, { expect: true }), /empty list/);
  assert.equal(calls.count, 2);
  assert.equal((await readSportyList(answers(empty).request)).totalNum, 0, 'fine when it may be empty');
  await assert.rejects(readSportyList(answers({ bizCode: 19000, message: 'busy' }).request), /code 19000, busy/);
});

test('a rate limit is never retried, and holds every other list back', async () => {
  const { calls, request } = answers({ bizCode: 19411, message: 'Rate limit exceeded.' });
  await assert.rejects(readSportyList(request), (error) => error.limited);
  await assert.rejects(readSportyList(request), (error) => error.limited);
  assert.equal(calls.count, 1);
});

const game = (index) => ({
  eventId: `sr:match:${100 + index}`,
  homeTeamName: `Home ${index}`,
  awayTeamName: `Away ${index}`,
  estimateStartTime: Date.now() + 26 * 3_600_000,
  sport: { id: 'sr:sport:1', category: { name: 'Testland', tournament: { id: 'sr:tournament:9', name: 'Cup' } } },
  markets: [
    {
      id: '1',
      status: 0,
      desc: '1X2',
      outcomes: [
        { id: '1', odds: '1.60', desc: 'Home', isActive: 1, probability: '0.60' },
        { id: '2', odds: '3.60', desc: 'Draw', isActive: 1, probability: '0.25' },
        { id: '3', odds: '5.60', desc: 'Away', isActive: 1, probability: '0.15' },
      ],
    },
  ],
});
const upstash = (saved) => (init) => {
  const [command, key, value] = JSON.parse(init.body);
  if (command === 'GET') return Response.json({ result: saved.get(key) ?? null });
  if (command === 'SET') saved.set(key, value);
  return Response.json({ result: 'OK' });
};
const env = { UPSTASH_REDIS_REST_URL: 'https://store.test', UPSTASH_REDIS_REST_TOKEN: 'test' };
const plan = async () => {
  const response = await worker.fetch(
    new Request('https://sa.test/api/plan', {
      method: 'POST',
      headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
      body: JSON.stringify({ stake: 100, win: 200 }),
    }),
    env,
  );
  return { status: response.status, data: await response.json() };
};

test('servers share one list, and an older one is used while SportyBet limits requests', async () => {
  const original = globalThis.fetch;
  const saved = new Map();
  const store = upstash(saved);
  let lists = 0;
  let limited = false;
  globalThis.fetch = async (input, init) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.startsWith('https://store.test')) return store(init);
    if (!url.includes('pcUpcomingEvents')) return new Response('{}', { status: 503 });
    lists += 1;
    if (limited) return Response.json({ bizCode: 19411, message: 'Rate limit exceeded.' });
    const events = [0, 1, 2, 3, 4].map(game);
    return Response.json({ bizCode: 10000, data: { totalNum: 5, tournaments: [{ id: 'sr:tournament:9', events }] } });
  };
  const key = 'sport-analyst:cache:list:v1:football';
  try {
    assert.equal((await plan()).data.games, 5);
    assert.equal(lists, 1);
    // Another server: nothing in memory, the saved list is a minute old.
    forgetSportyLists();
    assert.equal((await plan()).data.games, 5);
    assert.equal(lists, 1);
    // Ten minutes later SportyBet is limiting requests.
    const list = JSON.parse(saved.get(key));
    saved.set(key, JSON.stringify({ ...list, at: list.at - 10 * 60_000 }));
    limited = true;
    forgetSportyLists();
    assert.equal((await plan()).data.games, 5);
    assert.equal(lists, 2);
    // Nothing saved at all: say so.
    saved.clear();
    forgetSportyLists();
    const none = await plan();
    assert.equal(none.status, 502);
    assert.match(none.data.error, /limiting requests/);
  } finally {
    globalThis.fetch = original;
  }
});

test('people are told SportyBet did not answer, not that there are no games', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    return url.includes('sportybet.com') ? Response.json(empty) : new Response('{}', { status: 503 });
  };
  const ask = async (question) => {
    const response = await worker.fetch(
      new Request('https://sa.test/api/ask', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({ question }),
      }),
      {},
    );
    return { status: response.status, error: (await response.json()).error };
  };
  try {
    const draws = await ask('give me the best 5 likely teams to draw tomorrow');
    assert.equal(draws.status, 502);
    assert.match(draws.error, /could not be reached/);
    const slip = await ask('build me a 10 odds football slip for tomorrow');
    assert.equal(slip.status, 502);
    assert.match(slip.error, /did not send its match list/);
  } finally {
    globalThis.fetch = original;
  }
});
