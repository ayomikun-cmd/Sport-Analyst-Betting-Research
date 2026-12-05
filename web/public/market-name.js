/**
 * One market, one bucket.
 *
 * SportyBet names the same market per team ("Paderborn Over/Under",
 * "Bayern Munich Over/Under") and appends specifiers ("Asian Handicap -3.5"),
 * so counting buckets by the raw name splits a market into singletons and no
 * record ever accumulates. This collapses a name onto its base market.
 *
 * The longest base wins, so "1st Half Result or Match Result" stays itself
 * rather than folding into "Match result".
 */
const BASE_MARKETS = [
  '1st Half Result or Match Result',
  'Halftime/Fulltime & Exact Goals',
  'Home Team to Win to Nil',
  'Away Team to Win to Nil',
  'Both Teams to Score',
  'Team to Score First',
  'Total Goals',
  'Total Corners',
  'Total Bookings',
  'Correct Score',
  'Winning Margin',
  'Double Chance',
  'Draw No Bet',
  'Clean Sheet',
  'Match result',
  'Asian Handicap',
  'Handicap',
  'Team Assists',
  'Over/Under',
  'GG/NG',
  '1X2',
  'BTTS',
  'Yes/No',
];

const BY_LENGTH = [...BASE_MARKETS].sort((a, b) => b.length - a.length);

const clean = (name) =>
  String(name ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\s*[·:]\s*[^·:]*$/, '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/\s*[-–]\s*-?\d+(\.\d+)?\s*$/, '')
    .trim();

/** The base market a raw name belongs to, in its readable form. */
export function marketLabel(market) {
  const name = clean(market);
  if (!name) return '';
  const lower = name.toLowerCase();
  for (const base of BY_LENGTH) {
    const want = base.toLowerCase();
    if (lower === want || lower.endsWith(` ${want}`)) return base;
  }
  return name;
}

/** Stable bucket key: the label, case- and spacing-insensitive. */
export function marketKey(market) {
  return marketLabel(market).toLowerCase();
}
