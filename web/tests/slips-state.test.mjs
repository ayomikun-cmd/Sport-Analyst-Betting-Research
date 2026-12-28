import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dayWindow,
  filledSnapshot,
  newsNames,
  slipChanges,
  slipSnapshot,
  spentThisWeek,
  storedSlips,
} from '../public/slips-state.js';
import { parseAskConversations, serializeAskConversations } from '../public/ui-behavior.js';

const out = (name, status = 'out') => ({ name, status });
const leg = (eventId, extra = {}) => ({
  eventId,
  event: `Match ${eventId}`,
  price: 1.5,
  open: true,
  started: false,
  news: { checked: true, home: [out('A')], away: [], against: false },
  ...extra,
});

test('a slip that has not moved has no changes', () => {
  const slip = { legs: [leg('1'), leg('2', { news: null })] };
  assert.deepEqual(slipChanges(slipSnapshot(slip), slip), []);
});

test('closed picks, moved prices and new absences are reported once each', () => {
  const before = slipSnapshot({ legs: ['1', '2', '3', '4', '5'].map((id) => leg(id)) });
  const now = {
    legs: [
      leg('1', { open: false }),
      leg('2', { price: 1.7 }),
      leg('3', { news: { checked: true, home: [out('A'), out('B'), out('C', 'doubt')], away: [], against: false } }),
      leg('4', { news: { checked: true, home: [out('A'), out('B')], away: [], against: true } }),
      leg('5', { open: false, started: true }),
    ],
  };
  const changes = slipChanges(before, now);
  assert.deepEqual(
    changes.map((change) => change.id),
    ['1:closed', '2:longer', '3:out:B', '4:short'],
  );
  assert.match(changes[1].text, /1\.50 to 1\.70.*less likely/);
  assert.deepEqual(
    slipChanges(before, now).map((change) => change.id),
    changes.map((change) => change.id),
  );
});

test('news that could not be read is not a change', () => {
  const before = slipSnapshot({ legs: [leg('1', { news: { checked: false } })] });
  assert.deepEqual(slipChanges(before, { legs: [leg('1')] }), []);
  assert.deepEqual(
    slipChanges(slipSnapshot({ legs: [leg('1')] }), { legs: [leg('1', { news: { checked: false } })] }),
    [],
  );
});

test('saved slips survive bad storage', () => {
  assert.deepEqual(storedSlips('nope'), []);
  assert.deepEqual(
    storedSlips([{ code: 'ABC123' }, { code: 'ABC123' }, { code: '<b>' }, null]).map((row) => row.code),
    ['ABC123'],
  );
});

test('the week runs from Monday and counts only its own bets', () => {
  const now = new Date(2030, 0, 6, 12); // a Sunday
  const bet = (day, stake) => ({ stake, date: new Date(2030, 0, day, 10).toISOString() });
  assert.equal(spentThisWeek([bet(6, 100), bet(1, 50), bet(-1, 900), bet(7, 900)], now), 150);
});

test('days are Lagos days', () => {
  const late = Date.parse('2030-01-05T23:30:00Z');
  assert.deepEqual(dayWindow('today', late), { startDay: '2030-01-06', endDay: '2030-01-06' });
  assert.deepEqual(dayWindow('7', late), { startDay: '2030-01-06', endDay: '2030-01-12' });
});

test('absences read as home, then away', () => {
  const news = { checked: true, home: [out('A'), out('B', 'doubt'), out('C'), out('D')], away: [] };
  assert.equal(newsNames(news, 'Hull vs Leeds'), 'Hull: A, B (doubt), C +1');
  assert.equal(newsNames({ ...news, away: [out('E')] }, 'Hull vs Leeds'), 'Hull: A, B (doubt), C +1; Leeds: E');
  assert.equal(newsNames({ checked: true, home: [], away: [] }), '');
  assert.equal(newsNames({ checked: false }), '');
});

test('a saved conversation keeps the reasons, the news and the value of a slip', () => {
  const build = {
    picks: [
      {
        event: 'A vs B',
        pick: 'Draw',
        price: 3,
        fair: 31,
        why: ['Evenly matched'],
        news: { checked: true, source: 'S', url: 'javascript:x', home: [out('A')], away: [] },
      },
    ],
    worth: { worth: 78.3, bonusPays: 10, chance: 0.1, legs: 1 },
  };
  const conversation = {
    id: 'c1',
    title: 'Draws',
    updatedAt: '2030-01-01T00:00:00.000Z',
    sport: 'all',
    messages: [{ role: 'assistant', content: 'Here', build }],
  };
  const [saved] = parseAskConversations(serializeAskConversations([conversation]));
  const kept = saved.messages[0].build;
  assert.deepEqual(kept.picks[0].why, ['Evenly matched']);
  assert.equal(kept.picks[0].news.home[0].name, 'A');
  assert.equal(kept.picks[0].news.url, '');
  assert.equal(kept.worth.worth, 78.3);
});

test('news that failed to load at first becomes the starting point, not a change', () => {
  const before = slipSnapshot({ legs: [leg('1', { news: { checked: false } })] });
  const depleted = { checked: true, home: [out('A')], away: [], against: true };
  const start = filledSnapshot(before, { legs: [leg('1', { news: depleted, price: 2 })] });
  assert.equal(start['1'].price, 1.5, 'the saved price stays');
  assert.deepEqual(slipChanges(start, { legs: [leg('1', { news: depleted })] }), []);
  const later = { legs: [leg('1', { news: { ...depleted, home: [out('A'), out('B')] } })] };
  assert.deepEqual(
    slipChanges(filledSnapshot(start, later), later).map((change) => change.id),
    ['1:out:B'],
  );
});
