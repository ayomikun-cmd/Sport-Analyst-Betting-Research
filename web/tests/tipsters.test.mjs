import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { settleShareEvents } from '../worker.js';
import {
  codeCandidates,
  createMemoryStore,
  createTipsterService,
  monthStart,
  parseTelegramPreview,
  parseXUrl,
  tipsterStats,
  xPostTime,
} from '../tipsters.js';

const HOUR = 3_600_000;

function share({ kickoff, status = 0, isWinning, odds = '2.00' }) {
  return {
    outcomes: [
      {
        eventId: 'sr:match:1',
        homeTeamName: 'Home',
        awayTeamName: 'Away',
        estimateStartTime: kickoff,
        markets: [{ id: '1', desc: '1X2', status, outcomes: [{ id: '1', desc: 'Home', odds, isWinning }] }],
      },
    ],
    ticket: { selections: [{ eventId: 'sr:match:1', marketId: '1', outcomeId: '1' }] },
  };
}

function telegramPage(posts) {
  return posts
    .map(
      (
        post,
      ) => `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="naijatips/${post.id}">
        <div class="tgme_widget_message_text js-message_text" dir="auto">${post.text}</div>
        <a class="tgme_widget_message_date"><time datetime="${post.at}" class="time">x</time></a></div></div>`,
    )
    .join('\n');
}

test('code candidates come from links and short upper-case tokens', () => {
  assert.deepEqual(
    codeCandidates('Today 🔥 code: 3X7KQ9 at 12 odds, also https://www.sportybet.com/ng/?shareCode=ab12cd'),
    ['AB12CD', '3X7KQ9'],
  );
  assert.deepEqual(codeCandidates('WIN BIG TODAY 100K'), []);
});

test('Telegram previews parse into dated messages', () => {
  const html = telegramPage([
    { id: 12, text: 'Code&#39;s here: <b>3X7KQ9</b>', at: '2026-12-01T10:00:00+00:00' },
    { id: 11, text: 'Good morning', at: '2026-12-01T09:00:00+00:00' },
  ]);
  const messages = parseTelegramPreview(html, 'naijatips');
  assert.deepEqual(
    messages.map((m) => [m.id, m.postedAt]),
    [
      [11, '2026-12-01T09:00:00.000Z'],
      [12, '2026-12-01T10:00:00.000Z'],
    ],
  );
  assert.match(messages[1].text, /Code's here:\s+3X7KQ9/);
});

test('X post links are parsed and dated from the post id', () => {
  assert.deepEqual(parseXUrl('https://x.com/SureOdds247/status/1863000000000000000?s=20'), {
    user: 'SureOdds247',
    statusId: '1863000000000000000',
  });
  assert.equal(parseXUrl('https://x.com/SureOdds247'), null);
  // A known id: 1863000000000000000 → late November 2024.
  assert.match(xPostTime('1863000000000000000'), /^2024-11-30/);
});

test('stats count only picks posted before kickoff, at level stakes', () => {
  const picks = [
    { valid: true, status: 'won', odds: 3, settledOdds: 3, postedAt: '2026-12-01T00:00:00Z' },
    { valid: true, status: 'lost', odds: 2, postedAt: '2026-12-01T00:00:00Z' },
    { valid: true, status: 'open', odds: 5, postedAt: '2026-12-01T00:00:00Z' },
    { valid: false, status: 'won', odds: 50, postedAt: '2026-12-01T00:00:00Z' },
  ];
  const stats = tipsterStats(picks);
  assert.equal(stats.settled, 2);
  assert.equal(stats.won, 1);
  assert.equal(stats.winRate, 50);
  assert.equal(stats.profitUnits, 1);
  assert.equal(stats.roi, 50);
  assert.equal(stats.open, 1);
  assert.equal(stats.late, 1);
  assert.equal(monthStart(Date.parse('2026-12-03T12:00:00Z')), '2026-11-30T23:00:00.000Z');
});

function service({ shares, pages = {}, embeds = {}, now }) {
  return createTipsterService({
    store: createMemoryStore(),
    settle: settleShareEvents,
    fetchShare: async (code) => shares[code] || null,
    fetchText: async (url) => pages[url] || '',
    fetchJson: async (url) => {
      const hit = Object.entries(embeds).find(([key]) => url.includes(encodeURIComponent(key)));
      if (!hit) throw new Error('X did not return that post.');
      return hit[1];
    },
    now: () => now.value,
  });
}

test('a followed Telegram channel builds a record that settles later', async () => {
  const kickoff = Date.parse('2026-12-01T18:00:00Z');
  const now = { value: Date.parse('2026-12-01T12:00:00Z') };
  const shares = {
    '3X7KQ9': share({ kickoff }),
    LATE123: share({ kickoff: Date.parse('2026-12-01T08:00:00Z') }),
  };
  const pages = {
    'https://t.me/s/naijatips': telegramPage([
      { id: 1, text: 'Sure banker 3X7KQ9', at: '2026-12-01T10:00:00+00:00' },
      { id: 2, text: 'Posted after kickoff LATE123', at: '2026-12-01T11:00:00+00:00' },
      { id: 3, text: 'Bet9ja only: ZZ9ZZ9', at: '2026-12-01T11:30:00+00:00' },
    ]),
  };
  const tipsters = service({ shares, pages, now });
  const followed = await tipsters.followTelegram('https://t.me/naijatips');
  assert.equal(followed.handle, 'naijatips');
  assert.equal(followed.picks.length, 2);
  assert.equal(followed.allTime.open, 1);
  assert.equal(followed.allTime.late, 1);

  // After the match: SportyBet marks the leg settled and won.
  shares['3X7KQ9'] = share({ kickoff, status: 3, isWinning: 1, odds: '2.50' });
  now.value = kickoff + 3 * HOUR;
  const later = await tipsters.get('naijatips', { refresh: true });
  assert.equal(later.allTime.won, 1);
  // Paid at the 2.00 recorded when it was posted, not the post-match 2.50.
  assert.equal(later.allTime.profitUnits, 1);
  assert.equal((await tipsters.list())[0].handle, 'naijatips');
});

test('X posts and site posts both feed records; handles are protected by a key', async () => {
  const kickoff = Date.parse('2030-01-01T18:00:00Z');
  const now = { value: Date.parse('2026-12-01T12:00:00Z') };
  const shares = { AB12CD: share({ kickoff }), CD34EF: share({ kickoff }) };
  const embeds = {
    'https://x.com/SureOdds247/status/1863000000000000000': {
      author_url: 'https://x.com/SureOdds247',
      html: '<blockquote><p>Today&#39;s 10 odds: AB12CD</p></blockquote>',
    },
  };
  const tipsters = service({ shares, embeds, now });
  const fromX = await tipsters.addXPost('https://x.com/SureOdds247/status/1863000000000000000');
  assert.equal(fromX.tipster.handle, 'x_sureodds247');
  assert.equal(fromX.added[0].code, 'AB12CD');
  assert.equal((await tipsters.find('SureOdds247')).handle, 'x_sureodds247');

  const first = await tipsters.postOwn({ handle: 'Yinka_Tips', code: 'AB12CD', key: null });
  assert.ok(first.key);
  await assert.rejects(() => tipsters.postOwn({ handle: 'yinka_tips', code: 'CD34EF', key: 'wrong' }), /taken/);
  const second = await tipsters.postOwn({ handle: 'yinka_tips', code: 'CD34EF', key: first.key });
  assert.equal(second.tipster.picks.length, 2);
});

test('Ask quotes a tracked tipster record', async () => {
  const kickoff = Date.parse('2030-01-01T18:00:00Z');
  const store = createMemoryStore();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('/orders/share/AB12CD')) return new Response(JSON.stringify({ data: share({ kickoff }) }));
    return new Response('{}', { status: 404 });
  };
  try {
    const env = { TIPSTER_STORE: store };
    const post = await worker.fetch(
      new Request('https://sa.test/api/tipsters/post', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({ handle: 'naijatips', code: 'AB12CD' }),
      }),
      env,
    );
    assert.equal(post.status, 200);
    const ask = await worker.fetch(
      new Request('https://sa.test/api/ask', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'how has naijatips done this month' }),
      }),
      env,
    );
    const data = await ask.json();
    assert.equal(data.tipster, 'naijatips');
    assert.match(data.answer, /naijatips \(posted here\)\. This month|no settled picks yet/);

    const list = await worker.fetch(new Request('https://sa.test/api/tipsters'), env);
    assert.equal((await list.json()).tipsters.length, 1);
    const refresh = await worker.fetch(new Request('https://sa.test/api/tipsters/refresh'), env);
    assert.equal(refresh.status, 401);
    const missing = await worker.fetch(new Request('https://sa.test/api/tipsters'), {});
    assert.equal(missing.status, 503);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('odds come from the prices recorded at posting, and late reads stay out of ROI', async () => {
  const { postedOdds } = await import('../tipsters.js');
  const result = {
    status: 'won',
    legs: [{ result: 'won' }, { result: 'void' }, { result: 'won' }],
  };
  assert.equal(postedOdds({ legOdds: [2, 3, 1.5], odds: 9 }, result), 3);
  assert.equal(postedOdds({ odds: 9 }, result), 9);

  const stats = tipsterStats([
    { valid: true, priced: true, status: 'won', odds: 3, settledOdds: 3, postedAt: '2026-12-01' },
    { valid: true, priced: false, status: 'won', odds: null, postedAt: '2026-12-01' },
    { valid: true, priced: true, status: 'lost', odds: 2, postedAt: '2026-12-01' },
  ]);
  assert.equal(stats.won, 2);
  assert.equal(stats.winRate, 66.7);
  assert.equal(stats.roiSlips, 2);
  assert.equal(stats.profitUnits, 1);
  assert.equal(stats.roi, 50);
});

// vercel.json schedules one job, /api/tipsters/refresh. The PR promises a daily
// ledger settle, so this pins the fact that the same sweep does both: tipster
// picks first, then the prediction ledger, and results are returned together.
test('the daily cron settles the prediction ledger as well as the tipster picks', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ bizCode: 10000, data: {} }));
  const env = { TIPSTER_STORE: createMemoryStore(), CRON_SECRET: 'cron-secret' };

  const unauthorised = await worker.fetch(
    new Request('https://sa.test/api/tipsters/refresh', { headers: { authorization: 'Bearer wrong' } }),
    env,
  );
  assert.equal(unauthorised.status, 401, 'an unauthenticated sweep does nothing at all');

  const response = await worker.fetch(
    new Request('https://sa.test/api/tipsters/refresh', { headers: { authorization: 'Bearer cron-secret' } }),
    env,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.ledger, JSON.stringify(body));
  assert.deepEqual(Object.keys(body.ledger).sort(), [
    'cardLookups',
    'closingLookups',
    'formLookups',
    'goalLookups',
    'lookups',
    'settled',
  ]);
});

test('without a cron secret the sweep is refused, ledger included', async () => {
  const env = { TIPSTER_STORE: createMemoryStore() };
  const response = await worker.fetch(new Request('https://sa.test/api/tipsters/refresh'), env);
  assert.equal(response.status, 401);
});
