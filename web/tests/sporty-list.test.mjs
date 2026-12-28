import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { LIST_RETRY, readSportyList } from '../worker.js';

const full = { bizCode: 10000, data: { totalNum: 1, tournaments: [{ id: 't', events: [{}] }] } };
const empty = { bizCode: 10000, data: { totalNum: 0, tournaments: [] } };
const refused = { bizCode: 19000, message: 'busy' };
const answers = (...bodies) => {
  const calls = { count: 0 };
  const request = async () => {
    const body = bodies[Math.min(calls.count, bodies.length - 1)];
    calls.count += 1;
    return Response.json(body);
  };
  return { calls, request };
};

test('the waits are real in the app and skipped here', () => {
  assert.deepEqual(LIST_RETRY.waits, [0, 0, 0]);
});

test('an empty or refused list is asked for again', async () => {
  for (const first of [empty, refused, { bizCode: 10000 }]) {
    const { calls, request } = answers(first, full);
    assert.equal((await readSportyList(request, { expect: true })).totalNum, 1);
    assert.equal(calls.count, 2);
  }
});

test('a list that must have games fails when it stays empty', async () => {
  const { calls, request } = answers(empty);
  await assert.rejects(readSportyList(request, { expect: true }), /empty list/);
  assert.equal(calls.count, 4);
});

test('a list that may be empty is accepted after one more look', async () => {
  const { calls, request } = answers(empty);
  assert.equal((await readSportyList(request)).totalNum, 0);
  assert.equal(calls.count, 2);
  await assert.rejects(readSportyList(answers(refused).request), /code 19000, busy/);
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
