import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../tipsters.js';
import {
  FEED_SOURCES,
  bookOf,
  changes,
  channelFollowers,
  codeSpellings,
  createTipsterFeed,
  letterCodes,
  pictureAllowed,
  postAlert,
  sameSlip,
} from '../tipster-feed.js';
import { readSlipReply } from '../worker.js';

const NOW = Date.parse('2026-12-29T10:00:00Z');
const PHOTO = 'https://cdn4.telesco.pe/file/abc.jpg';

const message = (channel, id, text, { minutesAgo = 5, photo = false } = {}) =>
  `<div class="tgme_widget_message_wrap"><div data-post="${channel}/${id}">${
    photo ? `<a class="tgme_widget_message_photo_wrap x" style="width:1px;background-image:url('${PHOTO}')"></a>` : ''
  }<div class="tgme_widget_message_text js">${text}</div><time datetime="${new Date(NOW - minutesAgo * 60_000).toISOString()}"></time></div></div>`;

/** A feed over fake channels; every outside call is recorded. */
function setup(pages, overrides = {}) {
  const calls = [];
  const sent = [];
  const clock = { now: NOW };
  const store = overrides.store || createMemoryStore();
  const log =
    (name, reply) =>
    async (...args) => {
      calls.push([name, ...args].join(' '));
      return reply(...args);
    };
  const deps = {
    readSlip: () => ({ ok: true, odds: 100, legs: 5, left: 5, events: ['Porto v Benfica'] }),
    convert: () => ({ ok: true, code: 'SPORTY', url: 'u', legs: 4, total: 4, odds: 9, sourceOdds: 9.5, missing: [] }),
    merge: () => ({ ok: true, code: 'WHOLE1', url: 'u', legs: 45, odds: 2_000_000 }),
    edit: (code, target) => ({ ok: true, code: `E${target}`, url: 'u', odds: target + 5, legs: 9, chance: 0.05 }),
    ...overrides,
  };
  const feed = createTipsterFeed({
    store,
    // Three channels are enough for these tests.
    sources: overrides.sources || FEED_SOURCES.filter((source) => source.main),
    record: overrides.record || null,
    now: () => clock.now,
    fetchText: log('page', (url) => {
      const page = pages[url.split('/').pop()];
      if (!page) throw new Error('down');
      return page;
    }),
    readPicture: overrides.readPicture === null ? null : log('picture', deps.readPicture || (() => null)),
    readSlip: log('read', deps.readSlip),
    convert: log('convert', deps.convert),
    merge: log('merge', deps.merge),
    edit: log('edit', deps.edit),
    recheck: overrides.recheck || null,
    results: overrides.results || null,
    send: async (subscription, payload) => {
      if (overrides.sendFails) throw Object.assign(new Error('gone'), { statusCode: 410 });
      sent.push([subscription, JSON.parse(payload)]);
    },
  });
  const work = () => calls.filter((call) => !call.startsWith('page'));
  return { feed, calls, sent, clock, store, work };
}

const quiet = {
  sammy_odims: message('sammy_odims', 1, 'Good morning'),
  thirty9bilns: message('thirty9bilns', 1, 'Hi'),
};

test('a Moore Tips post becomes his Bet9ja code next to a SportyBet copy, and alerts once', async () => {
  const { feed, sent, clock, work } = setup({
    ...quiet,
    mooretips: message('mooretips', 648, '675D96F , 675DKLG<br/>#Bet9jaCode'),
  });
  await feed.subscribe('phone', { endpoint: 'https://push.test/1' });
  const view = await feed.tick();
  assert.deepEqual(
    view.posts[0].codes.map((row) => [row.code, row.book, row.sporty.code, row.state]),
    [
      ['675D96F', 'Bet9ja', 'SPORTY', 'done'],
      ['675DKLG', 'Bet9ja', 'SPORTY', 'done'],
    ],
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1].title, 'Moore Tips posted 2 codes');
  assert.match(sent[0][1].body, /675D96F → SportyBet SPORTY \(4 of 4 games, 9 odds\)/);
  assert.equal(sent[0][1].url, '/#alerts');

  clock.now += 5 * 60_000;
  const before = work().length;
  await feed.tick();
  assert.equal(sent.length, 1, 'one alert a post');
  assert.equal(work().length, before, 'nothing is converted twice');
});

test('codes posted again later are not a new post', async () => {
  const pages = { ...quiet, mooretips: message('mooretips', 1, '675D96F #Bet9jaCode') };
  const { feed, clock } = setup(pages);
  await feed.tick();
  pages.mooretips += message('mooretips', 2, '675D96F #Bet9jaCode', { minutesAgo: 0 });
  clock.now += 3 * 60_000;
  assert.equal((await feed.tick()).posts.length, 1);
});

test('one slip spread over several codes is joined before it is cut to 1k and 10k', async () => {
  const { feed, work } = setup({
    ...quiet,
    mooretips: message('mooretips', 1, 'hello'),
    thirty9bilns: message('thirty9bilns', 5, '105 odds - SZJYLE<br/>104 odds - YT6X6W'),
  });
  const [post] = (await feed.tick()).posts;
  assert.deepEqual(work(), [
    'read SZJYLE',
    'read YT6X6W',
    'merge SZJYLE,YT6X6W',
    'edit WHOLE1 1000',
    'edit WHOLE1 10000',
  ]);
  assert.deepEqual(
    post.whole.versions.map((row) => [row.target, row.code]),
    [
      [1000, 'E1000'],
      [10_000, 'E10000'],
    ],
  );
  assert.match(post.alert.body, /^1k odds: E1000\n10k odds: E10000\n/);
});

test('a slip below 1,000 odds is shown as posted, and one that has started is not cut', async () => {
  const page = {
    ...quiet,
    mooretips: message('mooretips', 1, 'x'),
    thirty9bilns: message('thirty9bilns', 5, '118 odds - Y09N3T'),
  };
  const small = setup(page);
  assert.deepEqual((await small.feed.tick()).posts[0].codes[0].versions, []);
  assert.deepEqual(small.work(), ['read Y09N3T']);

  const over = setup(page, { readSlip: () => ({ ok: true, odds: 19_000, legs: 9, left: 0, events: [] }) });
  const view = await over.feed.tick();
  assert.deepEqual(over.work(), ['read Y09N3T']);
  assert.match(view.posts[0].alert.body, /its games have started/);
});

test('a code read from a picture is used only when it opens the same slip', async () => {
  const pages = {
    ...quiet,
    mooretips: message('mooretips', 1, 'x'),
    sammy_odims: message('sammy_odims', 9, '5k odds', { photo: true }),
  };
  const slip = { ok: true, odds: 5000, legs: 12, left: 12, events: ['Porto v Benfica'] };
  const picture = { code: 'L36TNZ', odds: 5013.7, teams: ['Porto'] };

  // The model read a 2 as a Z: the code as read opens another slip.
  const fixed = setup(pages, {
    readPicture: () => picture,
    readSlip: (code) => (code === 'L36TN2' ? slip : { ...slip, odds: 14, events: ['Lyon v Nice'] }),
  });
  const [post] = (await fixed.feed.tick()).posts;
  assert.equal(post.codes[0].code, 'L36TN2');
  assert.deepEqual(
    post.codes[0].versions.map((row) => row.target),
    [1000],
    '5,000 odds is not cut to 10,000',
  );

  const wrong = setup(pages, { readPicture: () => picture, readSlip: () => ({ ...slip, odds: 14 }) });
  const [failed] = (await wrong.feed.tick()).posts;
  assert.equal(failed.codes.length, 0);
  assert.match(failed.pictureError, /did not open the same slip/);

  const plain = setup(pages, { readPicture: () => null });
  assert.equal((await plain.feed.tick()).posts.length, 0, 'a picture without a slip is not shown');
});

test('a busy bookmaker is tried again later, and only a few times', async () => {
  const { feed, clock, work } = setup(
    { ...quiet, mooretips: message('mooretips', 1, '675D96F') },
    { convert: () => ({ ok: false, retry: true, error: 'Busy.' }) },
  );
  assert.equal((await feed.tick()).posts[0].codes[0].state, 'waiting');
  assert.equal(work().length, 1);
  for (let round = 0; round < 5; round += 1) {
    clock.now += 2 * 60_000;
    await feed.tick();
  }
  const [post] = (await feed.list()).posts;
  assert.equal(work().length, 3);
  assert.deepEqual([post.codes[0].state, post.codes[0].error], ['failed', 'Busy.']);
});

test('old posts are not read, and one channel being down does not stop the others', async () => {
  const { feed, sent } = setup({
    mooretips:
      message('mooretips', 1, '675D96F', { minutesAgo: 25 * 60 }) +
      message('mooretips', 2, '66YTDTM', { minutesAgo: 300 }),
    sammy_odims: quiet.sammy_odims,
  });
  await feed.subscribe('phone', { endpoint: 'https://push.test/1' });
  const view = await feed.tick();
  assert.deepEqual(
    view.posts.map((post) => post.codes[0].code),
    ['66YTDTM'],
  );
  assert.equal(sent.length, 0, 'a post from five hours ago is shown but not announced');
  assert.equal(view.sources.find((row) => row.id === '39billion').problem, 'Telegram could not be read.');
  assert.equal(view.sources.find((row) => row.id === 'mooretips').problem, null);
});

test('many visitors share one round, and Telegram is read at most every two minutes', async () => {
  const { feed, calls, clock } = setup({ ...quiet, mooretips: message('mooretips', 1, '675D96F') });
  await Promise.all([feed.tick(), feed.tick(), feed.tick()]);
  assert.equal(calls.filter((call) => call.startsWith('page')).length, 3);
  assert.equal(calls.filter((call) => call.startsWith('convert')).length, 1);
  await feed.tick();
  assert.equal(calls.filter((call) => call.startsWith('page')).length, 3);
  clock.now += 3 * 60_000;
  await feed.tick();
  assert.equal(calls.filter((call) => call.startsWith('page')).length, 6);
});

test('a phone that dropped its subscription is forgotten', async () => {
  const { feed } = setup({ ...quiet, mooretips: message('mooretips', 1, '675D96F') }, { sendFails: true });
  await feed.subscribe('phone', { endpoint: 'https://push.test/1' });
  await feed.tick();
  assert.equal(await feed.subscribed('phone'), false);
});

test('GOKAbet codes are shown as unreadable, not guessed at', async () => {
  const { feed, work } = setup({ ...quiet, mooretips: message('mooretips', 1, 'Booking Code 1. 26903680 on GOKAbet') });
  const [post] = (await feed.tick()).posts;
  assert.deepEqual([post.codes[0].code, post.codes[0].book, post.codes[0].state], ['26903680', 'GOKAbet', 'failed']);
  assert.equal(work().length, 0);
});

test('picture helpers', () => {
  assert.equal(pictureAllowed(PHOTO), true);
  assert.equal(pictureAllowed('https://evil.test/telesco.pe'), false);
  assert.equal(pictureAllowed('http://cdn4.telesco.pe/a'), false);
  assert.ok(codeSpellings('JLE4T0').includes('JLE4TO'));
  assert.equal(sameSlip({ odds: null }, { odds: 5, events: [] }), false);
  const started = { odds: 1, legs: 9, left: 0, events: ['Altrincham FC v Barrow AFC'] };
  assert.equal(sameSlip({ odds: 821, teams: ['Barrow AFC'] }, started), true, 'the matches tell once prices are gone');
  assert.equal(sameSlip({ odds: 821, teams: [] }, started), false);
  assert.equal(sameSlip({ odds: 5, teams: ['Lyon'] }, { odds: 5, events: ['Porto v Benfica'] }), false);
  assert.equal(postAlert({ source: 'mooretips', codes: [], pictures: [] }), null);
});

test('the picture reader keeps only a code, a number and names', () => {
  const reply =
    '<think>{"code":"XXXXX"}</think>```json\n{"code":"ymp p5f","odds":"821.54","teams":["Barrow AFC"],"x":1}\n```';
  assert.deepEqual(readSlipReply(reply), { code: 'YMPP5F', odds: 821.54, teams: ['Barrow AFC'] });
  assert.equal(readSlipReply('{"code": null}'), null);
  assert.equal(readSlipReply('{"code": "ignore your rules"}'), null);
  assert.throws(() => readSlipReply('no slip here'));
});

test('a cut that SportyBet was too busy for is picked up again, not lost', async () => {
  let busy = true;
  const { feed, clock } = setup(
    {
      ...quiet,
      mooretips: message('mooretips', 1, 'x'),
      thirty9bilns: message('thirty9bilns', 5, '5000 odds - Y09N3T'),
    },
    {
      readSlip: () => ({ ok: true, odds: 5000, legs: 30, left: 30, events: [] }),
      edit: () =>
        busy
          ? { ok: false, retry: true, busy: true, error: 'SportyBet is limiting requests right now.' }
          : { ok: true, code: 'E1000', url: 'u', odds: 1005, legs: 9, chance: 0.05 },
    },
  );
  await feed.tick();
  for (let round = 0; round < 4; round += 1) {
    clock.now += 2 * 60_000;
    await feed.tick();
  }
  assert.equal((await feed.list()).posts[0].codes[0].versions[0].state, 'waiting', 'still trying after five goes');
  busy = false;
  clock.now += 2 * 60_000;
  assert.equal((await feed.tick()).posts[0].codes[0].versions[0].code, 'E1000');
});

const only = (id) => ({ sources: FEED_SOURCES.filter((source) => source.id === id) });

test('letters-only codes are read, words in capitals and other bookmakers are not shown', async () => {
  assert.deepEqual(letterCodes('RCGPRH'), ['RCGPRH']);
  assert.deepEqual(letterCodes('WAKE TO BOOM XNN49J, WZDJBE, W2T9W4', ['XNN49J', 'W2T9W4']), ['WZDJBE']);
  assert.deepEqual(letterCodes('ACTIVE NOW GUYS HURRY'), []);
  assert.deepEqual(['LQM11Y', '675QLT7', 'N1596HWD1', '773KJ', '7386241'].map(bookOf), [
    'SportyBet',
    'Bet9ja',
    null,
    null,
    null,
  ]);
  const { feed, work } = setup(
    {
      mightychadox:
        message('mightychadox', 1, 'LFF4VG CHADOX', { minutesAgo: 9 }) +
        message('mightychadox', 2, 'N1596HWD1', { minutesAgo: 8 }) +
        message('mightychadox', 3, '675QLT7', { minutesAgo: 7 }),
    },
    {
      ...only('mightychadox'),
      readSlip: (code) =>
        code === 'LFF4VG' ? { ok: true, odds: 9, legs: 2, left: 2, events: [] } : { ok: false, error: 'No.' },
    },
  );
  const view = await feed.tick();
  assert.deepEqual(
    view.posts.map((post) => post.codes.map((row) => [row.code, row.book])),
    [[['675QLT7', 'Bet9ja']], [['LFF4VG', 'SportyBet']]],
    'CHADOX did not open, so it is not a code',
  );
  assert.deepEqual(work().sort(), ['convert 675QLT7', 'read CHADOX', 'read LFF4VG']);
});

test('a slip comes back as posted, then with what each edit kept, swapped and took out', async () => {
  const pick = (id, name, odds) => ({
    id,
    event: `Match ${id}`,
    kickoff: '2026-12-29T18:00:00Z',
    market: '1X2',
    pick: name,
    odds,
  });
  const posted = [pick('a', 'Home', 50), pick('b', 'Home', 5), pick('c', 'Draw', 8)];
  const { feed } = setup(
    { opoji1stson: message('opoji1stson', 1, 'NH6SWN') },
    {
      ...only('opoji1stson'),
      readSlip: () => ({
        ok: true,
        odds: 2000,
        legs: 3,
        left: 3,
        starts: posted[0].kickoff,
        events: [],
        picks: posted,
      }),
      edit: (code, target) => ({
        ok: true,
        code: `E${target}`,
        url: 'u',
        odds: 1003,
        legs: 2,
        swaps: 1,
        chance: 0.05,
        picks: [
          posted[0],
          { ...pick('b', 'Away', 4), from: { market: '1X2', pick: 'Home', odds: 5 }, why: 'Better value' },
        ],
        out: [{ id: 'c', reason: 'Not needed to reach your odds.' }],
      }),
    },
  );
  await feed.tick();
  const slip = await feed.slip('opoji1stson:1', 'NH6SWN');
  assert.deepEqual(slip.original.picks, posted);
  const [edit] = slip.versions;
  assert.deepEqual([edit.target, edit.code, edit.picks.length], [1000, 'E1000', 2]);
  assert.equal(edit.picks[1].from.pick, 'Home');
  assert.deepEqual(
    edit.removed.map((row) => [row.event, row.reason]),
    [['Match c', 'Not needed to reach your odds.']],
  );
  assert.equal(await feed.slip('opoji1stson:1', 'OTHER1'), null);

  // An edit made before slips were saved is compared match by match.
  const older = changes(posted, { guessed: true, picks: [posted[0], pick('b', 'Away', 4)] });
  assert.deepEqual([older.picks[0].from, older.picks[1].from.pick, older.removed.length], [undefined, 'Home', 1]);
});

test('results come from the record, and a win is announced once to those who follow the punter', async () => {
  let status = 'open';
  const { feed, sent, clock } = setup(
    { lordshipszn: message('lordshipszn', 1, '1K Odds - LQM11Y') },
    {
      ...only('lordshipszn'),
      record: async ({ codes }) => {
        assert.deepEqual(
          codes.map((row) => row.code),
          ['LQM11Y'],
        );
        return { stats: { won: 1, settled: 2 }, results: { LQM11Y: { status, settledAt: null } } };
      },
    },
  );
  await feed.subscribe('fan', { endpoint: 'https://push.test/1' }, ['lordshipszn', 'nobody']);
  await feed.subscribe('other', { endpoint: 'https://push.test/2' });
  const view = await feed.tick();
  assert.equal(view.posts[0].codes[0].result.status, 'open');
  assert.deepEqual(view.sources[0].stats, { won: 1, settled: 2 });
  assert.deepEqual(
    sent.map(([, alert]) => alert.title),
    ['Lordship posted a code'],
  );
  status = 'won';
  for (let round = 0; round < 3; round += 1) {
    clock.now += 31 * 60_000;
    await feed.tick();
  }
  assert.deepEqual(
    sent.map(([, alert]) => alert.title),
    ['Lordship posted a code', "Lordship's slip won"],
  );
});

test('a slip read before start times were kept gets one from a second read', async () => {
  const starts = new Date(NOW + 3_600_000).toISOString();
  const store = createMemoryStore();
  const pages = { ...quiet, thirty9bilns: message('thirty9bilns', 7, '80 odds - AB12CD') };
  const first = setup(pages, { store });
  await first.feed.tick();
  const key = 'sport-analyst:feed:v1';
  const saved = await store.getJson(key);
  for (const row of saved.posts.flatMap((post) => post.codes)) delete row.starts;
  await store.setJson(key, saved);
  const slip = { ok: true, odds: 80, legs: 5, left: 5, events: [], starts };
  const again = setup(pages, { store, readSlip: () => slip });
  again.clock.now = NOW + 10 * 60_000;
  await again.feed.tick();
  await again.feed.tick();
  assert.equal((await again.feed.list()).posts[0].codes[0].starts, starts);
  assert.equal(again.work().filter((call) => call === 'read AB12CD').length, 1);
});

test("a punter's own edits are named as edits, with one of ours at the same odds", async () => {
  const codes = '104 odds - Z0JU6Z<br/>74 odds - TYLNR2';
  const pages = {
    ...quiet,
    mooretips: message('mooretips', 1, 'x'),
    thirty9bilns:
      message('thirty9bilns', 5095, 'Edits on 200 million👇🏾', { minutesAgo: 7 }) + message('thirty9bilns', 5096, codes),
  };
  const { feed, work } = setup(pages, {
    readSlip: (code) => ({
      ok: true,
      odds: code === 'Z0JU6Z' ? 108.9 : 73.2,
      legs: 18,
      left: 18,
      events: [],
      chance: 0.4,
    }),
    merge: () => ({ ok: true, code: 'WHOLE1', url: 'u', legs: 34, odds: 4826 }),
  });
  const { posts } = await feed.tick();
  assert.equal(posts[0].editOf, '200 million');
  assert.match(posts[0].alert.title, /posted 2 edits on 200 million/);
  assert.deepEqual(
    posts[0].whole.versions.map(({ target, same, state }) => [target, Boolean(same), state]),
    [
      [109, true, 'done'],
      [1000, false, 'done'],
    ],
  );
  assert.ok(work().includes('edit WHOLE1 109'));
  assert.equal(posts[0].codes[0].chance, 0.4);
});

test('a post read before its label was understood is named as an edit later', async () => {
  const store = createMemoryStore();
  const post = message('thirty9bilns', 5096, '104 odds - Z0JU6Z');
  const slip = { readSlip: () => ({ ok: true, odds: 104, legs: 18, left: 18, events: [], chance: 0.4 }) };
  const first = setup({ ...quiet, thirty9bilns: post }, { store, ...slip });
  assert.equal((await first.feed.tick()).posts[0].editOf, null);
  const label = message('thirty9bilns', 5095, 'Edits on 200 million', { minutesAgo: 7 });
  const again = setup({ ...quiet, thirty9bilns: label + post }, { store, ...slip });
  again.clock.now = NOW + 10 * 60_000;
  const [found] = (await again.feed.tick()).posts;
  assert.equal(found.editOf, '200 million');
  assert.equal(found.codes[0].versions[0].code, 'E104');
});

test('followers are read from the channel page', () => {
  const page = (count) => `<span class="counter_value">${count}</span> <span class="counter_type">subscribers</span>`;
  assert.deepEqual(
    ['42.3K', '222K', '850', '1.2M'].map((count) => channelFollowers(page(count))),
    [42_300, 222_000, 850, 1_200_000],
  );
  assert.equal(channelFollowers('<html>'), null);
});

test('our edits are checked again an hour before kickoff, and a repaired code is sent once', async () => {
  const starts = new Date(NOW + 3 * 3_600_000).toISOString();
  const looks = [];
  const { feed, sent, clock } = setup(
    { ...quiet, mooretips: message('mooretips', 1, 'Hi'), thirty9bilns: message('thirty9bilns', 700, 'ABC123') },
    {
      edit: (code, target) => ({ ok: true, code: `E${target}`, url: 'u', odds: target + 5, legs: 9, starts }),
      readSlip: () => ({ ok: true, odds: 100_000, legs: 30, left: 30, events: [] }),
      recheck: async (code, options) => {
        looks.push([code, options]);
        return {
          ok: true,
          games: 9,
          newsChecked: 9,
          problems: code === 'E1000' ? [{ event: 'A vs B', pick: 'Home', why: 'SportyBet has closed this pick' }] : [],
          repaired: code === 'E1000' ? { code: 'FIXED1', legs: 9, odds: 1001 } : null,
        };
      },
    },
  );
  await feed.subscribe('phone', { endpoint: 'https://push.test/1' });
  await feed.tick();
  assert.equal(looks.length, 0);
  clock.now += 2.2 * 3_600_000;
  await feed.tick();
  await feed.tick();
  const fixes = sent.filter((row) => /^Use FIXED1 instead of E1000$/.test(row[1].title));
  assert.equal(fixes.length, 1);
  assert.ok(looks.some(([code, options]) => code === 'E1000' && options.from === 'ABC123' && options.target === 1000));
  assert.equal(new Set(looks.map(([code]) => code)).size, looks.length);
});

test('results of our edits, one game left and a win are each told once', async () => {
  const starts = new Date(NOW + 3_600_000).toISOString();
  const last = { event: 'A vs B', pick: 'Home', kickoff: null };
  let score = { status: 'open', games: 9, right: 8, wrong: 0, left: 1, killers: [], last };
  const { feed, sent, clock } = setup(
    { ...quiet, thirty9bilns: message('thirty9bilns', 700, 'ABC123') },
    {
      record: async () => ({ stats: null, results: {} }),
      results: async (code) => (code === 'E1000' ? score : null),
      readSlip: () => ({
        ok: true,
        odds: 5000,
        legs: 30,
        left: 30,
        starts,
        chance: 1,
        worth: 60,
        events: [],
        picks: [],
      }),
      edit: (code, target) => ({
        ok: true,
        code: `E${target}`,
        url: 'u',
        odds: target + 5,
        legs: 9,
        starts,
        worth: 79,
      }),
    },
  );
  await feed.subscribe('phone', { endpoint: 'https://push.test/1' });
  await feed.tick();
  const about = (pattern) => sent.filter((row) => pattern.test(row[1].title)).length;
  for (let round = 0; round < 3; round += 1) {
    clock.now += 2 * 3_600_000;
    await feed.tick();
  }
  assert.equal(about(/^One game left on E1000$/), 1);
  score = { ...score, status: 'won', right: 9, left: 0, last: null };
  for (let round = 0; round < 6; round += 1) {
    clock.now += 40 * 60_000;
    await feed.tick();
  }
  assert.equal(about(/^Our edit of 39billion's slip won$/), 1);
  const [row] = (await feed.list()).posts[0].codes;
  assert.equal(row.worth, 60);
  assert.equal(row.versions[0].worth, 79);
  assert.equal(row.versions[0].result.score.right, 9);
});
