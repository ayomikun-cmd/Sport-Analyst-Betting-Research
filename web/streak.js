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
};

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
      note: 'Two smaller clubs in Spain or Italy: 3 in a row is less common in these games.',
    };
  }
  const side = formSide(event);
  const average = side ? goalsPerGame(context?.form?.[side]?.results) : null;
  if (average === null) return { points: 0, note: null };
  const form = `${event[side].name} average ${average.toFixed(1)} goals in recent games`;
  if (average <= STREAK_LIMITS.quietGoals) {
    return { points: STREAK_LIMITS.quietBigClub, note: `${form}: a big club struggling to score.` };
  }
  if (average >= STREAK_LIMITS.freeScoringGoals) {
    return { points: STREAK_LIMITS.freeScoringBigClub, note: `${form}, so a run of 3 is a real risk.` };
  }
  return { points: 0, note: null };
}
