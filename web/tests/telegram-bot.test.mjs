import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../tipsters.js';
import { BOT_LIMITS, chanceText, createTelegramBot, lagosTime, messageCodes, readMessage } from '../telegram-bot.js';
import worker from '../worker.js';

const NOW = Date.parse('2026-12-29T10:00:00Z');
const leg = (event, price, extra = {}) => ({
  event,
  label: '1X2: Home',
  price,
  kickoff: '2026-12-29T19:30:00Z',
  started: false,
  chance: 1 / price,
  ...extra,
});

function setup(overrides = {}) {
  const sent = [];
  const calls = [];
  let id = 100;
  let update = 0;
  const log =
    (name, reply) =>
    async (...args) => {
      calls.push([name, ...args.map((arg) => (typeof arg === 'object' ? 'x' : arg))].join(' '));
      return reply(...args);
    };
  const slip = {
    status: 'waiting',
    legs: [leg('Hull v Leeds', 4), leg('Porto v Roma', 1.5)],
    odds: 6000,
    chance: 0.0001,
  };
  const actions = {
    check: (code) => (code === '675D96F' ? { error: 'Unknown code.' } : slip),
    convert: () => ({ error: 'no', blocked: true }),
    edit: (code, target) => ({
      code: 'CUT111',
      odds: target + 3,
      chance: 0.01,
      swaps: 2,
      reached: true,
      legs: [leg('Hull v Leeds', 4)],
      notes: ['Team news checked for 1 of 1 games.'],
    }),
    combine: () => ({ code: 'JOIN11', odds: 9, left: 1, legs: [leg('A v B', 3), leg('C v D', 3)] }),
    read: () => ({ legs: [{ home: 'A', away: 'B' }], total: 2, count: 1 }),
    join: (parts) => ({ legs: parts.flatMap((part) => part.legs), check: 'All 1 picks were read.' }),
    convertPicks: (legs) => ({
      code: 'PIC111',
      odds: 5,
      legs: legs.map(() => ({ event: 'A v B', label: '1X2: Home', price: 5 })),
      missing: [{ event: 'C v D', pick: 'Red Card: No', reason: 'Not safe to match.' }],
    }),
    ask: (text) => ({ answer: `About <b>${text}</b>` }),
    tips: () => [],
    ...overrides.actions,
  };
  const bot = createTelegramBot({
    store: overrides.store || createMemoryStore(),
    now: () => NOW,
    file: overrides.file || (async () => ({ type: 'image/jpeg', data: 'AAAA' })),
    actions: Object.fromEntries(
      Object.entries(actions).map(([name, work]) => [name, name === 'join' ? work : log(name, work)]),
    ),
    api: async (method, body) => {
      if (overrides.api) await overrides.api(method, body);
      sent.push({ method, ...body });
      id += 1;
      return { message_id: id };
    },
  });
  const chat = { id: 7, type: 'private' };
  const send = (message) => bot.handle({ update_id: (update += 1), message: { chat, ...message } });
  const tap = (data) => bot.handle({ update_id: (update += 1), callback_query: { id: 'q', data, message: { chat } } });
  const buttons = () =>
    (sent.at(-1).reply_markup?.inline_keyboard || []).flat().map((row) => row.callback_data || row.url);
  return { bot, sent, calls, send, tap, buttons, last: () => sent.at(-1).text };
}

test('what a message asks for', () => {
  for (const [text, extra, expected] of [
    ['JYNEQZ', {}, { do: 'open', codes: ['JYNEQZ'] }],
    ['JYNEQZ to 1k', {}, { do: 'edit', codes: ['JYNEQZ'], targets: [1000] }],
    ['wkja8t 10k and 1k edit', {}, { do: 'edit', codes: ['WKJA8T'], targets: [10_000, 1000] }],
    ['cut WKJA8T to 2,500 odds', {}, { do: 'edit', codes: ['WKJA8T'], targets: [2500] }],
    ['make it 50 odds', { about: 'WKJA8T' }, { do: 'edit', codes: ['WKJA8T'], targets: [50] }],
    ['which one is risky', { about: 'WKJA8T' }, { do: 'risk', codes: ['WKJA8T'] }],
    ['safest 20 odds from this', { replied: 'Code: L4EN9E' }, { do: 'edit', codes: ['L4EN9E'], targets: [20] }],
    ['combine AB12CD and EF34GH', {}, { do: 'combine', codes: ['AB12CD', 'EF34GH'] }],
    ['give me 10 odds today', { about: 'WKJA8T' }, { do: 'ask', text: 'give me 10 odds today' }],
    ['5 best draws today', {}, { do: 'ask', text: '5 best draws today' }],
    ['/alerts off', {}, { do: 'alerts', on: false }],
    ['/tips@some_bot', {}, { do: 'tips' }],
    ['', {}, { do: 'help' }],
  ])
    assert.deepEqual(readMessage(text, extra), expected, text);
  assert.deepEqual(messageCodes('REDUCE to 50odds, 3in a row, @user12 bet9ja'), []);
});

test('a code shows the slip, with cuts that are smaller than it', async () => {
  const { send, last, buttons } = setup();
  await send({ text: 'WKJA8T' });
  assert.match(last(), /<code>WKJA8T<\/code>\n2 games · 6,000 odds · about 1 in 10,000 to win\nFirst game today 20:30/);
  assert.deepEqual(buttons(), ['edit:WKJA8T:1000', 'risk:WKJA8T', 'https://www.sportybet.com/ng/?shareCode=WKJA8T']);
});

test('a cut can be asked for in words or by button, and remembers the slip', async () => {
  const { send, tap, last, calls } = setup();
  await send({ text: 'WKJA8T to 10k and 1k' });
  assert.deepEqual(calls, ['edit WKJA8T 10000', 'edit WKJA8T 1000']);
  assert.match(last(), /Cut to about 1,000 odds[\s\S]*CUT111[\s\S]*2 picks were swapped/);
  await tap('risk:CUT111');
  assert.match(last(), /1\. <b>Hull v Leeds<\/b>[\s\S]*about 25% to land[\s\S]*2\. <b>Porto/);
  await send({ text: 'make it 50 odds' });
  assert.equal(calls.at(-1), 'edit CUT111 50');
  await tap('edit:<script>:5');
  assert.equal(calls.at(-1), 'edit CUT111 50', 'a made-up button does nothing');
});

test('a Bet9ja code the site is blocked from opening asks for a screenshot', async () => {
  const { send, last } = setup();
  await send({ text: '675D96F' });
  assert.match(last(), /Bet9ja does not let me open those[\s\S]*screenshot the slip/);
});

test('a screenshot becomes a code, and says what was left out', async () => {
  const { send, last, calls } = setup();
  await send({ photo: [{ file_id: 'small' }, { file_id: 'big' }] });
  assert.match(last(), /PIC111[\s\S]*✗ <b>C v D<\/b>[\s\S]*Not safe to match[\s\S]*✓ <b>A v B/);
  assert.match(last(), /1 game left out[\s\S]*All 1 picks were read/);
  await send({ photo: [{ file_id: 'big' }], caption: 'WKJA8T to 50 odds' });
  assert.equal(calls.at(-1), 'edit WKJA8T 50', 'a code written under the picture is surer');
});

test('an album is one slip', async () => {
  const seen = [];
  const { send } = setup({
    actions: {
      convertPicks: (legs) => {
        seen.push(legs.length);
        return { code: 'ALB111', odds: 5, legs: [], missing: [] };
      },
    },
  });
  await send({ photo: [{ file_id: 'a' }], media_group_id: 'g' });
  await send({ photo: [{ file_id: 'b' }], media_group_id: 'g' });
  assert.deepEqual(seen, [1, 2]);
});

test('a question is answered, with anything in it kept as text', async () => {
  const { send, last } = setup();
  await send({ text: 'is Arsenal good' });
  assert.equal(last(), 'About &lt;b&gt;is Arsenal good&lt;/b&gt;');
});

test('each update counts once, groups are ignored, and a flood is stopped', async () => {
  const { bot, send, calls, sent, last } = setup();
  const update = { update_id: 900, message: { chat: { id: 7, type: 'private' }, text: 'WKJA8T' } };
  await bot.handle(update);
  await bot.handle(update);
  assert.equal(calls.length, 1);
  await bot.handle({ update_id: 901, message: { chat: { id: -5, type: 'group' }, text: 'WKJA8T' } });
  assert.equal(calls.length, 1);
  for (let index = 0; index < BOT_LIMITS.perMinute + 4; index += 1) await send({ text: '/help' });
  assert.match(last(), /Slow down/);
  assert.equal(sent.filter((row) => /Slow down/.test(row.text)).length, 1, 'said once, not every time');
});

test('a failure is said, not thrown, and never sent back to Telegram as an error', async () => {
  const { send, last } = setup({
    actions: {
      check: () => {
        throw new Error('boom');
      },
    },
  });
  await send({ text: 'WKJA8T' });
  assert.match(last(), /Something went wrong/);
});

test('alerts go to the chats that asked, and a chat that blocked the bot is dropped', async () => {
  const store = createMemoryStore();
  const { bot, send, last } = setup({
    store,
    api: async (method, body) => {
      if (body.chat_id === '8') throw Object.assign(new Error('blocked'), { status: 403 });
    },
  });
  await send({ text: '/alerts on' });
  await store.addMember('sport-analyst:telegram:alerts', '8');
  assert.equal(await bot.announce({ title: 'Moore Tips posted 2 codes', body: 'A <1>' }), 1);
  assert.match(last(), /<b>Moore Tips posted 2 codes<\/b>\nA &lt;1&gt;/);
  assert.deepEqual(await store.members('sport-analyst:telegram:alerts'), ['7']);
  await send({ text: '/alerts off' });
  assert.equal(await bot.announce({ title: 'x', body: 'y' }), 0);
});

test('long answers stay inside a Telegram message', async () => {
  const legs = Array.from({ length: 50 }, (_, index) =>
    leg(`A very long club name ${index} v Another long name ${index}`, 1.5),
  );
  const { send, last } = setup({ actions: { check: () => ({ status: 'waiting', legs, odds: 900, chance: 0.001 }) } });
  await send({ text: 'WKJA8T' });
  assert.ok(last().length <= 4096);
  assert.match(last(), /and \d+ more, all on the code/);
});

test('times are Lagos times, and chances are easy to picture', () => {
  assert.equal(lagosTime('2026-12-29T23:30:00Z', NOW), 'tomorrow 00:30');
  assert.equal(lagosTime('2027-01-02T20:00:00Z', NOW), 'Sat 2 Jan 21:00');
  assert.equal(chanceText(0.6), 'about 60% to win');
  assert.equal(chanceText(0.00029), 'about 1 in 3,400 to win');
});

test('only Telegram can post updates, and setup always points at this site', async () => {
  const env = { TELEGRAM_BOT_TOKEN: '123:abc', TIPSTER_STORE: createMemoryStore() };
  const post = (headers) =>
    worker.fetch(
      new Request('https://evil.test/api/telegram', { method: 'POST', headers, body: '{"update_id":1}' }),
      env,
    );
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ 'x-telegram-bot-api-secret-token': 'guess' })).status, 401);
  assert.equal((await worker.fetch(new Request('https://sa.test/api/telegram/setup'), {})).status, 503);
  const originalFetch = globalThis.fetch;
  const asked = {};
  globalThis.fetch = async (input, init) => {
    const method = String(input).split('/').pop();
    asked[method] = JSON.parse(init.body);
    return Response.json({ ok: true, result: method === 'getMe' ? { username: 'test_bot' } : true });
  };
  try {
    const setupReply = await worker.fetch(new Request('https://evil.test/api/telegram/setup'), env);
    const text = await setupReply.text();
    assert.equal(JSON.parse(text).bot, '@test_bot');
    assert.doesNotMatch(text, /123:abc/);
    assert.equal(asked.setWebhook.url, 'https://sport-analyst-betting-research-web.vercel.app/api/telegram');
    assert.equal((await post({ 'x-telegram-bot-api-secret-token': asked.setWebhook.secret_token })).status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
