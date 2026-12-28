import test from 'node:test';
import assert from 'node:assert/strict';
import {
  backedSide,
  createTeamNews,
  findClub,
  isDepleted,
  newsForPick,
  newsLeague,
  readFantacalcio,
  readFishy,
  readFutbolFantasy,
} from '../team-news.js';

const fishyRow = (name, reason, played) =>
  `<tr><td><a href='#'>${name}</a></td><td>${reason}</td><td>${played}</td></tr>`;
const fishy = (clubs) =>
  Object.entries(clubs)
    .map(([club, rows]) => `<tr class='success'><th colspan='3'>${club}</th></tr>${rows.join('')}`)
    .join('');

test('the English page reads into players, with bans and regulars told apart', () => {
  const teams = readFishy([
    fishy({
      Hull: [
        fishyRow('O. McBurnie', 'Thigh Injury', '1,208 mins in 15 appearances'),
        fishyRow('A. Kid', 'Knock', '0 appearances'),
      ],
      Leeds: [fishyRow('D. James', 'Yellow Cards', '300 mins in 9 appearances'), fishyRow('B. New', 'Inactive', '')],
    }),
  ]);
  assert.deepEqual(
    teams.get('Hull').map((row) => [row.name, row.status, row.minutes, row.regular]),
    [
      ['O. McBurnie', 'out', 1208, true],
      ['A. Kid', 'doubt', 0, false],
    ],
  );
  assert.deepEqual(
    teams.get('Leeds').map((row) => [row.status, row.reason]),
    [
      ['suspended', 'Yellow Cards'],
      ['out', 'Not available'],
    ],
  );
});

const spanish = (
  kind,
  club,
  players,
) => `<section class="mod ${kind}s col-12"><span class="v3-widget-header__label"><a href="#">${club}</a></span>
  ${players.map(([name, chance]) => `<div class="elemento ${kind} col-12"><span class="prob-0 prob-0">${chance}%</span><a href="#" class="jugador">${name}</a></div>`).join('')}</section>`;

test('the Spanish pages combine injuries and bans, and drop players likely to play', () => {
  const teams = readFutbolFantasy([
    spanish('lesionado', 'Alav&eacute;s', [
      ['Garc&#233;s', 0],
      ['Doubtful', 50],
      ['Fit Again', 90],
    ]),
    spanish('sancionado', 'Alav&eacute;s', [['Rebbach', 0]]),
  ]);
  assert.deepEqual(
    teams.get('Alavés').map((row) => [row.name, row.status]),
    [
      ['Rebbach', 'suspended'],
      ['Garcés', 'out'],
      ['Doubtful', 'doubt'],
    ],
  );
});

test('the Italian page does not count players who are one booking from a ban', () => {
  const item = (name) => `<li><strong class="item-name">${name}</strong></li>`;
  const teams = readFantacalcio([
    `<div id="team-1" class="card team-card"><span class="team-name">Atalanta</span> Infortunati ${item('Hien')}
     Squalificati ${item('Kossounou')} Diffidati ${item('De Roon')}</div>`,
  ]);
  assert.deepEqual(
    teams.get('Atalanta').map((row) => [row.name, row.status]),
    [
      ['Kossounou', 'suspended'],
      ['Hien', 'out'],
    ],
  );
});

test('club names match across spellings, and never on a tie', () => {
  const clubs = [
    'Man City',
    'Man Utd',
    'Sheff Wed',
    'QPR',
    'Inter',
    'Milan',
    'Atlético',
    'Athletic',
    'Real Madrid',
    'Real Sociedad',
  ];
  assert.equal(findClub(clubs, 'Manchester United'), 'Man Utd');
  assert.equal(findClub(clubs, 'Sheffield Wednesday'), 'Sheff Wed');
  assert.equal(findClub(clubs, 'Queens Park Rangers'), 'QPR');
  assert.equal(findClub(clubs, 'Inter Milano'), 'Inter');
  assert.equal(findClub(clubs, 'AC Milan'), 'Milan');
  assert.equal(findClub(clubs, 'Atletico Madrid'), 'Atlético');
  assert.equal(findClub(clubs, 'Athletic Bilbao'), 'Athletic');
  assert.equal(findClub(clubs, 'Stoke City'), null);
  assert.equal(findClub(['Real Madrid', 'Real Sociedad'], 'Real'), null);
});

test('only covered competitions have a source', () => {
  assert.equal(newsLeague('England · Premier League'), 'epl');
  assert.equal(newsLeague('Spain · LaLiga'), 'laliga');
  assert.equal(newsLeague('Italy · Serie A'), 'seriea');
  for (const label of ['Spain · LaLiga 2', 'Brazil · Serie A', 'Egypt · Premier League', 'England · League Two', null])
    assert.equal(newsLeague(label), null, String(label));
});

const clubs = (extra = {}) =>
  fishy({ ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`Club ${i}`, []])), ...extra });

test('a page is asked for once however many picks need it', async () => {
  const kept = new Map();
  let reads = 0;
  const news = createTeamNews({
    fetchText: async () => {
      reads += 1;
      return clubs({ Hull: [fishyRow('O. McBurnie', 'Thigh Injury', '900 mins in 10 appearances')] });
    },
    // Kept as JSON, the way the shared store does it.
    cache: {
      get: async (key) => JSON.parse(kept.get(key) || 'null'),
      set: async (key, value) => kept.set(key, JSON.stringify(value)),
    },
  });
  const ask = () => news.forMatch({ home: 'Hull City', away: 'Leeds', league: 'England · Premier League' });
  const [first] = await Promise.all(Array.from({ length: 50 }, ask));
  assert.equal((await ask()).home[0].name, 'O. McBurnie');
  assert.equal(reads, 1);
  assert.deepEqual([first.checked, first.away], [true, []]);
});

test('a page that fails or reads oddly is "not checked", never "no injuries"', async () => {
  for (const fetchText of [async () => '<html>redesigned</html>', async () => Promise.reject(new Error('429'))]) {
    const failures = [];
    const news = createTeamNews({
      fetchText,
      cache: { get: () => null, set: (key, value, failed) => failures.push(failed) },
    });
    const result = await news.forMatch({ home: 'Hull', away: 'Leeds', league: 'England · Premier League' });
    assert.equal(result.checked, false);
    assert.deepEqual(failures, [true]);
  }
});

test('news counts against a pick only when the side it needs is short', () => {
  const regular = (name) => ({ name, status: 'out', reason: 'Injury', regular: true });
  const short = [regular('A'), regular('B'), regular('C')];
  const news = { checked: true, source: 'Test', home: short, away: [] };
  assert.equal(isDepleted(short), true);
  assert.equal(isDepleted([...short.slice(1), { ...regular('D'), status: 'doubt' }]), false);
  assert.equal(isDepleted(Array.from({ length: 6 }, (_, i) => ({ name: `P${i}`, status: 'out' }))), true);
  assert.equal(newsForPick({ marketId: '1', outcomeId: '1' }, news).against, true);
  assert.equal(newsForPick({ marketId: '1', outcomeId: '3' }, news).against, false);
  assert.equal(newsForPick({ marketId: '60020', outcomeId: '76' }, news).against, false);
  assert.equal(newsForPick({ marketId: '1', outcomeId: '1' }, null).checked, false);
  assert.equal(backedSide({ marketId: '16', outcomeId: '1715' }), 'away');
});
