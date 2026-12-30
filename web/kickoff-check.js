/* The last look at a slip, about an hour before its first game.
 *
 * Slips are often made in the morning for games in the evening. By then a pick
 * can be closed, the side it needs can have lost several regulars, or the odds
 * can have moved against it. This finds those picks while there is still time to
 * use a different code.
 */

import { LESSONS } from './lessons.js';

const MINUTE = 60_000;

export const KICKOFF_LIMITS = {
  // Checks start this long before the first game, and stop this close to it.
  fromMs: 65 * MINUTE,
  toMs: 5 * MINUTE,
  tries: 3,
  // Slips watched at once, and looked at in one round.
  slips: 500,
  perRound: 2,
  keepSeconds: 4 * 24 * 3600,
};

export function isDue(starts, now, limits = KICKOFF_LIMITS) {
  const left = Date.parse(starts || '') - now;
  return left <= limits.fromMs && left >= limits.toMs;
}

/** Whether a pick's odds rose enough since it was made to be a bad sign: over
 * five seasons such picks landed about 5 points less often than expected. */
export const oddsRose = (was, now) => was > 1 && now >= was * LESSONS.oddsRose - 1e-9;

/** What is wrong with a slip now: legs as /api/slips/check returns them, and
 * the odds each match had when the slip was made, by match. */
export function slipProblems(legs, was = {}) {
  const why = (leg) => {
    if (!leg.open) return 'SportyBet has closed this pick';
    if (leg.news?.against) return 'the side it needs is missing several regulars';
    const old = Number(was?.[leg.eventId]);
    if (!oddsRose(old, leg.price)) return null;
    return `its odds rose from ${old.toFixed(2)} to ${leg.price.toFixed(2)}, and picks like that lose more often`;
  };
  return legs
    .filter((leg) => !leg.started)
    .map((leg) => ({ id: leg.eventId, event: leg.event, pick: leg.label, closed: !leg.open, why: why(leg) }))
    .filter((row) => row.why);
}

/**
 * Checks one slip and, when a pick went bad, makes a code without it.
 *
 * read(code)           → { ok, legs, retry, error }
 * replace(problems)    → { code, url, odds, legs, chance } to the same odds, or null
 * without(goodLegs)    → the same slip without the bad picks, or null
 */
export async function checkSlip({ code, firstTry = false, was = {}, read, replace = null, without }) {
  const slip = await read(code);
  if (!slip.ok) return { ok: false, retry: Boolean(slip.retry), error: slip.error || 'The slip could not be read.' };
  const problems = slipProblems(slip.legs, was);
  // SportyBet closes a pick for a minute or two while it changes the price.
  if (firstTry && problems.some((row) => row.closed)) {
    return { ok: false, retry: true, error: 'A pick is closed just now.' };
  }
  const ahead = slip.legs.filter((leg) => !leg.started);
  const result = {
    ok: true,
    games: ahead.length,
    newsChecked: ahead.filter((leg) => leg.news?.checked).length,
    problems: problems.map(({ event, pick, why }) => ({ event, pick, why })),
    repaired: null,
  };
  if (!problems.length) return result;
  const bad = new Set(problems.map((row) => row.id));
  const good = ahead.filter((leg) => !bad.has(leg.eventId));
  result.repaired =
    (replace && (await replace(problems).catch(() => null))) ||
    (good.length ? await without(good).catch(() => null) : null);
  return result;
}

/** "Man City to win closed" in one line, for an alert. */
export const problemLine = ({ event, pick, why }) => `${event} (${pick}): ${why}.`;

const PREFIX = 'sport-analyst:kickoff';
const WAITING = `${PREFIX}:waiting`;
const resultKey = (code) => `${PREFIX}:result:${code}`;
const phonesKey = (code) => `${PREFIX}:phones:${code}`;
const streakKey = (code) => `${PREFIX}:streak:${code}`;
const pricesKey = (code) => `${PREFIX}:prices:${code}`;
const remindedKey = (code) => `${PREFIX}:reminded:${code}`;

/**
 * Watches the slips people keep in My slips, with no page open. The list is one
 * set of "code|first game", so a round that finds nothing to do costs one read.
 *
 * check (code, firstTry, was) → as checkSlip returns it
 * tell  (ids, alert)     sends a phone alert, or null when those are off
 */
export function createKickoffWatch({
  store,
  check,
  tell = null,
  notify = null,
  onError = () => null,
  now = () => Date.now(),
  limits = KICKOFF_LIMITS,
}) {
  const result = (code) => store.getJson(resultKey(code));

  return {
    result,

    /** Adds slips that have not started and were not checked yet. A streak
     * slip also keeps its chance and two riskiest games for a reminder. */
    async add(slips, phone = null) {
      const waiting = new Set(await store.members(WAITING));
      for (const { code, starts, streak = null, prices = null } of slips) {
        const member = `${code}|${starts}`;
        if (!(Date.parse(starts || '') > now())) continue;
        if (!waiting.has(member)) {
          if (waiting.size >= limits.slips || (await result(code))) continue;
          await store.addMember(WAITING, member);
          waiting.add(member);
          // The odds as they were when the slip was saved.
          if (prices) await store.setJson(pricesKey(code), prices);
        }
        if (phone) await store.addMember(phonesKey(code), phone);
        if (streak) await store.setJsonEx(streakKey(code), streak, limits.keepSeconds);
      }
    },

    async tick() {
      let checked = 0;
      for (const member of await store.members(WAITING)) {
        const [code, starts] = member.split('|');
        const drop = async () => {
          await store.removeMember(WAITING, member);
          await store.remove(phonesKey(code));
          await store.remove(pricesKey(code));
        };
        if (!(Date.parse(starts) - now() >= limits.toMs)) {
          await drop();
          continue;
        }
        if (!isDue(starts, now(), limits) || checked >= limits.perRound) continue;
        // Counting the try first keeps two rounds from checking the same slip.
        const attempt = await store.incr(`${PREFIX}:try:${code}:${Math.floor(now() / (2 * MINUTE))}`, 600);
        if (attempt !== 1) continue;
        const streak = await store.getJson(streakKey(code)).catch(() => null);
        if (streak && !(await store.getJson(remindedKey(code)).catch(() => null))) {
          await store.setJsonEx(remindedKey(code), true, 7200);
          const alert = streakAlert(code, streak);
          const phones = (tell && (await store.members(phonesKey(code)))) || [];
          if (phones.length) await tell(phones, alert).catch(() => null);
          if (notify) await notify(alert).catch(() => null);
        }
        const tries = await store.incr(`${PREFIX}:tries:${code}`, 7200);
        checked += 1;
        let found;
        try {
          found = await check(code, tries === 1, await store.getJson(pricesKey(code)).catch(() => null));
        } catch (error) {
          onError('Kickoff check failed:', error);
          found = { ok: false, retry: true, error: 'The slip could not be read.' };
        }
        if (!found.ok && found.retry && tries < limits.tries) continue;
        const saved = { ...found, code, at: new Date(now()).toISOString() };
        await store.setJsonEx(resultKey(code), saved, limits.keepSeconds);
        const phones = tell && saved.problems?.length ? await store.members(phonesKey(code)) : [];
        if (phones.length) await tell(phones, slipAlert(code, saved));
        await drop();
      }
      return checked;
    },
  };
}

export function slipAlert(name, { problems, repaired }) {
  return {
    title: repaired ? `Use ${repaired.code} instead of ${name}` : `Check ${name} before you bet`,
    body: problems.slice(0, 3).map(problemLine).join('\n'),
    tag: `kickoff:${name}`,
  };
}

/** One message for an open streak slip that has not been checked yet. */
export function streakAlert(name, { chance = null, odds = null, riskiest = [] } = {}) {
  const lines = [];
  if (Number.isFinite(Number(chance)) && Number(chance) > 0) {
    lines.push(`Chance about ${Math.round(Number(chance) * 100)}%${odds ? ` at ${Number(odds)} odds` : ''}.`);
  }
  const risky = (riskiest || []).slice(0, 2);
  for (const row of risky) {
    lines.push(
      `${row.event || 'Game'} (${row.pick || 'pick'})${row.chance ? `: about ${Math.round(row.chance * 100)}%` : ''}.`,
    );
  }
  if (!lines.length) lines.push('Check the picks before the first game starts.');
  return {
    title: `Streak slip ${name} starts soon`,
    body: lines.join('\n'),
    tag: `streak:${name}`,
  };
}
