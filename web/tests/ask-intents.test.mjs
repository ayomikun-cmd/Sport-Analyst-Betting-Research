import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { askCodes, groupLegsByKickoff, parseAskIntent, parseAskTarget } from '../worker.js';

const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'content-type': 'application/json' },
});

const ask = (body, env = {}) => worker.fetch(new Request('https://sport-analyst.example/api/ask', {
  method: 'POST',
  headers: { origin: 'https://sport-analyst.example', 'content-type': 'application/json' },
  body: JSON.stringify({ sport: 'all', ...body }),
}), env);

test('codes are pulled from text, links and lists, but quantities are not codes', () => {
  assert.deepEqual(askCodes('@punterai 5T5ZCCM edit to sporty code'), ['5T5ZCCM']);
  assert.deepEqual(askCodes('Y1434L , WVYJ6M … combine this codes'), ['Y1434L', 'WVYJ6M']);
  assert.deepEqual(askCodes('https://www.sportybet.com/ng/?shareCode=abc123 risky?'), ['ABC123']);
  assert.deepEqual(askCodes('give me 10odds on bet9ja or 1xbet for 90mins'), []);
});

test('targets read the ways people actually write them', () => {
  assert.equal(parseAskTarget('safest 20 odds from this'), 20);
  assert.equal(parseAskTarget('please give me 10 odd'), 10);
  assert.equal(parseAskTarget('pick the best 1k odd'), 1000);
  assert.equal(parseAskTarget('best 1,000 odds'), 1000);
  assert.equal(parseAskTarget('edit to 50'), 50);
  assert.equal(parseAskTarget('which leg is risky?'), null);
});

test('each of the desk jobs is recognised from plain English', () => {
  const remembered = ['QRD8WL'];
  assert.deepEqual(parseAskIntent('@punterai 5T5ZCCM edit to sporty code'), {
    kind: 'convert', codes: ['5T5ZCCM'], target: 'sportybet', targetLabel: 'SportyBet', from: null,
  });
  assert.equal(parseAskIntent('B7WD4Q convert to bet9ja code').target, 'bet9ja');
  assert.equal(parseAskIntent('convert 4K9TZQ').target, 'sportybet');
  assert.deepEqual(parseAskIntent('Y1434L , WVYJ6M … combine this codes'), { kind: 'combine', codes: ['Y1434L', 'WVYJ6M'] });
  assert.deepEqual(parseAskIntent('QRD8WL trim this down to the best 20 odds'), { kind: 'trim', code: 'QRD8WL', target: 20 });
  assert.deepEqual(parseAskIntent('safest 20 odds from this', remembered), { kind: 'trim', code: 'QRD8WL', target: 20 });
  assert.deepEqual(parseAskIntent('pick the best 1k odd', remembered), { kind: 'trim', code: 'QRD8WL', target: 1000 });
  assert.deepEqual(parseAskIntent('which leg is risky?', remembered), { kind: 'risk', code: 'QRD8WL' });
  assert.deepEqual(parseAskIntent('4K9TZQ'), { kind: 'risk', code: '4K9TZQ' });
  // A remembered slip does not hijack a request for a fresh one.
  assert.deepEqual(parseAskIntent('give me 10 odds for tonight', remembered), { kind: 'build', target: 10 });
  // Research questions stay with the analyst.
  assert.equal(parseAskIntent('Which NBA games are available today?'), null);
  assert.equal(parseAskIntent('Is Arsenal vs Chelsea worth over 2.5 at 1.72 odds?'), null);
  assert.equal(parseAskIntent('which leg is risky?'), null);
});

test('Ask refuses to mint a code on a book it cannot reach, without calling it', async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; return jsonResponse({}); };
  try {
    const response = await ask({ question: 'B7WD4Q convert to bet9ja code' });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.intent, 'convert');
    assert.match(data.answer, /can't build a Bet9ja code/);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Ask converts a code to SportyBet and returns the new code', async () => {
  const originalFetch = globalThis.fetch;
  const selection = { eventId: 'sr:match:12345', marketId: '18', specifier: 'total=2.5', outcomeId: '12' };
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/SRC123')) {
      return jsonResponse({
        bizCode: 10000,
        data: {
          ticket: { selections: [selection] },
          outcomes: [{
            eventId: selection.eventId,
            homeTeamName: 'Alpha',
            awayTeamName: 'Beta',
            estimateStartTime: Date.now() + 86_400_000,
            markets: [{ id: '18', outcomes: [{ id: '12', desc: 'Over 2.5', odds: '1.9' }] }],
          }],
        },
      });
    }
    if (url.pathname.endsWith('/orders/share')) {
      return jsonResponse({ bizCode: 10000, isAvailable: true, data: { shareCode: 'NEW123', ticket: { selections: [selection] } } });
    }
    return jsonResponse({});
  };
  try {
    const response = await ask({ question: 'SRC123 convert to sportybet please' });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.intent, 'convert');
    assert.equal(data.conversions[0].bookingCode.code, 'NEW123');
    assert.match(data.answer, /SportyBet NEW123/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Ask combines two codes into one and mints it', async () => {
  const originalFetch = globalThis.fetch;
  const pick = (eventId, outcomeId) => ({ eventId, marketId: '1', specifier: null, outcomeId });
  const source = (selection, team) => ({
    bizCode: 10000,
    data: {
      ticket: { selections: [selection] },
      outcomes: [{
        eventId: selection.eventId,
        homeTeamName: `${team} Home`,
        awayTeamName: `${team} Away`,
        estimateStartTime: Date.now() + 86_400_000,
        markets: [{ id: '1', outcomes: [{ id: selection.outcomeId, desc: 'home', odds: '2.0' }] }],
      }],
    },
  });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/AAA111')) return jsonResponse(source(pick('sr:match:1', '1'), 'A'));
    if (url.pathname.endsWith('/orders/share/BBB222')) return jsonResponse(source(pick('sr:match:2', '1'), 'B'));
    if (url.pathname.endsWith('/orders/share')) {
      return jsonResponse({ bizCode: 10000, isAvailable: true, data: { shareCode: 'MIX999', ticket: { selections: JSON.parse(init.body).selections } } });
    }
    return jsonResponse({});
  };
  try {
    const response = await ask({ question: 'combine AAA111 and BBB222' });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.intent, 'combine');
    assert.equal(data.combine.bookingCode.code, 'MIX999');
    assert.match(data.answer, /2 legs at 4\.00 odds/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Ask names the riskiest leg of a remembered slip', async () => {
  const originalFetch = globalThis.fetch;
  const selections = [
    { eventId: 'sr:match:801', marketId: '1', specifier: null, outcomeId: '1' },
    { eventId: 'sr:match:802', marketId: '1', specifier: null, outcomeId: '1' },
  ];
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/RISK42')) {
      return jsonResponse({
        bizCode: 10000,
        data: {
          ticket: { selections },
          outcomes: selections.map((selection, index) => ({
            eventId: selection.eventId,
            homeTeamName: `Home ${index}`,
            awayTeamName: `Away ${index}`,
            estimateStartTime: Date.now() + 86_400_000,
            markets: [{ id: '1', desc: '1X2', outcomes: [{ id: '1', desc: 'Home', odds: index ? '3.40' : '1.30' }] }],
          })),
        },
      });
    }
    return jsonResponse({});
  };
  try {
    const response = await ask({ question: 'which leg is risky?', contextCodes: ['RISK42'] });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.intent, 'risk');
    assert.equal(data.slip.code, 'RISK42');
    assert.equal(data.slip.risky[0].event, 'Home 1 v Away 1');
    assert.match(data.answer, /Drop it and the slip pays 1\.30/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Ask reads a one-leg slip without suggesting the leg be dropped', async () => {
  const originalFetch = globalThis.fetch;
  const selection = { eventId: 'sr:match:901', marketId: '1', specifier: null, outcomeId: '1' };
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share/ONE111')) {
      return jsonResponse({
        bizCode: 10000,
        data: {
          ticket: { selections: [selection] },
          outcomes: [{
            eventId: selection.eventId,
            homeTeamName: 'Solo',
            awayTeamName: 'Rival',
            estimateStartTime: Date.now() + 86_400_000,
            markets: [{ id: '1', desc: '1X2', outcomes: [{ id: '1', desc: 'Home', odds: '1.20' }] }],
          }],
        },
      });
    }
    return jsonResponse({});
  };
  try {
    const response = await ask({ question: 'ONE111 is this slip risky?' });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.intent, 'risk');
    assert.doesNotMatch(data.answer, /Drop it/);
    assert.doesNotMatch(data.answer, /\.\./);
    assert.match(data.answer, /only the book price is known/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('legs group by kickoff window, and 0 keeps only identical kickoffs together', () => {
  const at = (h, m = 0) => new Date(Date.UTC(2030, 0, 5, h, m)).toISOString();
  const legs = [
    { event: 'C', kickoff: at(18) },
    { event: 'A', kickoff: at(14) },
    { event: 'B', kickoff: at(14, 45) },
    { event: 'D', kickoff: at(18) },
    { event: 'E', kickoff: null },
  ];
  const hourly = groupLegsByKickoff(legs, 60);
  assert.deepEqual(hourly.map((group) => group.legs.map((leg) => leg.event)), [['A', 'B'], ['C', 'D'], ['E']]);
  assert.equal(hourly[0].from, at(14));
  assert.equal(hourly[0].to, at(14, 45));
  assert.equal(hourly[2].from, null);
  const exact = groupLegsByKickoff(legs, 0);
  assert.deepEqual(exact.map((group) => group.legs.map((leg) => leg.event)), [['A'], ['B'], ['C', 'D'], ['E']]);
});

test('split requests are recognised with their window', () => {
  assert.deepEqual(parseAskIntent('4K9TZQ split by kickoff time'), { kind: 'split', code: '4K9TZQ', windowMinutes: 60 });
  assert.deepEqual(parseAskIntent('split this slip into 2 hour kickoff groups', ['QRD8WL']), { kind: 'split', code: 'QRD8WL', windowMinutes: 120 });
  assert.deepEqual(parseAskIntent('separate games with the same kickoff time', ['QRD8WL']), { kind: 'split', code: 'QRD8WL', windowMinutes: 0 });
  assert.equal(parseAskIntent('split by kickoff'), null);
});

test('Ask splits a slip into one SportyBet code per kickoff window', async () => {
  const originalFetch = globalThis.fetch;
  const early = Date.now() + 3_600_000;
  const late = early + 5 * 3_600_000;
  const pick = (n) => ({ eventId: `sr:match:55${n}`, marketId: '1', specifier: null, outcomeId: '1' });
  const selections = [pick(1), pick(2), pick(3)];
  const starts = [early, early + 30 * 60_000, late];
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
      return jsonResponse({ bizCode: 10000, isAvailable: true, data: { shareCode: `GRP${minted.length}`, ticket: { selections: sent } } });
    }
    return jsonResponse({});
  };
  try {
    const response = await ask({ question: 'SPLIT7 split by kickoff time' });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.intent, 'split');
    assert.equal(data.split.groups.length, 2);
    assert.deepEqual(minted, [['sr:match:551', 'sr:match:552'], ['sr:match:553']]);
    assert.deepEqual(data.split.groups.map((group) => group.bookingCode.code), ['GRP1', 'GRP2']);
    assert.equal(data.split.groups[0].combined, 4);
    assert.match(data.answer, /2 new SportyBet code/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
