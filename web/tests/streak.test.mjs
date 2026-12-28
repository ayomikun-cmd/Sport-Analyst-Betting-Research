import test from 'node:test';
import assert from 'node:assert/strict';
import { isVirtualGame, lagosDay } from '../worker.js';
import { STREAK_LIMITS, formSide, isBigClub, isOpenBigMatch, isSmallClubMatch, streakRead } from '../streak.js';

const game = (home, away, leagueLabel = 'England · Premier League') => ({
  home: { name: home },
  away: { name: away },
  leagueLabel,
});
const form = (side, ...scores) => ({ form: { [side]: { results: scores.map((score) => ({ score })) } } });

test('two big attacking clubs meeting is an open game, whatever each feed calls them', () => {
  assert.equal(isOpenBigMatch(game('Liverpool', 'Chelsea')), true);
  assert.equal(isOpenBigMatch(game('Paris Saint Germain', 'FC Bayern München')), true);
  assert.equal(isOpenBigMatch(game('Man City', 'Manchester United')), true);
  assert.equal(isOpenBigMatch(game('Benfica', 'Sporting')), true);
  assert.equal(isOpenBigMatch(game('Everton', 'Man City')), false);
  for (const name of ['SL Benfica B', 'Barcelona SC', 'Liverpool Montevideo', 'Manchester', '', undefined]) {
    assert.equal(isBigClub(name), false, `${name} is not one of the big clubs`);
  }
});

test('smaller clubs meeting in Spain or Italy are preferred, and only there', () => {
  assert.equal(isSmallClubMatch(game('Getafe', 'Alaves', 'Spain · LaLiga')), true);
  assert.equal(isSmallClubMatch(game('Lecce', 'Udinese', 'Italy · Serie A')), true);
  assert.equal(isSmallClubMatch(game('Getafe', 'Real Madrid', 'Spain · LaLiga')), false);
  assert.equal(isSmallClubMatch(game('Bahia', 'Santos', 'Brazil · Serie A')), false);
  assert.equal(isSmallClubMatch(game('Lecce', 'Udinese', 'Italy · Serie A, Women')), false);
  assert.equal(streakRead(game('Lecce', 'Udinese', 'Italy · Serie A')).points, STREAK_LIMITS.smallClubs);
});

test('a big club is ranked by whether it is scoring', () => {
  const event = game('Everton', 'Man City');
  assert.equal(formSide(event), 'away');
  const quiet = streakRead(event, form('away', '1-1', '0-0', '2-1', '1-0', '1-2'));
  assert.equal(quiet.points, STREAK_LIMITS.quietBigClub);
  assert.match(quiet.note, /Man City average 1\.0 goals/);
  assert.equal(streakRead(event, form('away', '3-1', '4-0', '2-2')).points, STREAK_LIMITS.freeScoringBigClub);
  assert.equal(streakRead(event, form('away', '2-1', '1-0', '2-2')).points, 0);
  // Unknown or thin form never moves a game.
  assert.equal(streakRead(event).points, 0);
  assert.equal(streakRead(event, form('away', '0-0', '0-1')).points, 0);
  assert.equal(streakRead(event, form('away', 'null-null', '', '-')).points, 0);
});

test('virtual and simulated games are not real fixtures', () => {
  assert.equal(
    isVirtualGame({
      leagueLabel: 'Simulated Reality League · Premier League SRL',
      name: 'Tottenham SRL vs Brighton SRL',
    }),
    true,
  );
  assert.equal(isVirtualGame({ leagueLabel: 'Virtual Sports · Virtual League', name: 'Alpha vs Beta' }), true);
  assert.equal(isVirtualGame({ leagueLabel: 'England · Premier League', name: 'Tottenham vs Brighton' }), false);
  assert.equal(
    isVirtualGame({
      leagueLabel: 'Australia · A-League, Women',
      name: 'Canberra United FC vs Melbourne Victory',
    }),
    false,
  );
  assert.equal(isVirtualGame({ leagueLabel: 'Ireland · Premier Division', name: 'Sligo Rovers vs Cork City' }), false);
});

test('a streak build skips two big clubs and prefers the small-club game at a similar chance', async () => {
  const day = lagosDay(Date.now() + 86_400_000);
  const jsonResponse = (value, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const result = {
    id: '1',
    desc: 'Match Result',
    outcomes: [
      { id: '1', desc: 'Home', odds: '2.60' },
      { id: '2', desc: 'Draw', odds: '3.20' },
      { id: '3', desc: 'Away', odds: '2.80' },
    ],
  };
  const streak = (no, yes) => ({
    id: '60020',
    desc: 'Any Team To Score 3 or More Goals in a Row',
    outcomes: [
      { id: '74', desc: 'Yes', odds: yes },
      { id: '76', desc: 'No', odds: no },
    ],
  });
  const row = (id, home, away, country, league) => ({
    eventId: `sr:match:${id}`,
    estimateStartTime: Date.parse(`${day}T12:00:00Z`) + id * 1000,
    homeTeamName: home,
    awayTeamName: away,
    sport: { category: { name: country, tournament: { name: league } } },
    markets: [result],
  });
  const events = [
    row(1, 'Liverpool', 'Chelsea', 'Testland', 'Cup'),
    row(2, 'Lecce', 'Udinese', 'Italy', 'Serie A'),
    row(3, 'Alpha', 'Beta', 'Testland', 'Cup'),
    row(4, 'Gamma', 'Delta', 'Testland', 'Cup'),
    // A computer-played SRL game pays the best here, so only the filter keeps it out.
    row(5, 'Tottenham SRL', 'Brighton SRL', 'Simulated Reality League', 'Premier League SRL'),
  ];
  const trees = {
    'sr:match:1': [result, streak('1.10', '7.00')],
    'sr:match:2': [result, streak('1.22', '4.40')],
    'sr:match:3': [result, streak('1.20', '4.60')],
    'sr:match:4': [result, streak('1.40', '3.00')],
    'sr:match:5': [result, streak('1.05', '8.00')],
  };
  const read = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/orders/share')) {
      const { selections } = JSON.parse(init.body);
      return jsonResponse({ bizCode: 10000, isAvailable: true, data: { shareCode: 'STREAK', ticket: { selections } } });
    }
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      const marketId = url.searchParams.get('marketId');
      const list =
        marketId === '60020'
          ? events.map((event) => ({
              ...event,
              markets: trees[event.eventId].filter((market) => market.id === '60020'),
            }))
          : events;
      return jsonResponse({ data: { tournaments: [{ events: list }] } });
    }
    if (url.pathname.endsWith('/event')) {
      read.push(url.searchParams.get('eventId'));
      return jsonResponse({ data: { markets: trees[url.searchParams.get('eventId')] || [] } });
    }
    return jsonResponse({}, 503);
  };
  try {
    const { default: worker } = await import('../worker.js?streak-build');
    const response = await worker.fetch(
      new Request('https://sa.test/api/build', {
        method: 'POST',
        headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
        body: JSON.stringify({
          target: 1.2,
          startDay: day,
          endDay: day,
          legs: 2,
          marketPreference: 'three-in-a-row-no',
        }),
      }),
      {},
    );
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.deepEqual(data.picks.map((pick) => pick.event).sort(), ['Alpha vs Beta', 'Lecce vs Udinese']);
    assert.equal(read.length, 0, 'streak legs are priced from the market feed, not one tree per game');
    assert.equal(data.picks[0].sportySelection.marketId, '60020');
    const small = data.picks.find((pick) => pick.event.startsWith('Lecce'));
    assert.equal(small.fair, 78.3, "the chance shown is still the book's own");
    assert.match(small.marketNote, /smaller clubs/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
