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

test('a link pasted in capitals still gives its code', async () => {
  const reply = (url, init) => mint(url, init) || (url.pathname.endsWith('/AAAA11') ? share(ids(3)) : null);
  const link = 'HTTPS://WWW.SPORTYBET.COM/NG/?SHARECODE=AAAA11';
  assert.equal((await call('/api/trim', { code: link, target: 2 }, reply)).data.code, 'AAAA11');
});

test('an edit is refused, not cut short, while SportyBet is limiting requests', async () => {
  let served = 0;
  const { status, data, asked } = await call('/api/edit', { code: 'AAAA11', target: 5 }, (url) => {
    if (url.pathname.endsWith('/AAAA11')) return share(ids(50));
    if (!url.pathname.endsWith('/event')) return null;
    served += 1;
    return Response.json(
      served > 3
        ? LIMITED
        : {
            data: {
              markets: [
                {
                  id: '1',
                  desc: '1X2',
                  outcomes: ['1', '2', '3'].map((id) => ({ id, desc: ['Home', 'Draw', 'Away'][id - 1], odds: '2.90' })),
                },
              ],
            },
          },
    );
  });
  assert.equal(status, 503);
  assert.match(data.error, /limiting requests/);
  assert.equal(data.bookingCode, undefined);
  assert.ok(asked.length < 45, `${asked.length} requests: the waiting matches gave up`);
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
