import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../tipsters.js';
import { codeSpellings, createTipsterFeed, pictureAllowed, postAlert, sameSlip } from '../tipster-feed.js';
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
  assert.equal(sent[0][1].url, '/#tipster-feed');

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
