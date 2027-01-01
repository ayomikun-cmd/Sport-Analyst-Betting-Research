/* Clicks through the site in a real browser, the way a person would.
 *
 *   npm run test:browser                 answers come from replies.json
 *   RECORD=http://localhost:8787 npm run test:browser
 *                                        answers come from that running copy
 *                                        of the site, and are saved again
 *
 * Uses the Chrome that is installed; set CHROME to use another program. No
 * request leaves this computer when not recording. */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { createSync } from '../../sync.js';
import { createMemoryStore } from '../../tipsters.js';

const FILE = new URL('./replies.json', import.meta.url);
const { RECORD, CHROME } = process.env;
const PORT = 8799;
const SITE = RECORD || `http://localhost:${PORT}`;
const PHONE = { width: 390, height: 844 };
const SCREENS = [PHONE, { width: 1280, height: 800 }];
/** An open SportyBet slip, from when the replies were recorded. */
const CODE = 'PBBWPE';

const saved = RECORD ? { at: new Date().toISOString(), replies: {} } : JSON.parse(await readFile(FILE, 'utf8'));
let server;
let browser;

before(async () => {
  if (!RECORD) {
    server = spawn(process.execPath, ['scripts/dev-server.mjs'], {
      env: { PATH: process.env.PATH, PORT: String(PORT) },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise((resolve, reject) => {
      server.stdout.once('data', resolve);
      server.once('exit', () => reject(new Error('The local server did not start')));
    });
  }
  browser = await chromium.launch(CHROME ? { executablePath: CHROME } : { channel: 'chrome' });
});

after(async () => {
  await browser?.close();
  server?.kill();
  if (RECORD) await writeFile(FILE, `${JSON.stringify(saved)}\n`);
});

/** A new visitor. What goes wrong on their pages is collected in `wrong`. */
async function visitor({ viewport = PHONE, store = createMemoryStore(), serviceWorkers = 'block' } = {}) {
  const context = await browser.newContext({ viewport, serviceWorkers, locale: 'en-NG', timezoneId: 'Africa/Lagos' });
  const page = await context.newPage();
  const wrong = [];
  page.setDefaultTimeout(RECORD ? 60_000 : 8000);
  page.on('pageerror', (error) => wrong.push(`error on the page: ${error.message}`));
  page.on('dialog', (dialog) => dialog.accept());
  // The replies are about one moment, so the page has to live in it too.
  await page.clock.setFixedTime(new Date(saved.at));
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    // Pictures and fonts from elsewhere are not what is being tested.
    if (url.origin !== SITE) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (url.pathname === '/api/sync') {
      const { action, id, ...body } = request.postDataJSON();
      const sync = createSync({ store });
      try {
        const answer = action === 'save' ? await sync.save({ id, ...body }) : await sync[action](id);
        return await route.fulfill({ json: answer });
      } catch (error) {
        return route.fulfill({ status: error.status || 500, json: { error: error.message } });
      }
    }
    if (url.pathname === '/api/ask') return route.fulfill({ json: { answer: 'A short answer for the test.' } });
    const key = `${request.method()} ${url.pathname}`;
    if (RECORD) {
      const response = await route.fetch({ timeout: 90_000 });
      const reply = { status: response.status(), body: await response.json().catch(() => null) };
      // Long lists are cut to what a test needs, and a good reply is kept.
      if (Array.isArray(reply.body?.events)) reply.body.events = reply.body.events.slice(0, 6);
      if (saved.replies[key]?.status !== 200) saved.replies[key] = reply;
      return route.fulfill({ status: reply.status, json: reply.body });
    }
    const reply = saved.replies[key];
    if (!reply) {
      wrong.push(`asked for ${key}, which was never recorded`);
      return route.fulfill({ status: 500, json: { error: 'Not recorded' } });
    }
    return route.fulfill({ status: reply.status, json: reply.body });
  });
  return {
    page,
    open: (address = '') => page.goto(`${SITE}/${address}`),
    async done() {
      await page.unrouteAll({ behavior: 'wait' });
      await context.unrouteAll({ behavior: 'wait' });
      await context.close();
      assert.deepEqual(wrong, []);
    },
  };
}

const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const viewport of SCREENS) {
  test(`every section opens and fits a ${viewport.width}px screen`, async () => {
    const { page, open, done } = await visitor({ viewport });
    await open();
    await page.locator('.ticket').first().waitFor();
    const sections = await page.locator('main section[data-tab]').evaluateAll((rows) => rows.map((row) => row.id));
    assert.ok(sections.length >= 10, sections.join());
    for (const id of sections) {
      await page.evaluate((hash) => (location.hash = hash), id);
      await page.locator(`section#${id}`).waitFor();
      assert.deepEqual(
        await page.locator('main section[data-tab]:visible').evaluateAll((rows) => rows.map((row) => row.id)),
        [id],
      );
      assert.ok((await wide(page)) <= 0, `${id} scrolls sideways by ${await wide(page)}px`);
    }
    await done();
  });
}

test('the five tabs open from the bar at the bottom', async () => {
  const { page, open, done } = await visitor();
  await open();
  for (const [tab, section] of [
    ['Discover', 'tipsters'],
    ['Convert', 'scan'],
    ['Alerts', 'alerts'],
    ['Me', 'slips'],
    ['Feed', 'tipster-feed'],
  ]) {
    await page.locator('#mobile-nav a', { hasText: tab }).click();
    await page.locator(`section#${section}`).waitFor();
    assert.match(await page.locator('#mobile-nav a.active').innerText(), new RegExp(`${tab}$`));
  }
  await done();
});

test('a slip in the feed opens with its games, and closes', async () => {
  const { page, open, done } = await visitor();
  await open();
  await page.locator('#tipfeed-tabs button', { hasText: 'Everyone' }).click();
  await page.getByRole('button', { name: 'See slip' }).first().click();
  const sheet = page.locator('#slip-sheet');
  await sheet.locator('.sv-games li').first().waitFor();
  assert.ok((await sheet.locator('.sv-games li').count()) > 1);
  await sheet.getByRole('button', { name: 'Close' }).click();
  await sheet.waitFor({ state: 'hidden' });
  await done();
});

test('Convert on a Bet9ja post fills in the code', async () => {
  const { page, open, done } = await visitor();
  await open();
  await page.locator('#tipfeed-tabs button', { hasText: 'Everyone' }).click();
  const button = page.locator('.ticket [data-convert-code]').first();
  const code = await button.getAttribute('data-convert-code');
  await button.click();
  await page.locator('section#scan').waitFor();
  assert.equal(await page.locator('#conversion-code').inputValue(), code);
  await done();
});

test('a code typed into Convert gives a slip back', async () => {
  const { page, open, done } = await visitor();
  await open('#scan');
  await page.locator('#conversion-code').fill(CODE);
  await page.locator('#convert-code-run').click();
  await page.locator('#conversion-out .booking-code').waitFor();
  assert.match(await page.locator('#conversion-out').innerText(), /17 of 17/i);
  assert.ok((await wide(page)) <= 0);
  await done();
});

test('a punter opens on their own page, and back goes to the list', async () => {
  const { page, open, done } = await visitor();
  await open('#tipsters');
  await page.locator('#tipster-list [data-tipster="lordshipszn"]').click();
  await page.locator('.punter-slips li').first().waitFor();
  assert.match(page.url(), /#punter=lordshipszn$/);
  assert.ok((await wide(page)) <= 0);
  await page.locator('.back-link').click();
  await page.locator('#tipster-list').waitFor();
  await done();
});

test('a question in the chat gets its answer', async () => {
  const { page, open, done } = await visitor();
  await open();
  await page.locator('#ask-bar-input').fill('What can you do?');
  await page.locator('#ask-bar button[type="submit"]').click();
  await page.locator('#ask-thread', { hasText: 'A short answer for the test.' }).waitFor();
  await done();
});

test('a placed bet is counted, and moves to a new phone with the slip', async () => {
  const store = createMemoryStore();
  const old = await visitor({ store });
  await old.open('#slips');
  await old.page.locator('#slips-code').fill(CODE);
  await old.page.locator('#slips-form button').click();
  const form = old.page.locator(`[data-bet-form="${CODE}"]`);
  await form.locator('input').fill('500');
  await form.locator('button').click();
  await old.page.locator('#money', { hasText: '₦500' }).waitFor();
  await old.page.locator('#sync summary').click();
  await old.page.locator('#sync-start').click();
  await old.page.locator('#sync-on').waitFor();
  const code = await old.page.locator('#sync-code').innerText();
  assert.match(code, /^([A-Z0-9]{4}-){3}[A-Z0-9]{4}$/);
  await old.done();

  const next = await visitor({ store });
  await next.open('#slips');
  assert.equal(await next.page.locator('.slip-row').count(), 0);
  await next.page.locator('#sync summary').click();
  await next.page.locator('#sync-input').fill(code.toLowerCase());
  await next.page.locator('#sync-form button').click();
  await next.page.locator('.slip-row', { hasText: CODE }).waitFor();
  await next.page.locator('#money', { hasText: '₦500' }).waitFor();
  await next.done();
});

test('a code shared from another app is converted', { skip: RECORD && 'nothing new to record' }, async () => {
  const { page, open, done } = await visitor({ serviceWorkers: 'allow' });
  await open();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) =>
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }),
      );
    }
  });
  await page.evaluate((code) => {
    const form = Object.assign(document.createElement('form'), {
      method: 'POST',
      action: '/share',
      enctype: 'multipart/form-data',
      innerHTML: '<input name="text">',
    });
    form.elements.text.value = `https://www.sportybet.com/ng/?shareCode=${code}`;
    document.body.append(form);
    form.submit();
  }, CODE);
  await page.waitForURL(/#scan$/);
  await page.locator('#conversion-out .booking-code').waitFor();
  assert.equal(await page.locator('#conversion-code').inputValue(), CODE);
  await done();
});

test(
  'the app opens from its saved copy when the network hangs',
  { skip: RECORD && 'nothing new to record' },
  async () => {
    const { page, open, done } = await visitor({ serviceWorkers: 'allow' });
    await open();
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((resolve) =>
          navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }),
        );
      }
    });
    // A stopped server still accepts connections and never answers them, which is
    // what a phone network did to the live site.
    server.kill('SIGSTOP');
    try {
      await page.reload({ timeout: 20_000 });
      await page.locator('.ticket').first().waitFor();
    } finally {
      server.kill('SIGCONT');
    }
    await done();
  },
);

test('no box makes an iPhone zoom in', async () => {
  const { page, open, done } = await visitor();
  await open();
  const small = await page
    .locator('input, select, textarea')
    .evaluateAll((boxes) =>
      boxes.filter((box) => parseFloat(getComputedStyle(box).fontSize) < 16).map((box) => box.id),
    );
  assert.deepEqual(small, []);
  await done();
});

test('the leagues on Fixtures do not lie over each other on a phone', async () => {
  const { page, open, done } = await visitor();
  await open('#feed');
  await page.locator('#league-chips .chip-wrap').first().waitFor();
  const edges = await page
    .locator('#league-chips button')
    .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect()).map(({ left, right }) => [left, right]));
  edges.slice(1).forEach(([left], index) => assert.ok(left >= edges[index][1] - 3, `button ${index + 2} overlaps`));
  await done();
});
