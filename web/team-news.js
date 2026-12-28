/* Team news: who is injured, doubtful or suspended, before a slip is made.
 *
 * Three free pages cover England's top three divisions, La Liga and Serie A.
 * Each is read at most every half hour. A competition with no source, or a
 * page that no longer reads as expected, is reported as not checked. It is
 * never reported as "no injuries".
 */

export const NEWS_SOURCES = {
  epl: { label: 'The Fishy', urls: ['https://thefishy.co.uk/football-injuries.php?table=1'], read: readFishy },
  championship: { label: 'The Fishy', urls: ['https://thefishy.co.uk/football-injuries.php?table=2'], read: readFishy },
  leagueone: { label: 'The Fishy', urls: ['https://thefishy.co.uk/football-injuries.php?table=3'], read: readFishy },
  laliga: {
    label: 'FútbolFantasy',
    urls: ['https://www.futbolfantasy.com/laliga/lesionados', 'https://www.futbolfantasy.com/laliga/sancionados'],
    read: readFutbolFantasy,
  },
  seriea: {
    label: 'Fantacalcio',
    urls: ['https://www.fantacalcio.it/indisponibili-serie-a'],
    read: readFantacalcio,
  },
};

// SportyBet labels carry the country. A bare name is one of the app's own
// tracked leagues, which are these.
const LEAGUE_PATTERNS = [
  [/^(england · )?premier league$/i, 'epl'],
  [/^(england · )?championship$/i, 'championship'],
  [/^england · league one$/i, 'leagueone'],
  [/^(spain · )?la ?liga$/i, 'laliga'],
  [/^(italy · )?serie a$/i, 'seriea'],
];

/** The source for a SportyBet "Country · Competition" label, or null. */
export function newsLeague(label) {
  const text = String(label || '').trim();
  return LEAGUE_PATTERNS.find(([pattern]) => pattern.test(text))?.[1] || null;
}

/* ------------------------------------------------------------- reading */

const ENTITIES = { amp: '&', quot: '"', apos: "'", nbsp: ' ', eacute: 'é', agrave: 'à', egrave: 'è', ograve: 'ò' };
const text = (html) =>
  String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&(\w+);/g, (whole, name) => ENTITIES[name] ?? whole)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);

/** Blocks of a page, each starting at a match of `pattern`. */
function blocks(html, pattern) {
  const starts = [...html.matchAll(pattern)].map((match) => match.index);
  return starts.map((start, index) => html.slice(start, starts[index + 1] ?? html.length));
}

function add(teams, team, players) {
  if (!team) return;
  const held = teams.get(team) || [];
  for (const player of players) {
    if (player.name && !held.some((row) => row.name === player.name)) held.push(player);
  }
  teams.set(team, held);
}

/** England: one table, a heading row per club, then its players. */
export function readFishy([html]) {
  const teams = new Map();
  const rows = [];
  for (const block of blocks(html, /<tr class=['"]success['"]>/g)) {
    const team = text(block.match(/<th[^>]*>([\s\S]*?)<\/th>/)?.[1]);
    for (const row of block.matchAll(/<tr>\s*<td>([\s\S]*?)<\/td>\s*<td>([\s\S]*?)<\/td>\s*<td>([\s\S]*?)<\/td>/g)) {
      const minutes = Number((text(row[3]).match(/([\d,]+) mins/)?.[1] || '0').replace(/,/g, ''));
      const reason = text(row[2]);
      rows.push({
        team,
        player: {
          name: text(row[1]),
          status: /suspen|(red|yellow) card|ban\b/i.test(reason)
            ? 'suspended'
            : /doubt|knock/i.test(reason)
              ? 'doubt'
              : 'out',
          reason: /^inactive$/i.test(reason) ? 'Not available' : reason,
          minutes,
        },
      });
    }
    add(teams, team, []);
  }
  // A regular has played at least half as much as the busiest absentee.
  const busiest = Math.max(0, ...rows.map((row) => row.player.minutes));
  for (const { team, player } of rows) {
    add(teams, team, [{ ...player, regular: busiest > 0 && player.minutes >= busiest / 2 }]);
  }
  return teams;
}

/** Spain: a section per club; each player has a chance of playing. */
export function readFutbolFantasy([injured, suspended]) {
  const teams = new Map();
  const read = (html, toPlayer) => {
    for (const section of blocks(html, /<section class="mod (?:lesionados|sancionados)/g)) {
      const team = text(section.match(/v3-widget-header__label">([\s\S]*?)<\/span>/)?.[1]);
      const players = blocks(section, /<div class="elemento (?:lesionado|sancionado)\b/g).map((block) =>
        toPlayer(block, text(block.match(/class="jugador[^"]*"[^>]*>([\s\S]*?)<\/a>/)?.[1])),
      );
      add(teams, team, players.filter(Boolean));
    }
  };
  read(suspended, (block, name) => ({ name, status: 'suspended', reason: 'Suspended' }));
  read(injured, (block, name) => {
    const chance = Number(block.match(/class="prob-\d+[^"]*">(\d+)%/)?.[1] ?? 0);
    if (chance >= 80) return null;
    return { name, status: chance >= 40 ? 'doubt' : 'out', reason: chance ? `${chance}% to play` : 'Injured' };
  });
  return teams;
}

/** Italy: a card per club with injured, suspended and one-booking-away lists. */
export function readFantacalcio([html]) {
  const teams = new Map();
  for (const card of blocks(html, /<div id="team-\d+" class="card team-card"/g)) {
    const team = text(card.match(/class="team-name">([\s\S]*?)<\/span>/)?.[1]);
    // The lists follow their own headings, in this order.
    const suspendedAt = card.indexOf('Squalificati');
    const warnedAt = card.indexOf('Diffidati');
    if (suspendedAt < 0 || warnedAt < suspendedAt) continue;
    const names = (part) =>
      [...part.matchAll(/class="item-name">([\s\S]*?)<\/strong>/g)].map((match) => text(match[1])).filter(Boolean);
    add(teams, team, [
      ...names(card.slice(suspendedAt, warnedAt)).map((name) => ({ name, status: 'suspended', reason: 'Suspended' })),
      ...names(card.slice(0, suspendedAt)).map((name) => ({ name, status: 'out', reason: 'Injured' })),
    ]);
  }
  return teams;
}

/* ------------------------------------------------------------ matching */

const WORDS = {
  utd: 'united',
  man: 'manchester',
  wolves: 'wolverhampton',
  spurs: 'tottenham',
  nottm: 'nottingham',
  qpr: 'queens park rangers',
  mk: 'milton keynes',
};
const FILLER = new Set([
  'fc',
  'afc',
  'cf',
  'cd',
  'ud',
  'rc',
  'rcd',
  'sd',
  'ca',
  'ac',
  'as',
  'us',
  'ssc',
  'de',
  'club',
  'and',
]);

const words = (name) =>
  String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .flatMap((word) => (WORDS[word] || word).split(' '))
    .filter((word) => word && !FILLER.has(word));

/** How well two club names agree: every word of the shorter one must be found. */
function agreement(a, b) {
  const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length);
  if (!short.length) return 0;
  let score = 0;
  for (const word of short) {
    if (long.includes(word)) score += 1;
    else if (
      word.length > 2 &&
      long.some((other) => other.startsWith(word) || (other.length > 2 && word.startsWith(other)))
    )
      score += 0.5;
    else return 0;
  }
  return score / short.length;
}

/** The source's name for a club. Null when none fits, or two fit equally. */
export function findClub(names, wanted) {
  const ranked = [...names]
    .map((name) => ({ name, score: agreement(name, wanted) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score);
  return ranked.length && ranked[0].score !== ranked[1]?.score ? ranked[0].name : null;
}

/* ------------------------------------------------------------- service */

/** Fewer clubs than this and the page did not read as it should. */
const MIN_CLUBS = 8;

/**
 * fetchText(url) resolves to a page's HTML. cache is { get(key), set(key,
 * value, failed) }, either of which may be async, and decides how long a page
 * is kept. A page is asked for once however many picks need it.
 */
export function createTeamNews({ fetchText, cache, onError = () => {} }) {
  const reading = new Map();

  async function load(key) {
    const held = await cache.get(key);
    if (held) return { ...held, teams: new Map(held.teams) };
    const source = NEWS_SOURCES[key];
    const result = { source: source.label, url: source.urls[0], teams: [], failed: false };
    try {
      const teams = source.read(await Promise.all(source.urls.map(fetchText)));
      if (teams.size < MIN_CLUBS) throw new Error(`only ${teams.size} clubs read`);
      result.teams = [...teams];
    } catch (error) {
      onError(`Team news for ${key} could not be read:`, error);
      result.failed = true;
    }
    await cache.set(key, result, result.failed);
    return { ...result, teams: new Map(result.teams) };
  }

  function league(key) {
    if (!reading.has(key))
      reading.set(
        key,
        load(key).finally(() => reading.delete(key)),
      );
    return reading.get(key);
  }

  return {
    /** News for one match: { checked, source, home, away }. */
    async forMatch({ home, away, league: label }) {
      const key = newsLeague(label);
      if (!key) return { checked: false, reason: 'No team news source covers this competition.' };
      const page = await league(key);
      if (page.failed) return { checked: false, reason: `${page.source} could not be read just now.` };
      const side = (name) => page.teams.get(findClub(page.teams.keys(), name)) || [];
      return { checked: true, source: page.source, url: page.url, home: side(home), away: side(away) };
    },
  };
}

/* --------------------------------------------------------- using it */

/** Absences that count against a side: regulars where minutes are known. */
export const NEWS_LIMITS = { regularsOut: 3, playersOut: 6 };

const missing = (players) => players.filter((player) => player.status !== 'doubt');

/** Is this side short enough of players to leave its picks alone? */
export function isDepleted(players = []) {
  const absent = missing(players);
  const known = absent.some((player) => player.regular !== undefined);
  return known
    ? absent.filter((player) => player.regular).length >= NEWS_LIMITS.regularsOut
    : absent.length >= NEWS_LIMITS.playersOut;
}

/** The side a SportyBet pick needs to do well: 'home', 'away' or null. */
export function backedSide({ marketId, outcomeId } = {}) {
  const sides = {
    1: { 1: 'home', 3: 'away' },
    10: { 9: 'home', 11: 'away' },
    11: { 4: 'home', 5: 'away' },
    16: { 1714: 'home', 1715: 'away' },
    19: { 12: 'home' },
    20: { 12: 'away' },
    33: { 74: 'home' },
    34: { 74: 'away' },
  };
  return sides[String(marketId)]?.[String(outcomeId)] || null;
}

/** News as a pick shows it, with a warning when it goes against the pick. */
export function newsForPick(selection, news) {
  if (!news?.checked) return { checked: false, reason: news?.reason || 'Team news was not read.' };
  const side = backedSide(selection);
  const against = Boolean(side && isDepleted(news[side]));
  const list = (players) =>
    players
      .slice(0, 12)
      .map(({ name, status, reason, regular }) => ({ name, status, reason, regular: Boolean(regular) }));
  return {
    checked: true,
    source: news.source,
    url: news.url,
    home: list(news.home),
    away: list(news.away),
    missing: { home: missing(news.home).length, away: missing(news.away).length },
    against,
  };
}
