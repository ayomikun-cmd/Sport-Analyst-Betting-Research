/* "Three goals in a row: No".
 *
 * Rules for choosing games on SportyBet's streak market, taken from the way
 * the slips are played and checked against 2026-27 results (the numbers are in
 * docs/research/betting-notes.md). They only change which games are chosen and
 * in what order. The chance shown on a pick is always the book's own.
 */

export const STREAK_LIMITS = {
  // Points added to or taken from a game's chance when games are ranked.
  smallClubs: 4,
  quietBigClub: 4,
  freeScoringBigClub: -6,
  // A big club at or under this many goals a game is struggling to score.
  quietGoals: 1.2,
  freeScoringGoals: 2.2,
  // Form is one lookup per game, so only this many games are read.
  formLookups: 24,
  // Rough settled sample before a rule is judged on the track record.
  ruleMinRows: 30,
};

/** The three research rules, by the name kept on each settled streak leg. */
export const STREAK_RULES = [
  { key: 'small-clubs', label: 'Small clubs in Spain or Italy', defaultPoints: 4 },
  { key: 'quiet-big-club', label: 'Quiet big club', defaultPoints: 4 },
  { key: 'free-scoring-big-club', label: 'Free-scoring big club', defaultPoints: -6 },
];

/** Rule points after the track record has its say: a rule that clearly did
 * worse than the games without it is switched off (0 points). */
export function streakRulePoints(rows = []) {
  const points = Object.fromEntries(STREAK_RULES.map((rule) => [rule.key, rule.defaultPoints]));
  for (const row of rows) {
    if (!Object.hasOwn(points, row?.rule)) continue;
    const withRows = row.with;
    const without = row.without;
    if (!withRows || !without || withRows.legs < STREAK_LIMITS.ruleMinRows || without.legs < STREAK_LIMITS.ruleMinRows)
      continue;
    const worseBrier = withRows.brier !== null && without.brier !== null && withRows.brier > without.brier;
    const worseHit = withRows.hitRate !== null && without.hitRate !== null && withRows.hitRate < without.hitRate;
    const worseRoi =
      withRows.roiPerLeg !== null && without.roiPerLeg !== null && withRows.roiPerLeg < without.roiPerLeg;
    if (worseBrier && worseHit && worseRoi) points[row.rule] = 0;
  }
  return points;
}

/** Clubs that dominate the ball and tend to open the game up. */
const BIG_CLUBS = [
  /^(manchester|man) (city|utd|united)\b/,
  /^(arsenal|liverpool|chelsea|tottenham)( fc| hotspur)?$/,
  /^(real madrid|(fc )?barcelona|atl[eé]tico( de)? madrid)( cf| fc)?$/,
  /^(inter( milano?)?|internazionale|(ac )?milan|juventus( turin)?|(ssc )?napoli|(as )?roma|atalanta( bc| bergamo)?)( fc)?$/,
  /^((fc )?bayern( munich| m[uü]nchen)?|(borussia )?dortmund|(bayer (04 )?)?leverkusen|(rb )?leipzig)$/,
  /^(paris saint[- ]germain|paris sg|psg)( fc)?$/,
  /^((sl )?benfica|sporting( cp| lisbon)?|(fc )?porto|(afc )?ajax( amsterdam)?|psv( eindhoven)?|celtic|rangers)( fc)?$/,
];

/** Leagues where two smaller clubs meeting rarely produce a three-goal run. */
const TIGHT_LEAGUES = /\b(la ?liga|serie a)\b/i;
const TIGHT_COUNTRIES = /\b(spain|italy)\b/i;
const NOT_FIRST_TEAMS = /\b(women|femen\w+|femmin\w+|u-?\d{2}|youth|primavera|la ?liga 2)\b/i;

const clean = (name) =>
  String(name || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

export const isBigClub = (name) => BIG_CLUBS.some((pattern) => pattern.test(clean(name)));

const bigSides = (event) => ['home', 'away'].filter((side) => isBigClub(event?.[side]?.name));

/** Two big clubs both go for goals, so the streak is live either way. */
export const isOpenBigMatch = (event) => bigSides(event).length === 2;

export function isSmallClubMatch(event) {
  const label = String(event?.leagueLabel || '');
  if (!TIGHT_LEAGUES.test(label) || NOT_FIRST_TEAMS.test(label)) return false;
  // Brazil and Ecuador have a Serie A too. A label with no country is accepted.
  if (/[·:/-]/.test(label) && !TIGHT_COUNTRIES.test(label)) return false;
  return bigSides(event).length === 0;
}

/** The one big club in the game, whose form decides how the game is ranked. */
export const formSide = (event) => (bigSides(event).length === 1 ? bigSides(event)[0] : null);

function goalsPerGame(results) {
  const goals = (results || [])
    .map((row) => {
      const [scored] = String(row?.score || '').split('-');
      return scored === '' ? NaN : Number(scored);
    })
    .filter(Number.isFinite);
  return goals.length >= 3 ? goals.reduce((sum, value) => sum + value, 0) / goals.length : null;
}

/** How a game is ranked for "No": points to add, and the reason in words. */
export function streakRead(event, context = null) {
  if (isSmallClubMatch(event)) {
    return {
      points: STREAK_LIMITS.smallClubs,
      rule: 'small-clubs',
      goals: null,
      note: 'Two smaller clubs in Spain or Italy: 3 in a row is less common in these games.',
    };
  }
  const side = formSide(event);
  const average = side ? goalsPerGame(context?.form?.[side]?.results) : null;
  if (average === null) return { points: 0, rule: null, goals: null, note: null };
  const form = `${event[side].name} average ${average.toFixed(1)} goals in recent games`;
  if (average <= STREAK_LIMITS.quietGoals) {
    return {
      points: STREAK_LIMITS.quietBigClub,
      rule: 'quiet-big-club',
      goals: average,
      note: `${form}: a big club struggling to score.`,
    };
  }
  if (average >= STREAK_LIMITS.freeScoringGoals) {
    return {
      points: STREAK_LIMITS.freeScoringBigClub,
      rule: 'free-scoring-big-club',
      goals: average,
      note: `${form}, so a run of 3 is a real risk.`,
    };
  }
  return { points: 0, rule: null, goals: average, note: null };
}

/* ------------------------------------------------------ settling a streak */

/** SportyBet's streak markets: which side has to score three in a row. */
const STREAK_SIDES = { 60020: ['H', 'A'], 60021: ['H'], 60022: ['A'] };

export const isStreakMarket = (marketId) => Object.hasOwn(STREAK_SIDES, String(marketId));

/** Did one side score three in a row? Null when only the goal order can tell. */
function sideRun(side, score) {
  const own = side === 'H' ? score.home : score.away;
  const other = side === 'H' ? score.away : score.home;
  if (own < 3) return false;
  // The other side's goals split this side's goals into at most other + 1
  // runs, so past two a run a three is certain whatever the order was.
  if (own > 2 * (other + 1)) return true;
  const order = String(score.goals || '');
  const count = (letter) => order.split(letter).length - 1;
  if (count('H') !== score.home || count('A') !== score.away) return null;
  return order.includes(side.repeat(3));
}

/**
 * Whether the run in a streak market happened, from a 90-minute score and,
 * when it is needed, the goal order as letters ("HHA" is home, home, away).
 * An order that does not add up to the score is ignored.
 */
export function streakHappened(marketId, score) {
  const sides = STREAK_SIDES[String(marketId)];
  if (!sides) return null;
  const runs = sides.map((side) => sideRun(side, score));
  if (runs.includes(true)) return true;
  return runs.includes(null) ? null : false;
}

/** Goal order in regulation time from an ESPN scoreboard event. Null when the
 * goals listed do not add up to ESPN's own score. */
export function goalOrderFromEspn(event) {
  const comp = event?.competitions?.[0];
  const side = (role) => (comp?.competitors || []).find((row) => row.homeAway === role);
  const home = side('home');
  const away = side('away');
  if (!home?.team?.id || !away?.team?.id) return null;
  const letters = { [String(home.team.id)]: 'H', [String(away.team.id)]: 'A' };
  // ESPN credits an own goal to the team it counts for.
  const goals = (comp.details || []).filter((row) => row.scoringPlay && !row.shootout);
  const order = goals.map((row) => letters[String(row.team?.id)] || '?');
  const total = (letter) => order.filter((value) => value === letter).length;
  if (total('H') !== Number(home.score) || total('A') !== Number(away.score)) return null;
  // Added time at the end of 90 minutes is stamped 5400; extra time is later.
  return order.filter((_, index) => Number(goals[index].clock?.value) <= 5400).join('');
}
