import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchSportyUpcoming } from '../worker.js';

/** SportyBet's two lists. Like the real one, the paged list shows at most ten
 * matches per competition on each page but reports the true total.
 * counts: matches per competition id. */
async function withLists(counts, run, { failPaged = false, failCompetitions = false } = {}) {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const paged = [];
  const posted = [];
  const eventsOf = (id) => Array.from({ length: counts[id] }, (_, index) => ({ eventId: `${id}-${index}` }));
  const all = Object.keys(counts).flatMap((id) => eventsOf(id).map((event) => ({ id, event })));
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcEvents')) {
      const [query] = JSON.parse(init.body);
      posted.push(query);
      if (failCompetitions) return new Response('', { status: 503 });
      return new Response(JSON.stringify({ data: query.tournamentId[0].map((id) => ({ id, events: eventsOf(id) })) }));
    }
    const query = url.searchParams;
    paged.push(query);
    if (failPaged) return new Response('', { status: 503 });
    const size = Number(query.get('pageSize'));
    const start = (Number(query.get('pageNum')) - 1) * size;
    const wanted = all.filter((row) => !query.get('tournamentId') || row.id === query.get('tournamentId'));
    const groups = new Map();
    for (const row of wanted.slice(start, start + size)) {
      if (!groups.has(row.id)) groups.set(row.id, []);
      if (groups.get(row.id).length < 10) groups.get(row.id).push(row.event);
    }
    const tournaments = [...groups].map(([id, events]) => ({ id, events }));
    return new Response(JSON.stringify({ data: { totalNum: wanted.length, tournaments } }));
  };
  console.error = () => {};
  try {
    return await run({ paged, posted });
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
}

test('matches the paged list drops are filled in from the per-competition list', async () => {
  await withLists({ a: 24, b: 3, c: 100, d: 11, e: 5 }, async ({ paged, posted }) => {
    const matches = await fetchSportyUpcoming({ marketId: '800508', timeline: '72' });
    assert.equal(matches.length, 143);
    assert.equal(new Set(matches.map((match) => match.eventId)).size, 143);
    assert.equal(paged.length, 2);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].marketId, '800508', 'the top-up asks for the same market');
  });
});

test('one competition is read in full with two requests', async () => {
  await withLists({ a: 24, b: 3 }, async ({ paged, posted }) => {
    assert.equal((await fetchSportyUpcoming({ tournamentId: 'a', marketId: '1' })).length, 24);
    assert.equal(paged.length + posted.length, 2);
  });
});

test('a complete list needs no top-up', async () => {
  await withLists({ a: 10, b: 4 }, async ({ paged, posted }) => {
    assert.equal((await fetchSportyUpcoming({ marketId: '1' })).length, 14);
    assert.deepEqual([paged.length, posted.length], [1, 0]);
  });
});

test('a failed top-up keeps the matches already read, but a failed first page is an error', async () => {
  await withLists(
    { a: 24, b: 12 },
    async () => assert.equal((await fetchSportyUpcoming({ marketId: '1' })).length, 20),
    { failCompetitions: true },
  );
  await withLists({ a: 1 }, async () => assert.rejects(fetchSportyUpcoming({ marketId: '1' }), /503/), {
    failPaged: true,
  });
});
