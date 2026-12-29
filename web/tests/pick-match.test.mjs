import test from 'node:test';
import assert from 'node:assert/strict';
import { marketKind, matchPick, pictureKickoff, pictureLegs, pricesAgree, readPicksReply } from '../pick-match.js';
import { joinPieces, picturePieces, readingCheck } from '../public/slip-picture.js';
import worker, { forgetSportyLists } from '../worker.js';

const NOW = Date.parse('2026-12-29T10:00:00Z');
const market = (id, desc, outcomes, { total = null, hcp = null } = {}) => ({
  id,
  desc,
  specifier: total !== null ? `total=${total}` : hcp !== null ? `hcp=${hcp}` : null,
  total,
  hcp,
  outcomes: outcomes.map((label, index) => ({ id: `${id}-${index}`, desc: label, odds: 1.9 })),
});
const lines = (id, desc, totals) =>
  totals.map((total) => market(id, desc, [`Over ${total}`, `Under ${total}`], { total }));

/** SportyBet's names and labels, as its match pages send them. */
const TREE = [
  // A bare "Yes" and a bare "Over 3.5" come first, where a loose match would stop.
  market('900987', 'Penalty Awarded', ['Yes', 'No']),
  ...lines('18', 'Over/Under', [1.5, 2.5, 3.5]),
  market('1', '1X2', ['Home', 'Draw', 'Away']),
  market('10', 'Double Chance', ['Home or Draw', 'Home or Away', 'Draw or Away']),
  market('11', 'Draw No Bet', ['Home', 'Away']),
  market('16', 'Asian Handicap -1.5', ['Home (-1.5)', 'Away (+1.5)'], { hcp: -1.5 }),
  market('16', 'Asian Handicap 1.5', ['Home (+1.5)', 'Away (-1.5)'], { hcp: 1.5 }),
  ...lines('19', 'Tottenham Over/Under', [0.5, 1.5]),
  ...lines('20', 'Brighton Over/Under', [0.5, 1.5]),
  market('26', 'Odd/Even', ['Odd', 'Even']),
  market('29', 'GG/NG', ['Yes', 'No']),
  market('35', '1X2 & GG/NG', ['Home & yes', 'Home & no', 'Draw & yes']),
  market('36', 'Over/Under & GG/NG', ['Over 2.5 & Yes', 'Under 2.5 & Yes', 'Over 2.5 & No'], { total: 2.5 }),
  market('37', '1X2 & Over/Under 1.5', ['Home & Under 1.5', 'Home & Over 1.5'], { total: 1.5 }),
  market('47', 'Half Time/Full Time', ['Home/Home', 'Home/Draw', 'Draw/Home']),
  market('60', '1st Half - 1X2', ['Home', 'Draw', 'Away']),
  ...lines('68', '1st Half - Over/Under', [0.5, 1.5]),
  ...lines('139', 'Bookings - Over/Under', [3.5, 4.5]),
  ...lines('166', 'Corners - Over/Under', [8.5, 9.5]),
  market('547', 'Double Chance & Over/Under 1.5', ['Home/Draw & Under 1.5', 'Home/Draw & Over 1.5'], { total: 1.5 }),
  market('900009', 'Double Chance & 1st Half GG/NG', ['Home/Away & Yes', 'Home/Away & No']),
  market('548', 'Multigoals', ['1-2', '1-3', '2-3']),
];
const find = (name, selection, extra = {}) => {
  const hit = matchPick({ home: 'Tottenham', away: 'Brighton', market: name, selection, line: null, ...extra }, TREE);
  return hit.outcome ? `${hit.market.desc}: ${hit.outcome.desc}` : hit.reason;
};

test('the same bet is found under another bookmaker’s name', () => {
  for (const [name, selection, expected] of [
    ['1X2', '1', '1X2: Home'],
    ['1X2', 'Tottenham', '1X2: Home'],
    ['Match Result', 'Draw', '1X2: Draw'],
    ['Double Chance', '1X', 'Double Chance: Home or Draw'],
    ['Double Chance', 'Brighton or Draw', 'Double Chance: Draw or Away'],
    ['Draw No Bet', '2', 'Draw No Bet: Away'],
    ['Over/Under 2.5', 'Over', 'Over/Under: Over 2.5'],
    ['Over/Under', 'Under 1.5', 'Over/Under: Under 1.5'],
    ['Total Goals', 'Over 3.5', 'Over/Under: Over 3.5'],
    ['Goal/No Goal', 'GG', 'GG/NG: Yes'],
    ['GG/NG', 'NG', 'GG/NG: No'],
    ['1X2 + Goal/No Goal', '1 + GG', '1X2 & GG/NG: Home & yes'],
    ['1X2 + Over/Under 1.5', '1 & Over', '1X2 & Over/Under 1.5: Home & Over 1.5'],
    ['Goal/No Goal + Over/Under 2.5', 'GG + Over', 'Over/Under & GG/NG: Over 2.5 & Yes'],
    ['Double Chance + Over/Under', '1X + Over 1.5', 'Double Chance & Over/Under 1.5: Home/Draw & Over 1.5'],
    ['Half-Time/Full-Time', 'X/1', 'Half Time/Full Time: Draw/Home'],
    ['1st Half - 1X2', 'X', '1st Half - 1X2: Draw'],
    ['1st Half - Over/Under', 'Over 0.5', '1st Half - Over/Under: Over 0.5'],
    ['Home/Away - Over/Under 1.5', 'Home Over', 'Tottenham Over/Under: Over 1.5'],
    ['Brighton Over/Under', 'Under 1.5', 'Brighton Over/Under: Under 1.5'],
    ['Multi Goal', '1-3', 'Multigoals: 1-3'],
    ['Odd/Even', 'Even', 'Odd/Even: Even'],
    ['Asian Handicap', 'Tottenham (-1.5)', 'Asian Handicap -1.5: Home (-1.5)'],
    ['Asian Handicap', 'Brighton (+1.5)', 'Asian Handicap -1.5: Away (+1.5)'],
    ['Cards - Over/Under', 'Over 3.5', 'Bookings - Over/Under: Over 3.5'],
    ['Corners - Over/Under', 'Over 8.5', 'Corners - Over/Under: Over 8.5'],
  ])
    assert.equal(find(name, selection), expected, `${name}: ${selection}`);
});

test('a bet that only looks similar is left out, never swapped for another', () => {
  for (const [name, selection] of [
    ['Red Card', 'Yes'],
    ['Both teams least Cards', '1'],
    ['1X2 - 5 Minutes', 'X'],
    ['Cards 15 Minutes', 'Yes'],
    ['Shots on Target Over/Under', 'Over 3.5'],
    ['Home Score Both Halves', 'Yes'],
    ['1X2 1UP', '1'],
    ['Handicap', '1'],
    ['1st Half - Odd/Even Corners', 'Odd'],
    [null, 'Over 2.5'],
  ])
    assert.match(find(name, selection), /not a bet this site can match safely/, `${name}: ${selection}`);
  // Known bets that SportyBet does not have at that line, half or side.
  assert.equal(find('Over/Under', 'Over 4.5'), null);
  assert.equal(find('2nd Half - Over/Under', 'Over 1.5'), null);
  assert.equal(find('1st Half - Double Chance + Goal/No Goal', '12 + NG'), null);
  assert.match(find('Over/Under', 'Over'), /has no line/);
  assert.match(find('1X2', 'Arsenal'), /could not be read/);
  assert.equal(marketKind('Player shots'), null);
});

test('a price that is far off means it is not the same bet', () => {
  assert.equal(pricesAgree(1.3, 1.25), true);
  assert.equal(pricesAgree(9, 11), true);
  assert.equal(pricesAgree(1.21, 1.95), false);
  assert.equal(pricesAgree(6, 15), false);
  assert.equal(pricesAgree(null, 2), true);
});

test('the reader’s answer is cut down to picks', () => {
  const reply = `<think>A | B | - | 1X2 | 1 | 2</think>
Hull City | Leeds Utd | 29/12 20:30 | 1X2 | 1 | 4.40
| Porto | Benfica | - | Over/Under | Over 2.5 | - |
 - | B | - | 1X2 | 1 | 2
TOTAL | 1,204.50 | 8
Roma | Lazio | 02/01 1`;
  const { legs, total, count } = readPicksReply(reply, NOW);
  assert.deepEqual(legs, [
    {
      home: 'Hull City',
      away: 'Leeds Utd',
      kickoff: '2026-12-29T19:30:00.000Z',
      market: '1X2',
      selection: '1',
      odds: 4.4,
    },
    { home: 'Porto', away: 'Benfica', kickoff: null, market: 'Over/Under', selection: 'Over 2.5', odds: null },
  ]);
  assert.deepEqual([total, count], [1204.5, 8]);
  assert.deepEqual(readPicksReply('NONE').legs, []);
  const [joined] = readPicksReply('Fulham - Arsenal | 30/12 20:30 | Red Card | No | 1.13', NOW).legs;
  assert.deepEqual([joined.home, joined.away, joined.market, joined.odds], ['Fulham', 'Arsenal', 'Red Card', 1.13]);
  assert.throws(() => readPicksReply('sorry'));
  assert.equal(pictureKickoff('02/01 16:00', NOW), '2027-01-02T15:00:00.000Z');
  assert.equal(pictureKickoff('Tonight', NOW), null);
  assert.equal(pictureKickoff('45/13 99:00', NOW), null);
});

test('a long screenshot is cut into overlapping pieces that cover all of it', () => {
  assert.deepEqual(picturePieces(1000, 900), [{ top: 0, height: 900 }]);
  const pieces = picturePieces(1080, 5000);
  assert.equal(pieces.at(-1).top + pieces.at(-1).height, 5000);
  for (let index = 1; index < pieces.length; index += 1) {
    assert.ok(pieces[index].top < pieces[index - 1].top + pieces[index - 1].height - 200);
  }
});

test('pieces are joined without repeats, and checked against the slip’s own total', () => {
  const a = { home: 'A', away: 'B', selection: '1', market: '1X2', odds: 2 };
  const b = { home: 'C', away: 'D', selection: 'Over 2.5', market: 'Over/Under', odds: 1.5 };
  const slip = joinPieces([{ legs: [a, { ...b, odds: null }] }, { legs: [{ ...b }], total: 3, count: 2 }]);
  assert.equal(slip.legs.length, 2);
  assert.equal(slip.legs[1].odds, 1.5, 'a price missing on one piece comes from the other');
  assert.equal(readingCheck(slip).sure, true);
  assert.match(readingCheck({ ...slip, count: 3, total: 9 }).text, /says 3 picks, but 2 were read/);
  assert.match(readingCheck({ ...slip, count: null, total: 9 }).text, /says 9/);
  assert.equal(pictureLegs([a, a, { home: 'x' }]).length, 1);
});

test('picks from a screenshot become one SportyBet code, and unsafe ones are listed', async () => {
  const originalFetch = globalThis.fetch;
  const start = Date.now() + 6 * 3_600_000;
  let sent = null;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/search')) {
      const upcoming = [
        { eventId: 'sr:match:5', homeTeamName: 'Tottenham', awayTeamName: 'Brighton', estimateStartTime: start },
      ];
      return Response.json({ data: { results: [{ matches: { upcoming } }] } });
    }
    if (url.pathname.endsWith('/event')) {
      const outcome = (id, desc, odds) => ({ id, desc, odds, isActive: 1 });
      return Response.json({
        data: {
          markets: [
            {
              id: '18',
              desc: 'Over/Under',
              specifier: 'total=3.5',
              outcomes: [outcome('12', 'Over 3.5', '2.60'), outcome('13', 'Under 3.5', '1.45')],
            },
            {
              id: '139',
              desc: 'Bookings - Over/Under',
              specifier: 'total=3.5',
              outcomes: [outcome('12', 'Over 3.5', '1.50'), outcome('13', 'Under 3.5', '2.40')],
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/orders/share') && init?.body) {
      sent = JSON.parse(init.body).selections;
      return Response.json({
        bizCode: 10000,
        data: { shareCode: 'PIC123', ticket: { selections: sent }, outcomes: [] },
      });
    }
    return new Response('', { status: 503 });
  };
  forgetSportyLists();
  const convert = async (legs) => {
    const response = await worker.fetch(
      new Request('https://sa.test/api/convert-code', {
        method: 'POST',
        body: JSON.stringify({ target: 'sportybet', legs }),
      }),
      {},
    );
    return { status: response.status, data: await response.json() };
  };
  const pick = { home: 'Tottenham', away: 'Brighton' };
  try {
    const { status, data } = await convert([
      { ...pick, market: 'Cards - Over/Under', selection: 'Over 3.5', odds: 1.48 },
      { ...pick, market: 'Red Card', selection: 'Yes', odds: 4.6 },
      { ...pick, market: 'Over/Under', selection: 'Over 3.5', odds: 1.2 },
    ]);
    assert.equal(status, 200, JSON.stringify(data).slice(0, 300));
    assert.equal(data.bookingCode.code, 'PIC123');
    assert.equal(data.sourceBook, 'Your screenshot');
    assert.deepEqual(
      sent.map((row) => row.marketId),
      ['139'],
      'cards stay cards',
    );
    assert.equal(data.combined, 1.5, 'the total is what SportyBet pays');
    assert.match(data.perLeg[1].reason, /add it by hand/);
    assert.deepEqual(data.skipped.find((row) => row.market === 'Red Card').alternatives, []);
    assert.match(data.perLeg[2].reason, /too far from 1.2/);
    assert.equal((await convert([])).status, 400);
  } finally {
    globalThis.fetch = originalFetch;
    forgetSportyLists();
  }
});

test('a picture is only read when it is one, and only with a key', async () => {
  const send = (image, env = {}) =>
    worker.fetch(
      new Request('https://sa.test/api/slip-picture', { method: 'POST', body: JSON.stringify({ image }) }),
      env,
    );
  assert.equal((await send('data:image/png;base64,AAAA')).status, 503);
  const env = { GROQ_API_KEY: 'test' };
  assert.equal((await send('https://evil.test/a.png', env)).status, 400);
  assert.equal((await send('data:text/html;base64,AAAA', env)).status, 400);
  const originalFetch = globalThis.fetch;
  let asked;
  globalThis.fetch = async (_, init) => {
    asked = JSON.parse(init.body);
    return Response.json({
      choices: [{ message: { content: 'A | B | - | 1X2 | 1 | 2.00' } }],
    });
  };
  try {
    const response = await send('data:image/png;base64,AAAA', env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).legs.length, 1);
    assert.match(asked.model, /qwen/);
    assert.equal(asked.reasoning_effort, 'none');
    // The free plan allows 1,000 tokens of answer a minute, and two pieces must fit.
    assert.ok(asked.max_completion_tokens <= 500);
    assert.equal(asked.messages[0].content[1].image_url.url, 'data:image/png;base64,AAAA');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
