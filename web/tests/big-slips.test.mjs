import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker, { forgetSportyLists } from '../worker.js';
import { createMemoryStore } from '../tipsters.js';

const LIMITED = { bizCode: 19411, message: 'Rate limit exceeded. Please try again later.' };
const later = Date.now() + 8 * 3_600_000;
const ids = (count) => Array.from({ length: count }, (_, index) => `sr:match:${72_220_000 + index}`);

async function call(path, body, reply, env = {}) {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    asked.push(url);
    return reply(url, init) || Response.json({});
  };
  forgetSportyLists();
  try {
    const response = await worker.fetch(
      new Request(`https://sa.test${path}`, { method: 'POST', body: JSON.stringify(body) }),
      env,
    );
    return { status: response.status, data: await response.json(), asked };
  } finally {
    globalThis.fetch = original;
    forgetSportyLists();
  }
}

/** SportyBet accepts whatever selections it is sent. */
const mint = (url, init) => {
  if (!url.pathname.endsWith('/orders/share') || !init?.body) return null;
  const { selections } = JSON.parse(init.body);
  return Response.json({ bizCode: 10000, data: { shareCode: 'BIG50A', ticket: { selections }, outcomes: [] } });
};

const legsOf = (events) =>
  events.map((eventId) => ({
    eventId,
    homeTeamName: `Home ${eventId.slice(-3)}`,
    awayTeamName: `Away ${eventId.slice(-3)}`,
    estimateStartTime: later,
    sport: { id: 'sr:sport:1' },
    markets: [{ id: '1', status: 0, desc: '1X2', outcomes: [{ id: '1', desc: 'Home', odds: '1.50', isActive: 1 }] }],
  }));
const share = (events) =>
  Response.json({
    bizCode: 10000,
    data: {
      outcomes: legsOf(events),
      ticket: { selections: events.map((eventId) => ({ eventId, marketId: '1', outcomeId: '1' })) },
    },
  });

test('a 50-game slip can be re-made, shared and re-priced', async () => {
  const selections = ids(50).map((eventId) => ({ eventId, marketId: '18', specifier: 'total=2.5', outcomeId: '12' }));
  const made = await call('/api/rebuild', { selections }, mint);
  assert.equal(made.status, 200, JSON.stringify(made.data).slice(0, 200));
  assert.equal(made.data.legs, 50);

  const picks = ids(50).map((eventId) => ({
    eventId: `sporty:${eventId}`,
    event: 'Wolverhampton Wanderers vs Nottingham Forest',
    league: 'England · Premier League',
    market: 'Over/Under',
    pick: 'Over 2.5',
    price: 1.5,
    fair: 60,
  }));
  const store = createMemoryStore();
  const shared = await call('/api/share', { combined: 9, picks }, () => null, { TIPSTER_STORE: store });
  assert.equal(shared.status, 200, JSON.stringify(shared.data));
  assert.equal((await store.getJson(`sport-analyst:share:${shared.data.id}`)).picks.length, 50);
  assert.equal((await call('/api/reprice', { legs: picks }, () => null)).status, 200);
});

test('codes that add up to more than 20 games can be combined', async () => {
  const slips = { AAAA11: ids(30).slice(0, 15), BBBB22: ids(30).slice(15) };
  const reply = (url, init) =>
    mint(url, init) || (slips[url.pathname.slice(-6)] && share(slips[url.pathname.slice(-6)]));
  const { status, data } = await call('/api/combine', { codes: ['AAAA11', 'BBBB22'] }, reply);
  assert.equal(status, 200, JSON.stringify(data).slice(0, 200));
  assert.equal(data.legs.length, 30);
});

test('one refused pick does not cost the whole combined slip', async () => {
  const slips = { AAAA11: ids(6).slice(0, 3), BBBB22: ids(6).slice(3) };
  const gone = ids(6)[4];
  let asked = 0;
  const reply = (url, init) => {
    if (init?.method === 'POST') {
      asked += 1;
      const { selections } = JSON.parse(init.body);
      if (selections.some((row) => row.eventId === gone)) {
        return Response.json({ bizCode: 10000, data: {}, unavailableOutcomes: [{ eventId: gone }] });
      }
    }
    return mint(url, init) || (slips[url.pathname.slice(-6)] && share(slips[url.pathname.slice(-6)]));
  };
  const { status, data } = await call('/api/combine', { codes: ['AAAA11', 'BBBB22'] }, reply);
  assert.equal(status, 200, JSON.stringify(data).slice(0, 200));
  assert.equal(asked, 2);
  assert.equal(data.legs.length, 5);
  assert.equal(data.refused.length, 1);
});

test('a link pasted in capitals still gives its code', async () => {
  const reply = (url, init) => mint(url, init) || (url.pathname.endsWith('/AAAA11') ? share(ids(3)) : null);
  const link = 'HTTPS://WWW.SPORTYBET.COM/NG/?SHARECODE=AAAA11';
  assert.equal((await call('/api/trim', { code: link, target: 2 }, reply)).data.code, 'AAAA11');
});

test('a long edit keeps what it read when SportyBet limits requests, and carries on', async () => {
  let allowed = 20;
  const pages = new Map();
  const reply = (url, init) => {
    if (url.pathname.endsWith('/AAAA11')) return share(ids(50));
    if (!url.pathname.endsWith('/event')) return mint(url, init);
    if (allowed <= 0) return Response.json(LIMITED);
    allowed -= 1;
    const id = url.searchParams.get('eventId');
    pages.set(id, (pages.get(id) || 0) + 1);
    const outcomes = ['1', '2', '3'].map((side) => ({
      id: side,
      desc: ['Home', 'Draw', 'Away'][side - 1],
      odds: '2.90',
    }));
    const extra = { id: '999999', desc: 'Not used by edits', outcomes: outcomes.slice(0, 2) };
    return Response.json({ data: { markets: [{ id: '1', desc: '1X2', outcomes }, extra] } });
  };
  const env = { TIPSTER_STORE: createMemoryStore() };
  const first = await call('/api/edit', { code: 'AAAA11', target: 5 }, reply, env);
  assert.equal(first.status, 503);
  assert.equal(first.data.read, 20);
  assert.match(first.data.error, /20 of 50 games are read and saved/);
  assert.equal(first.data.bookingCode, undefined, 'no slip is made from part of the games');

  allowed = 100;
  const second = await call('/api/edit', { code: 'AAAA11', target: 5 }, reply, env);
  assert.equal(second.status, 200, JSON.stringify(second.data).slice(0, 200));
  assert.equal(second.data.bookingCode.code, 'BIG50A');
  assert.equal(pages.size, 50);
  assert.ok(
    [...pages.values()].every((times) => times === 1),
    'no match is read twice',
  );
});

test('a converted game is "not looked up" while SportyBet is busy, and is found once it is not', async () => {
  let busy = true;
  const coupon = {
    R: 'OK',
    D: {
      O: {
        '1$S_1X2_1': {
          E_ID: 1,
          E_NAME: 'Busyton - Waitham',
          GN: 'L',
          M_NAME: '1X2',
          SGN: '1',
          V: '1.95',
          SPORT_ID: 1,
          STARTDATEUTC: new Date(later).toISOString(),
        },
      },
    },
  };
  const reply = (url, init) => {
    if (url.hostname === 'coupon.bet9ja.com') return Response.json(coupon);
    if (url.pathname.endsWith('/search')) {
      if (busy) return Response.json(LIMITED);
      return Response.json({
        data: {
          results: [
            {
              matches: {
                upcoming: [
                  { eventId: 'sr:match:9', homeTeamName: 'Busyton', awayTeamName: 'Waitham', estimateStartTime: later },
                ],
              },
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/event')) {
      return Response.json({
        data: {
          markets: [
            {
              id: '1',
              desc: '1X2',
              outcomes: ['Home', 'Draw', 'Away'].map((desc, index) => ({ id: String(index + 1), desc, odds: '2.00' })),
            },
          ],
        },
      });
    }
    return mint(url, init);
  };
  const body = { code: '675D96F', from: 'bet9ja', target: 'sportybet' };
  const first = await call('/api/convert-code', body, reply);
  assert.match(first.data.perLeg[0].reason, /limiting requests.*not looked up/);
  busy = false;
  const second = await call('/api/convert-code', body, reply);
  assert.equal(second.data.bookingCode?.code, 'BIG50A', JSON.stringify(second.data).slice(0, 300));
});

test('the Combine button starts with a review, never with the click itself', async () => {
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /\$\('#combine-run'\)\.addEventListener\('click', \(\) => runCombineCodes\(\)\)/);
});

test('a long edit reads the slip by league, not one match page at a time', async () => {
  const events = legsOf(ids(40)).map((event, index) => ({
    ...event,
    sport: { id: 'sr:sport:1', category: { name: 'X', tournament: { id: `sr:tournament:${index % 10}`, name: 'L' } } },
  }));
  const outcomes = ['Home', 'Draw', 'Away'].map((desc, index) => ({ id: String(index + 1), desc, odds: '2.90' }));
  const asked = [];
  const { status, data } = await call('/api/edit', { code: 'AAAA11', target: 5 }, (url, init) => {
    if (url.pathname.endsWith('/AAAA11')) {
      const selections = events.map(({ eventId }) => ({ eventId, marketId: '1', outcomeId: '1' }));
      return Response.json({ bizCode: 10000, data: { outcomes: events, ticket: { selections } } });
    }
    if (url.pathname.endsWith('/pcEvents')) {
      const [{ tournamentId, marketId }] = JSON.parse(init.body);
      asked.push('list');
      assert.ok(marketId.split(',').includes('18'));
      const rows = events.filter((event) => tournamentId[0].includes(event.sport.category.tournament.id));
      return Response.json({
        bizCode: 10000,
        data: [{ events: rows.map((event) => ({ ...event, markets: [{ id: '1', desc: '1X2', outcomes }] })) }],
      });
    }
    if (url.pathname.endsWith('/event')) asked.push('page');
    return mint(url, init);
  });
  assert.equal(status, 200, JSON.stringify(data).slice(0, 200));
  assert.deepEqual(asked, ['list', 'list', 'list']);
});
