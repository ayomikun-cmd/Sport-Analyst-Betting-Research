/* Sport Analyst — what is kept about open slips, and what counts as a change */

export const MAX_SLIPS = 12;
/** A price has to move this much to be worth saying. */
export const PRICE_MOVE = 0.1;

const CODE = /^[A-Z0-9-]{4,24}$/;

/** Saved slips, with anything unreadable dropped. */
export function storedSlips(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value
    .filter((row) => row && CODE.test(row.code) && !seen.has(row.code) && seen.add(row.code))
    .slice(0, MAX_SLIPS)
    .map((row) => ({
      code: row.code,
      added: row.added || null,
      legs: row.legs && typeof row.legs === 'object' ? row.legs : null,
      told: Array.isArray(row.told) ? row.told.map(String) : [],
    }));
}

const absent = (news) =>
  news?.checked
    ? [...(news.home || []), ...(news.away || [])]
        .filter((player) => player.status !== 'doubt')
        .map((player) => player.name)
    : null;

/** What a slip looked like when it was saved, to compare later checks with. */
export function slipSnapshot(slip) {
  return Object.fromEntries(
    slip.legs.map((leg) => [
      leg.eventId,
      { price: leg.price, open: leg.open, absent: absent(leg.news), against: Boolean(leg.news?.against) },
    ]),
  );
}

/** Fills in what could not be read when the slip was saved, so news that was
 * simply missing then is not reported as new. */
export function filledSnapshot(before, slip) {
  const now = slipSnapshot(slip);
  return Object.fromEntries(
    Object.entries(before).map(([eventId, saved]) => {
      const read = now[eventId];
      return [
        eventId,
        saved.absent || !read?.absent ? saved : { ...saved, absent: read.absent, against: read.against },
      ];
    }),
  );
}

/** Changes on matches that have not started. Each has a stable id, so the same
 * change is announced once. */
export function slipChanges(before, slip) {
  const changes = [];
  for (const leg of slip.legs) {
    const saved = before?.[leg.eventId];
    if (!saved || leg.started) continue;
    if (!leg.open && saved.open) {
      changes.push({ id: `${leg.eventId}:closed`, text: `${leg.event}: SportyBet has closed this pick.` });
      continue;
    }
    if (leg.open && saved.price > 1 && leg.price > 1 && Math.abs(leg.price / saved.price - 1) >= PRICE_MOVE) {
      const longer = leg.price > saved.price;
      changes.push({
        id: `${leg.eventId}:${longer ? 'longer' : 'shorter'}`,
        text: `${leg.event}: odds went from ${saved.price.toFixed(2)} to ${leg.price.toFixed(2)}, so SportyBet now thinks this pick is ${longer ? 'less' : 'more'} likely.`,
      });
    }
    const now = absent(leg.news);
    if (leg.news?.against && !saved.against) {
      changes.push({
        id: `${leg.eventId}:short`,
        text: `${leg.event}: the side you need is now missing several regulars.`,
      });
    } else if (now && saved.absent) {
      const fresh = now.filter((name) => !saved.absent.includes(name));
      if (fresh.length) {
        changes.push({
          id: `${leg.eventId}:out:${[...fresh].sort().join(',')}`,
          text: `${leg.event}: newly out: ${fresh.slice(0, 3).join(', ')}${fresh.length > 3 ? ` and ${fresh.length - 3} more` : ''}.`,
        });
      }
    }
  }
  return changes;
}

/** "Arsenal: Saka, Rice +2; Chelsea: Palmer": who is missing, side by side. */
export function newsNames(news, event = '') {
  const [homeName = 'Home', awayName = 'Away'] = String(event).split(' vs ').filter(Boolean);
  const side = (players = []) => {
    const names = players
      .slice(0, 3)
      .map((player) => (player.status === 'doubt' ? `${player.name} (doubt)` : player.name));
    return `${names.join(', ')}${players.length > 3 ? ` +${players.length - 3}` : ''}`;
  };
  if (!news?.checked || !(news.home?.length || news.away?.length)) return '';
  return [
    [homeName, side(news.home)],
    [awayName, side(news.away)],
  ]
    .filter(([, names]) => names)
    .map(([team, names]) => `${team}: ${names}`)
    .join('; ');
}

/** Money staked since Monday, from the bets marked as placed. */
export function spentThisWeek(records, now = new Date()) {
  const monday = new Date(now);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return records
    .filter((row) => Date.parse(row.date) >= monday.getTime() && Date.parse(row.date) <= now.getTime())
    .reduce((total, row) => total + row.stake, 0);
}

/** Start and end day (Lagos time) for the planner's "When" choice. */
export function dayWindow(choice, now = Date.now()) {
  const day = (offset) => new Date(now + 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
  if (choice === 'today') return { startDay: day(0), endDay: day(0) };
  if (choice === 'tomorrow') return { startDay: day(1), endDay: day(1) };
  if (choice === '3') return { startDay: day(0), endDay: day(2) };
  return { startDay: day(0), endDay: day(6) };
}
