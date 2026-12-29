import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLedger } from '../ledger.js';
import { STREAK_LIMITS, streakRulePoints } from '../streak.js';
import { STREAK_MODEL_MIN, fitStreakModel, predictNo, streakFeatures } from '../streak-model.js';
import { createMemoryStore } from '../tipsters.js';
import { createKickoffWatch, streakAlert } from '../kickoff-check.js';
import { alertsBetween, streakWarning } from '../live.js';

const NOW = Date.UTC(2030, 0, 5, 9, 0);
const at = (hour) => new Date(Date.UTC(2030, 0, 5, hour)).toISOString();

const option = (eventId, hour, price, fair, selection, extra = {}) => ({
  event: `Home ${eventId} vs Away ${eventId}`,
  kickoff: at(hour),
  market: 'Any Team To Score 3 or More Goals in a Row',
  marketFamily: 'three-in-a-row',
  pick: 'No',
  price,
  fair,
  sportySelection: {
    eventId: `sr:match:${eventId}`,
    marketId: '60020',
    specifier: null,
    outcomeId: '76',
    ...selection,
  },
  ...extra,
});

const fixture = (eventId, hour, extra = {}) => ({
  eventId: `sr:match:${eventId}`,
  event: `Home ${eventId} vs Away ${eventId}`,
  home: `Home ${eventId}`,
  away: `Away ${eventId}`,
  league: 'England · Premier League',
  kickoff: at(hour),
  market: { home: 0.5, draw: 0.25, away: 0.25, over25: 0.5, btts: 0.5 },
  ...extra,
});

const ended = (eventId, home, away) => ({
  eventId: `sr:match:${eventId}`,
  matchStatus: 'Ended',
  gameScore: [`${home}:0`, `0:${away}`],
  setScore: null,
});

test('the report adds streak slips, rule checks, stuck legs, closing prices and recent legs', async () => {
  let clock = NOW;
  const ledger = createLedger({
    store: createMemoryStore(),
    now: () => clock,
    fetchResults: async () => [ended(1, 1, 1), ended(2, 4, 0)],
    fetchGoals: async () => 'HHAH',
  });
  await ledger.record({
    code: 'STR001',
    picks: [
      option(1, 15, 1.3, 76, {}, { streakRule: 'small-clubs' }),
      option(2, 16, 1.2, 80, {}, { streakRule: 'quiet-big-club' }),
    ],
    candidates: [],
    fixtures: [fixture(1, 15), fixture(2, 16)],
    target: 1.5,
  });
  clock = Date.UTC(2030, 0, 5, 21);
  await ledger.settle();
  const report = await ledger.report();
  assert.deepEqual(
    {
      logged: report.streakSlips.logged,
      settled: report.streakSlips.settled,
      won: report.streakSlips.won,
      lost: report.streakSlips.lost,
      averageLegs: report.streakSlips.averageLegs,
    },
    { logged: 1, settled: 1, won: 0, lost: 1, averageLegs: 2 },
  );
  assert.equal(report.streakSlips.roi, -1);
  assert.equal(report.streakRules.length, 3);
  assert.equal(report.streakRules.find((row) => row.rule === 'small-clubs').with.legs, 1);
  assert.equal(report.stuck.count, 0);
  assert.equal(report.recentLegs.length, 2);
  assert.equal(report.closing.legs, 0);
  assert.equal(report.streakModel.fitted, false);
});

test('a stuck streak leg is listed and a manual goal order settles it', async () => {
  let clock = NOW;
  const store = createMemoryStore();
  const ledger = createLedger({
    store,
    now: () => clock,
    fetchResults: async () => [ended(1, 3, 1)],
    fetchGoals: async () => null,
  });
  await ledger.record({
    code: 'STUCK1',
    picks: [option(1, 15, 1.2, 80)],
    candidates: [],
    fixtures: [fixture(1, 15)],
  });
  clock = Date.UTC(2030, 0, 5, 21);
  await ledger.settle();
  const report = await ledger.report();
  assert.equal(report.stuck.count, 1);
  assert.equal(report.stuck.legs[0].eventId, 'sr:match:1');
  assert.equal((await ledger.rows())[0].result, 'unsettled');

  assert.equal(await ledger.setGoalOrder('sr:match:1', 'HHH'), 0, 'the order must match the score');
  assert.equal(await ledger.setGoalOrder('sr:match:1', 'HHAH'), 1);
  assert.equal((await ledger.rows())[0].result, 'won');
  assert.equal((await ledger.report()).stuck.count, 0);
});

test('closing prices are saved shortly before kickoff and compared with the build price', async () => {
  let clock = Date.UTC(2030, 0, 5, 14, 5); // 55 minutes before the 15:00 kickoff
  const asked = [];
  const ledger = createLedger({
    store: createMemoryStore(),
    now: () => clock,
    fetchResults: async () => [],
    fetchClosing: async (row, selections) => {
      asked.push([row.eventId, selections.length]);
      return { 'sr:match:1|60020||76': 1.25 };
    },
  });
  await ledger.record({
    code: 'CLOSE1',
    picks: [option(1, 15, 1.35, 70)],
    candidates: [],
    fixtures: [fixture(1, 15)],
  });
  const settled = await ledger.settle({ closing: 1 });
  assert.equal(settled.closingLookups, 1);
  assert.deepEqual(asked, [['sr:match:1', 1]]);
  const [row] = await ledger.rows();
  assert.equal(row.closingPrice, 1.25);
  assert.equal(row.closingEdge, 0.08);
  const report = await ledger.report();
  assert.equal(report.closing.legs, 1);
  assert.equal(report.closing.better, 1);
  assert.equal(report.closing.betterShare, 1);
});

test('a rule that does worse than games without it is switched off', () => {
  const worse = {
    rule: 'small-clubs',
    with: { legs: 40, hitRate: 0.6, roiPerLeg: -0.1, brier: 0.3 },
    without: { legs: 50, hitRate: 0.8, roiPerLeg: 0.05, brier: 0.2 },
  };
  const points = streakRulePoints([worse]);
  assert.equal(points['small-clubs'], 0);
  assert.equal(points['quiet-big-club'], STREAK_LIMITS.quietBigClub);
  assert.equal(
    streakRulePoints([{ ...worse, with: { ...worse.with, legs: 5 } }])['small-clubs'],
    STREAK_LIMITS.smallClubs,
  );
});

test('the streak model waits for enough settled rows, then fits and flags value', () => {
  const rows = [];
  for (let index = 0; index < STREAK_MODEL_MIN; index += 1) {
    const won = index % 4 !== 0;
    rows.push({
      key: `e${index}|60020||76`,
      selection: { eventId: `sr:match:${index}`, marketId: '60020', outcomeId: '76' },
      result: won ? 'won' : 'lost',
      fair: 0.75,
      streakGoals: 1.4,
      fixture: {
        event: `Home ${index} vs Away ${index}`,
        home: 'Home',
        away: 'Away',
        league: 'England · Premier League',
      },
    });
  }
  assert.equal(fitStreakModel(rows.slice(0, STREAK_MODEL_MIN - 1)).fitted, false);
  const model = fitStreakModel(rows);
  assert.equal(model.fitted, true);
  assert.equal(model.samples, STREAK_MODEL_MIN);
  assert.ok(Number.isFinite(model.brierModel));
  assert.ok(Array.isArray(model.value));
  const chance = predictNo(model.weights, streakFeatures({ goals: 1.4, home: 'A', away: 'B', league: 'England' }));
  assert.ok(chance > 0 && chance < 1);
});

test('the live tracker warns when a side scores two in a row', () => {
  const pick = { selection: { eventId: 'e', marketId: '60020', outcomeId: '76' } };
  const state = (goals, home = 2, away = 0) => ({
    status: 'live',
    home: 'Alpha',
    away: 'Beta',
    score: { home, away },
    regulation: { home, away, goals },
  });
  assert.equal(streakWarning(state('HH'), [pick]).side, 'home');
  assert.match(streakWarning(state('HH'), [pick]).text, /two goals in a row/);
  assert.equal(streakWarning(state('HA'), [pick]), null);
  assert.equal(streakWarning(state('HHH', 3, 0), [pick]), null, 'a run of three is already decided');
  assert.equal(streakWarning(state(null, 2, 0), [pick]).side, 'home', 'a 2-0 score cannot be split');
  assert.equal(streakWarning(state('HH'), [{ selection: { marketId: '1', outcomeId: '1' } }]), null);

  const alerts = alertsBetween(
    { state: { ...state('HA', 1, 1), regulation: { home: 1, away: 1, goals: 'HA' } }, picks: {} },
    { state: state('AHH', 2, 1), picks: {} },
    { prefs: { picks: true }, picks: [{ key: 'k', label: 'No', selection: pick.selection }] },
  );
  assert.ok(alerts.some((alert) => alert.type === 'streak' && /Two in a row/.test(alert.title)));
});

test('a streak slip gets a reminder before kickoff with its chance and riskiest games', async () => {
  const now = Date.parse('2026-12-29T18:00:00Z');
  const minutes = (value) => new Date(now + value * 60_000).toISOString();
  const clock = { now };
  const store = createMemoryStore();
  const alerts = [];
  const notes = [];
  const watch = createKickoffWatch({
    store,
    now: () => clock.now,
    check: async () => ({ ok: true, problems: [], repaired: null, games: 2, newsChecked: 2 }),
    tell: async (ids, alert) => alerts.push([ids, alert]),
    notify: async (alert) => notes.push(alert),
  });
  await watch.add(
    [
      {
        code: 'STR123',
        starts: minutes(180),
        streak: {
          chance: 0.62,
          odds: 1.6,
          riskiest: [
            { event: 'A vs B', pick: 'No', chance: 0.7 },
            { event: 'C vs D', pick: 'No', chance: 0.72 },
          ],
        },
      },
    ],
    'phone',
  );
  assert.equal(await watch.tick(), 0, 'not due yet');
  clock.now += 120 * 60_000;
  assert.equal(await watch.tick(), 1);
  const alert = streakAlert('STR123', { chance: 0.62, riskiest: [{ event: 'A vs B', pick: 'No', chance: 0.7 }] });
  assert.match(alert.title, /Streak slip STR123 starts soon/);
  assert.match(alert.body, /62%/);
  assert.match(alert.body, /A vs B/);
  assert.equal(alerts.length, 1);
  assert.equal(notes.length, 1);
  clock.now += 5 * 60_000;
  await watch.tick();
  assert.equal(alerts.length, 1, 'the reminder is sent once');
});

test('the page has a track record section and script with every link target present', async () => {
  const [html, script] = await Promise.all([
    readFile('public/index.html', 'utf8'),
    readFile('public/track-record-ui.js', 'utf8'),
  ]);
  assert.match(html, /id="track-record"/);
  assert.match(html, /src="\/track-record-ui\.js"/);
  assert.match(html, /href="\/api\/ledger\/export\.csv"/);
  assert.match(script, /\/api\/ledger/);
  assert.match(script, /\/api\/ledger\/stuck/);
  assert.match(script, /Calibration/);
});
