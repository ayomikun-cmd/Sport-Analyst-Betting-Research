import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { groupLegsByKickoff, parseAskSplit } from '../worker.js';

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

const at = (h, m = 0) => new Date(Date.UTC(2030, 0, 5, h, m)).toISOString();

test('legs group by kickoff window, and 0 keeps only identical kickoffs together', () => {
  const legs = [
    { event: 'C', kickoff: at(18) },
    { event: 'A', kickoff: at(14) },
    { event: 'B', kickoff: at(14, 45) },
    { event: 'D', kickoff: at(18) },
    { event: 'E', kickoff: null },
  ];
  const hourly = groupLegsByKickoff(legs, 60);
  assert.deepEqual(
    hourly.map((group) => group.legs.map((leg) => leg.event)),
    [['A', 'B'], ['C', 'D'], ['E']],
  );
  assert.equal(hourly[0].from, at(14));
  assert.equal(hourly[0].to, at(14, 45));
  assert.equal(hourly[2].from, null);
  assert.deepEqual(
    groupLegsByKickoff(legs, 0).map((group) => group.legs.map((leg) => leg.event)),
    [['A'], ['B'], ['C', 'D'], ['E']],
  );
});

test('split requests are recognised with their window and remembered code', () => {
  assert.deepEqual(parseAskSplit('4K9TZQ split by kickoff time'), { code: '4K9TZQ', windowMinutes: 60 });
  assert.deepEqual(parseAskSplit('split this slip into 2 hour kickoff groups', { lastCode: 'QRD8WL' }), {
    code: 'QRD8WL',
    windowMinutes: 120,
  });
  assert.deepEqual(parseAskSplit('separate the games with the same kickoff time', { lastCode: 'QRD8WL' }), {
    code: 'QRD8WL',
    windowMinutes: 0,
  });
  assert.deepEqual(parseAskSplit('split by kickoff'), { needCode: true, windowMinutes: 60 });
  assert.equal(parseAskSplit('trim QRD8WL to 20 odds'), null);
});

test('Ask splits a slip into one SportyBet code per kickoff window and skips started legs', async () => {
  const originalFetch = globalThis.fetch;
  const early = Date.now() + 3_600_000;
  const starts = [early, early + 30 * 60_000, early + 5 * 3_600_000, Date.now() - 60_000];
  const selections = starts.map((_, n) => ({
    eventId: `sr:match:55${n}`,
    marketId: '1',
    specifier: null,
    outcomeId: '1',
  }));
  const minted = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/SPLIT7')) {
      return jsonResponse({
        bizCode: 10000,
        data: {
          ticket: { selections },
          outcomes: selections.map((selection, index) => ({
            eventId: selection.eventId,
            homeTeamName: `Home ${index}`,
            awayTeamName: `Away ${index}`,
            estimateStartTime: starts[index],
            markets: [{ id: '1', desc: '1X2', outcomes: [{ id: '1', desc: 'Home', odds: '2.00' }] }],
          })),
        },
      });
    }
    if (url.pathname.endsWith('/orders/share')) {
      const sent = JSON.parse(init.body).selections;
      minted.push(sent.map((row) => row.eventId));
      return jsonResponse({
        bizCode: 10000,
        isAvailable: true,
        data: { shareCode: `GRP${minted.length}`, ticket: { selections: sent } },
      });
    }
    return jsonResponse({});
  };
  try {
    const response = await worker.fetch(
      new Request('https://sport-analyst.example/api/ask', {
        method: 'POST',
        headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'split this slip by kickoff time', lastCode: 'SPLIT7' }),
      }),
      {},
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.code, 'SPLIT7');
    assert.equal(data.split.groups.length, 2);
    assert.deepEqual(minted, [['sr:match:550', 'sr:match:551'], ['sr:match:552']]);
    assert.deepEqual(
      data.split.groups.map((group) => group.bookingCode.code),
      ['GRP1', 'GRP2'],
    );
    assert.equal(data.split.groups[0].combined, 4);
    assert.equal(data.split.started.length, 1);
    assert.match(data.answer, /2 new SportyBet code/);
    assert.match(data.answer, /WAT/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('split uses the research rate limit', async () => {
  const calls = [];
  const response = await worker.fetch(
    new Request('https://sport-analyst.example/api/split', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.8', 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'SPLIT7' }),
    }),
    {
      API_RATE_LIMITER: { limit: async () => ({ success: true }) },
      AI_RATE_LIMITER: {
        limit: async (input) => {
          calls.push(input.key);
          return { success: false };
        },
      },
    },
  );
  assert.equal(response.status, 429);
  assert.deepEqual(calls, ['203.0.113.8:/api/split']);
});
