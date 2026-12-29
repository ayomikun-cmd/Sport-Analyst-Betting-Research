/**
 * Finds another bookmaker's pick on SportyBet.
 *
 * Bookmakers name the same bet differently ("Goal/No Goal: GG" is "GG/NG: Yes")
 * and give different bets the same short label ("Over 3.5" can be goals, cards
 * or corners). So a pick is only carried when its market is one listed here,
 * for the same part of the match and the same line. Anything else is left out
 * with a reason: a missing pick can be added by hand, a wrong one loses money.
 */

const words = (value) =>
  String(value ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' + ')
    .replace(/[^a-z0-9+.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const HALF_FULL = /^(half ?time full ?time|ht ft)$/;
const FIRST = /\b(1st half|first half|1st h|1h|ht|half ?time)\b/;
const SECOND = /\b(2nd half|second half|2nd h|2h)\b/;

/** A market's name with the part of the match, the line and filler taken off. */
const FAMILIES = [
  ['result', /^(1x2|1 x 2|match result|result|match winner|winner|3 way|to win|moneyline)$/],
  ['doubleChance', /^(double chance|dc)$/],
  ['drawNoBet', /^(draw no bet|dnb)$/],
  [
    'goals',
    /^(over under|o u|ou|total|totals|total goals|goals|goals over under|over under goals|total goals over under)$/,
  ],
  ['btts', /^(goal no ?goal|gg ng|both teams to score|btts|both teams score)$/],
  ['oddEven', /^(odd even|total odd even)$/],
  ['homeGoals', /^home( team)? (over under|total|total goals|goals|goals over under)$/],
  ['awayGoals', /^away( team)? (over under|total|total goals|goals|goals over under)$/],
  ['teamGoals', /^home away over under$/],
  ['handicap', /^asian handicap$/],
  ['corners', /^(total )?corners?( over under)?$/],
  ['cards', /^(total )?(cards|bookings)( over under)?$/],
  ['multigoal', /^multi ?goals?$/],
  ['resultGoals', /^(1x2|match result|result) \+ (over under|total goals|goals|total)$/],
  ['resultBtts', /^(1x2|match result|result) \+ (goal no ?goal|gg ng|both teams to score|btts)$/],
  ['chanceGoals', /^(double chance|dc) \+ (over under|total goals|goals|total)$/],
  ['chanceBtts', /^(double chance|dc) \+ (goal no ?goal|gg ng|both teams to score|btts)$/],
  ['goalsBtts', /^(over under|total goals|goals|total) \+ (goal no ?goal|gg ng|both teams to score|btts)$/],
  ['goalsBtts', /^(goal no ?goal|gg ng|both teams to score|btts) \+ (over under|total goals|goals|total)$/],
];

/** SportyBet's market ids for full time, first half and second half. */
const MARKET_IDS = {
  result: ['1', '60', '83'],
  doubleChance: ['10', '63', '85'],
  drawNoBet: ['11', '64', '86'],
  goals: ['18', '68', '90'],
  btts: ['29', '75', '95'],
  homeGoals: ['19', '69', '91'],
  awayGoals: ['20', '70', '92'],
  handicap: ['16', '66', '88'],
  corners: ['166', '177'],
  cards: ['139', '152'],
  oddEven: ['26'],
  multigoal: ['548'],
  halfFull: ['47'],
  resultGoals: ['37'],
  resultBtts: ['35'],
  chanceGoals: ['547'],
  chanceBtts: ['546'],
  goalsBtts: ['36'],
};
/** Every SportyBet market a converted pick can land on. */
export const PICK_MARKETS = new Set(Object.values(MARKET_IDS).flat());
const WITH_LINE = new Set([
  'goals',
  'homeGoals',
  'awayGoals',
  'handicap',
  'corners',
  'cards',
  'resultGoals',
  'chanceGoals',
  'goalsBtts',
]);

/** { family, period } for a market name, or null when it is not one we know. */
export function marketKind(name, { home, away } = {}) {
  let text = ` ${words(name)} `;
  for (const [team, label] of [
    [home, 'home'],
    [away, 'away'],
  ]) {
    const team_ = words(team);
    if (team_.length > 2) text = text.replace(` ${team_} `, ` ${label} `);
  }
  text = text.trim();
  if (HALF_FULL.test(text)) return { family: 'halfFull', period: 0 };
  const period = FIRST.test(text) ? 1 : SECOND.test(text) ? 2 : 0;
  text = text
    .replace(FIRST, ' ')
    .replace(SECOND, ' ')
    .replace(/\b(full ?time|ft|regular time|90 minutes|90 min)\b/g, ' ')
    .replace(/(^|\s)[+-]?\d+\.\d+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const family = FAMILIES.find(([, pattern]) => pattern.test(text))?.[0];
  return family ? { family, period } : null;
}

function sideOf(text, { home, away }) {
  const value = words(text)
    .replace(/\b(to win|win|team)\b/g, ' ')
    .trim();
  if (!value) return null;
  if (value === '1' || value === 'home' || value === words(home)) return 'home';
  if (value === '2' || value === 'away' || value === words(away)) return 'away';
  if (value === 'x' || value === 'draw') return 'draw';
  return null;
}

function chanceOf(text, teams) {
  const value = words(text).replace(/ /g, '');
  if (value === '1x' || value === 'x1') return 'home/draw';
  if (value === '12' || value === '21') return 'home/away';
  if (value === 'x2' || value === '2x') return 'draw/away';
  const sides = String(text)
    .split(/\s+or\s+|\//i)
    .map((part) => sideOf(part, teams));
  if (sides.length !== 2 || sides.includes(null)) return null;
  return ['home', 'draw', 'away'].filter((side) => sides.includes(side)).join('/');
}

const overOf = (text) => words(text).match(/\b(over|under)\b/)?.[1] || null;
function scoredOf(text) {
  const value = words(text);
  if (/^(gg|yes|goal|goal goal)$/.test(value)) return 'yes';
  return /^(ng|no|no ?goal)$/.test(value) ? 'no' : null;
}

/** The outcome a pick names, written the way outcomeLabel writes SportyBet's. */
function wantedOutcome(family, selection, leg) {
  const text = String(selection || '').trim();
  const parts = text.split(/\s*(?:\+|&)\s*|\s+and\s+/i);
  switch (family) {
    case 'result':
    case 'drawNoBet':
    case 'handicap':
      return sideOf(text.replace(/\(?[+-]?\d+\.\d+\)?/g, ' '), leg);
    case 'doubleChance':
      return chanceOf(text, leg);
    case 'goals':
    case 'homeGoals':
    case 'awayGoals':
    case 'corners':
    case 'cards':
      return overOf(text);
    case 'btts':
      return scoredOf(text);
    case 'oddEven':
      return words(text).match(/^(odd|even)$/)?.[1] || null;
    case 'multigoal':
      return text.match(/(\d+)\s*-\s*(\d+)/)?.[0].replace(/\s/g, '') || null;
    case 'halfFull': {
      const sides = text.split('/').map((part) => sideOf(part, leg));
      return sides.length === 2 && !sides.includes(null) ? sides.join('/') : null;
    }
    default: {
      if (parts.length !== 2) return null;
      const read = {
        resultGoals: [(part) => sideOf(part, leg), overOf],
        resultBtts: [(part) => sideOf(part, leg), scoredOf],
        chanceGoals: [(part) => chanceOf(part, leg), overOf],
        chanceBtts: [(part) => chanceOf(part, leg), scoredOf],
        goalsBtts: [overOf, scoredOf],
      }[family];
      // "GG + Over" and "Over + GG" are the same bet.
      const ordered = family === 'goalsBtts' && !overOf(parts[0]) ? [parts[1], parts[0]] : parts;
      const found = read.map((reader, index) => reader(ordered[index]));
      return found.includes(null) ? null : found.join('+');
    }
  }
}

/** SportyBet's outcome in the same form: "Home/Draw & Over 2.5" → "home/draw+over". */
function outcomeLabel(family, desc) {
  const text = String(desc || '').toLowerCase();
  if (family === 'multigoal') return text.replace(/\s/g, '');
  return text
    .replace(/\([^)]*\)/g, '')
    .replace(/\d+(\.\d+)?/g, '')
    .replace(/\s+or\s+/g, '/')
    .replace(/&/g, '+')
    .replace(/\s/g, '');
}

/** The goals, cards or corners line, from wherever the bookmaker wrote it. */
function lineOf(leg, family) {
  if (!WITH_LINE.has(family)) return null;
  const signed = /([+-]?\d+(?:\.\d+)?)/;
  const written = String(leg.selection || '').match(/[+-]?\d+\.\d+/)?.[0];
  const value =
    written !== undefined
      ? Number(written)
      : Number.isFinite(leg.line)
        ? leg.line
        : Number(
            String(leg.market || '').match(/[+-]?\d+\.\d+/)?.[0] ?? String(leg.selection || '').match(signed)?.[1],
          );
  return Number.isFinite(value) ? value : null;
}

/**
 * leg: { market, selection, line, home, away }. Returns { market, outcome } from
 * SportyBet's market tree, or { reason } saying why the pick is not carried.
 */
export function matchPick(leg, tree) {
  let kind = marketKind(leg.market, leg);
  const named = `${leg.market || 'No market name'}: ${leg.selection || 'no pick'}`;
  if (!kind) return { reason: `"${named}" is not a bet this site can match safely, so add it by hand.` };
  let { selection } = leg;
  if (kind.family === 'teamGoals') {
    const side = words(selection).match(/^(home|away)\b/)?.[1];
    if (!side) return { reason: `It is not clear which team "${named}" is about.` };
    kind = { ...kind, family: `${side}Goals` };
    selection = String(selection).replace(/^\s*(home|away)\s*/i, '');
  }
  const wanted = wantedOutcome(kind.family, selection, leg);
  if (!wanted) return { reason: `The pick in "${named}" could not be read, so add it by hand.` };
  let line = lineOf({ ...leg, selection }, kind.family);
  if (WITH_LINE.has(kind.family) && line === null) return { reason: `"${named}" has no line, such as 2.5.` };
  // SportyBet writes a handicap from the home side.
  if (kind.family === 'handicap' && wanted === 'away' && /[+-]\d/.test(String(selection))) line = -line;

  const id = MARKET_IDS[kind.family][kind.period];
  // Not a bet SportyBet has for that half. "1st Half: Double Chance + GG" is
  // not "Double Chance + 1st Half GG", so nothing near it is tried.
  if (!id) return { reason: null };
  const known = tree.filter((row) => row.id === id);
  const candidates = known.length
    ? known
    : tree.filter((row) => {
        const other = marketKind(row.desc, leg);
        return other?.family === kind.family && other.period === kind.period;
      });
  for (const market of candidates) {
    if (line !== null && (kind.family === 'handicap' ? market.hcp : market.total) !== line) continue;
    const outcome = market.outcomes.find((row) => outcomeLabel(kind.family, row.desc) === wanted);
    if (outcome) return { market, outcome };
  }
  return { reason: null };
}

/**
 * Whether two prices can be for the same bet. Bookmakers differ by a little; a
 * big gap means the pick or its line was read or matched wrongly.
 */
export function pricesAgree(theirs, ours) {
  if (!(theirs > 1) || !(ours > 1)) return true;
  const ratio = Math.max(theirs, ours) / Math.min(theirs, ours);
  return Math.abs(1 / theirs - 1 / ours) <= 0.12 && ratio <= 2;
}

/* ------------------------------------------------- reading a slip picture */

/* One short line a pick, not JSON: Groq's free plan allows 1,000 tokens of answer
 * a minute, and JSON spends most of them on repeating the field names. */
export const PICKS_PROMPT = `This is part of a screenshot of a sports betting slip. Copy every complete selection on it, exactly as printed. Do not guess, translate or correct anything. Skip a selection cut off at the top or bottom edge.
Reply with one line per selection and nothing else, in this form:
first team | second team | DD/MM HH:MM | name of the bet with its line | what was chosen with its line | odds
Write - for anything not printed. If the slip prints its Total Odds or how many selections it has, add a last line:
TOTAL | total odds or - | number of selections or -
If the picture shows no betting slip, reply NONE.`;

const MAX_PICTURE_PICKS = 30;
const number = (value) => {
  const read = Number(String(value ?? '').replace(/,/g, ''));
  return Number.isFinite(read) && read > 0 ? read : null;
};

/** "29/12 20:45" in Lagos time. Slips leave the year out. */
export function pictureKickoff(text, now = Date.now()) {
  const match = String(text || '').match(/^\s*(\d{1,2})[/.-](\d{1,2})(?:[/.-]\d{2,4})?[ ,]+(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const [day, month, hour, minute] = match.slice(1).map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const year = new Date(now).getUTCFullYear();
  const at = (value) => Date.UTC(value, month - 1, day, hour - 1, minute);
  // Closest to now, so a January game seen in December is next year's.
  const best = [year - 1, year, year + 1].map(at).sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
  return new Date(best).toISOString();
}

/** The picks in a model's reply. Only short plain text and numbers get through,
 * whatever the picture or the model says. */
export function readPicksReply(reply, now = Date.now()) {
  const text = String(reply || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const rows = text
    .split('\n')
    .map((line) => line.replace(/^[\s`|*-]+(?=[^\s|])|[\s`|]+$/g, '').split(/\s*\|\s*/))
    .filter((cells) => cells.length >= 3)
    // Now and then both teams come back in one cell, as slips print them.
    .map((cells) => {
      const teams = cells.length === 5 ? cells[0].split(/\s+(?:-|–|vs?\.?)\s+/i) : [];
      return teams.length === 2 ? [...teams, ...cells.slice(1)] : cells;
    });
  if (!rows.length && !/\bNONE\b/i.test(text)) throw new Error('The picture reader sent no answer');
  const printed = (value, length = 80) => {
    const cell = String(value ?? '').trim();
    return cell === '-' ? '' : cell.slice(0, length);
  };
  const isTotal = (cells) => /^total$/i.test(cells[0]);
  const legs = rows
    // An answer cut short by its limit ends in half a line, which is dropped.
    .filter((cells) => !isTotal(cells) && cells.length === 6)
    .slice(0, MAX_PICTURE_PICKS)
    .map(([home, away, date, market, pick, odds]) => ({
      home: printed(home, 60),
      away: printed(away, 60),
      kickoff: pictureKickoff(date, now),
      market: printed(market),
      selection: printed(pick),
      odds: number(odds),
    }))
    .filter((leg) => leg.home && leg.away && leg.selection);
  const last = rows.find(isTotal) || [];
  return { legs, total: number(last[1]), count: number(last[2]) };
}

/** Picks sent back for conversion, cleaned again: they come from the browser. */
export function pictureLegs(rows) {
  const seen = new Set();
  return (Array.isArray(rows) ? rows : [])
    .slice(0, 60)
    .map((row) => {
      const text = (value, length) =>
        String(value ?? '')
          .trim()
          .slice(0, length);
      const home = text(row?.home, 60);
      const away = text(row?.away, 60);
      const kickoff = Date.parse(row?.kickoff || '');
      return {
        book: 'Picture',
        eventId: '',
        event: `${home} vs ${away}`,
        home,
        away,
        league: null,
        kickoff: Number.isFinite(kickoff) ? new Date(kickoff).toISOString() : null,
        market: text(row?.market, 80) || null,
        selection: text(row?.selection, 80) || null,
        odds: number(row?.odds),
        line: null,
        sportId: null,
        sourceSelection: null,
      };
    })
    .filter((leg) => {
      const key = [leg.home, leg.away, leg.market, leg.selection].map(words).join('|');
      return leg.home && leg.away && leg.selection && !seen.has(key) && seen.add(key);
    });
}
