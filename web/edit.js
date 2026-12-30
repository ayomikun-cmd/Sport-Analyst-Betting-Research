/* Edit my code.
 *
 * Takes the legs of a SportyBet code and does two things. For each match it
 * looks for a pick at similar odds on which the book keeps a smaller cut, and
 * for a target price it chooses the set of legs with the best chance of
 * landing at that price. "Chance" here is always the book's own price with its
 * margin removed. It is not a forecast, so every edit is also written to a
 * scorecard: the pick that was replaced and the pick that replaced it are both
 * settled after full time, which is the only evidence that swapping helps.
 */

export const EDIT_LIMITS = {
  minTarget: 2,
  maxTarget: 100_000,
  // Too close to kickoff to copy a code and place it.
  startBufferMs: 15 * 60_000,
  // A swap has to beat the original by this much value to be worth making.
  minGain: 0.01,
  minPrice: 1.15,
  priceBelow: 0.85,
  priceAbove: 1.25,
  // "Likely picks only": nothing below this chance goes on the new code. An
  // unlikely pick is replaced by one between the two, so the odds stay useful.
  likelyChance: 0.55,
  likelyCeiling: 0.7,
};

/** Assumed value of a pick whose market cannot be de-vigged. */
const UNPRICED_VALUE = 0.9;

const FAMILY_IDS = {
  result: ['1', '10', '11', '60', '63', '64', '83', '85', '86', '219', '60100', '60110'],
  handicap: ['14', '16', '65', '66', '87', '88', '223'],
  goals: ['18', '19', '20', '68', '69', '70', '90', '91', '92', '225', '227', '228', '236', '60180'],
  btts: ['29'],
};
const FAMILY_OF = new Map(Object.entries(FAMILY_IDS).flatMap(([family, ids]) => ids.map((id) => [id, family])));

export const FAMILY_LABELS = {
  result: 'Result',
  handicap: 'Handicap',
  goals: 'Overs and unders',
  btts: 'Both teams to score',
  other: 'Specials',
};

/** Markets a swap may move to: common ones that settle plainly. */
const SWAP_IDS = new Set([
  ...['1', '10', '60', '63', '83', '85', '219'],
  ...['16', '66', '88', '223'],
  ...['18', '19', '20', '68', '90', '225', '227', '228'],
  '29',
]);

/** Every market an edit reads: the ones it may move to, and the 1X2s that
 * double chance is worked out from. */
export const EDIT_MARKETS = new Set([...SWAP_IDS, '1', '60', '83']);

/** Double chance prices overlap, so they are read from the matching 1X2. */
const DOUBLE_CHANCE_SOURCE = { 10: '1', 63: '60', 85: '83' };

export const marketFamily = (marketId) => FAMILY_OF.get(String(marketId)) || 'other';

function devig(market) {
  const outcomes = market?.outcomes || [];
  if (outcomes.length < 2 || outcomes.length > 3) return null;
  const total = outcomes.reduce((sum, row) => sum + 1 / row.odds, 0);
  // Outside this band the outcomes are not exhaustive or not exclusive.
  if (!(total >= 1 && total <= 1.2)) return null;
  return new Map(outcomes.map((row) => [String(row.id), 1 / row.odds / total]));
}

/** The book's probability for one outcome with its margin removed, or null. */
export function fairChance(market, outcomeId, tree) {
  const source = DOUBLE_CHANCE_SOURCE[market?.id];
  if (source) {
    const result = devig(tree.find((row) => row.id === source && !row.specifier));
    if (!result || !['1', '2', '3'].every((id) => result.has(id))) return null;
    const pairs = { 9: ['1', '2'], 10: ['1', '3'], 11: ['2', '3'] }[outcomeId];
    return pairs ? result.get(pairs[0]) + result.get(pairs[1]) : null;
  }
  return devig(market)?.get(String(outcomeId)) ?? null;
}

/** "Home (+1.5)" reads as "Braga +1.5"; double chance names the teams. */
export function plainPick(selection, home, away) {
  const text = String(selection || '').trim();
  if (/^home or away$/i.test(text)) return 'No draw';
  return text
    .replace(/\bhome\b/gi, () => home || 'Home')
    .replace(/\baway\b/gi, () => away || 'Away')
    .replace(/\s*\(([+-][\d.]+)\)/g, ' $1');
}

const sameSpecifier = (a, b) => String(a ?? '') === String(b ?? '');
// Whole and quarter lines can be refunded, so only half lines are offered.
const HALF_LINE = /^(?:total|hcp)=-?\d+\.5$/;

function pickFrom(leg, market, outcome, tree) {
  const fair = fairChance(market, outcome.id, tree);
  return {
    selection: {
      eventId: String(leg.eventId),
      marketId: String(market.id),
      outcomeId: String(outcome.id),
      specifier: market.specifier ?? null,
    },
    market: market.desc,
    pick: plainPick(outcome.desc, leg.home, leg.away),
    family: marketFamily(market.id),
    price: outcome.odds,
    fair,
    value: fair === null ? null : fair * outcome.odds,
  };
}

/** The leg as it stands now on the live market tree, or null when it is gone. */
export function currentPick(leg, tree) {
  const source = leg.sourceSelection;
  const market = tree.find(
    (row) => row.active !== false && row.id === source.marketId && sameSpecifier(row.specifier, source.specifier),
  );
  const outcome = market?.outcomes.find((row) => row.id === source.outcomeId);
  return outcome ? pickFrom(leg, market, outcome, tree) : null;
}

export const isLikely = (pick) => pick.fair !== null && pick.fair >= EDIT_LIMITS.likelyChance;

/**
 * Better-value picks on the same match at similar odds, best first. A pick that
 * should land more often than not is never swapped for one that should not. With
 * `likely`, an unlikely pick is replaced by a likely one whatever its odds.
 * lessons: value to add by kind of bet, see kindLessons in slip-results.js.
 * lean(pick): chance to add for the warning signs learned from lost picks.
 * against(pick): true when team news is against it, so it is never swapped in.
 */
export function swapOptions(
  leg,
  original,
  tree,
  { sameKind = false, likely = false, lessons = {}, lean = () => 0, against = () => false } = {},
) {
  if (sameKind && original.family === 'other') return [];
  const replace = likely && !isLikely(original);
  const low = replace ? EDIT_LIMITS.minPrice : Math.max(EDIT_LIMITS.minPrice, original.price * EDIT_LIMITS.priceBelow);
  const high = replace ? Infinity : original.price * EDIT_LIMITS.priceAbove;
  // What settled picks taught about each kind of bet, as a little extra value.
  const learned = (pick) => pick.value + (lessons[pick.family] || 0) + lean(pick) * pick.price;
  const floor = replace || original.value === null ? 0 : learned(original) + EDIT_LIMITS.minGain;
  const leastChance = likely ? EDIT_LIMITS.likelyChance : original.fair >= 0.5 ? 0.5 : 0;
  const mostChance = replace ? EDIT_LIMITS.likelyCeiling : 1;
  const options = [];
  for (const market of tree) {
    if (market.active === false || !SWAP_IDS.has(market.id)) continue;
    if (market.specifier && !HALF_LINE.test(market.specifier)) continue;
    if (sameKind && marketFamily(market.id) !== original.family) continue;
    for (const outcome of market.outcomes) {
      if (outcome.odds < low || outcome.odds > high) continue;
      const option = pickFrom(leg, market, outcome, tree);
      if (option.value === null || learned(option) < floor) continue;
      if (option.fair >= leastChance && option.fair <= mostChance && !against(option)) options.push(option);
    }
  }
  return options.sort((a, b) => learned(b) - learned(a));
}

const cut = (value) => `${Math.max(0, (1 - value) * 100).toFixed(0)}%`;

const asPercent = (chance) => `${Math.round(chance * 100)}%`;

function swapReason(original, option, likely) {
  if (likely && !isLikely(original)) {
    const old =
      original.fair === null
        ? "The old pick's chance cannot be worked out from its prices."
        : `The old pick had about a ${asPercent(original.fair)} chance.`;
    return `${old} This one has about ${asPercent(option.fair)}.`;
  }
  if (original.value !== null && option.value < original.value) {
    return 'Picks like the old one have landed less often than their odds say they should.';
  }
  return original.value === null
    ? `The old pick's chance cannot be worked out from its prices. SportyBet keeps about ${cut(option.value)} on this one.`
    : `SportyBet keeps about ${cut(original.value)} on the old pick and ${cut(option.value)} on this one.`;
}

/**
 * legs: [{ leg, original, options }] → the pick to use on each match. Overs and
 * unders often carry the smallest cut, so a mixed slip would drift into being
 * all goals; when they pass half the slip, the cheapest ones to change go back
 * to the next best kind of bet.
 */
export function choosePicks(rows, { sameKind = false, likely = false } = {}) {
  const chosen = rows.map((row) => ({ ...row, pick: row.options[0] || row.original }));
  if (!sameKind) {
    const isGoals = (row) => row.pick.family === 'goals';
    let excess = chosen.filter(isGoals).length - Math.ceil(chosen.length / 2);
    const movable = chosen
      .filter((row) => isGoals(row) && row.pick !== row.original)
      .map((row) => {
        const next =
          row.options.find((option) => option.family !== 'goals') ||
          (row.original.family !== 'goals' && (!likely || isLikely(row.original)) ? row.original : null);
        return { row, next, loss: next ? row.pick.value - (next.value ?? UNPRICED_VALUE) : Infinity };
      })
      .filter((entry) => entry.next)
      .sort((a, b) => a.loss - b.loss);
    for (const { row, next } of movable) {
      if (excess <= 0) break;
      row.pick = next;
      excess -= 1;
    }
  }
  return chosen.map((row) => {
    const swapped = row.pick !== row.original;
    return { ...row, swapped, why: swapped ? swapReason(row.original, row.pick, likely) : null };
  });
}

const chanceOf = (pick) => pick.fair ?? Math.min(0.99, UNPRICED_VALUE / pick.price);

/** Combined price and chance of a set of picks. */
export function slipNumbers(picks) {
  return {
    combined: Number(picks.reduce((total, pick) => total * pick.price, 1).toFixed(2)),
    chance: picks.reduce((total, pick) => total * chanceOf(pick), 1),
    estimated: picks.filter((pick) => pick.fair === null).length,
  };
}

const LOG_STEP = 0.002;

/**
 * The rows whose combined price reaches the target with the highest combined
 * chance: a knapsack over log price, where each leg costs its -log(chance).
 * Log prices are rounded down, so a set that reaches the target here reaches it
 * for real. With no target, or one out of reach, every row stays (to the cap).
 */
export function legsForTarget(rows, target, maxLegs) {
  const pool = [...rows]
    .sort(
      (a, b) =>
        -Math.log(chanceOf(a.pick)) / Math.log(a.pick.price) - -Math.log(chanceOf(b.pick)) / Math.log(b.pick.price),
    )
    .slice(0, maxLegs);
  if (!target) return { rows: pool, reached: true };
  if (pool.reduce((total, row) => total * row.pick.price, 1) < target) return { rows: pool, reached: false };

  const goal = Math.ceil(Math.log(target) / LOG_STEP);
  const best = new Float64Array(goal + 1).fill(Infinity);
  best[0] = 0;
  const taken = pool.map(() => new Uint8Array(goal + 1));
  const from = pool.map(() => new Uint16Array(goal + 1));
  pool.forEach((row, index) => {
    const gain = Math.floor(Math.log(row.pick.price) / LOG_STEP);
    const cost = -Math.log(chanceOf(row.pick));
    const previous = best.slice();
    for (let at = 0; at <= goal; at += 1) {
      if (previous[at] === Infinity) continue;
      const to = Math.min(goal, at + gain);
      if (previous[at] + cost < best[to]) {
        best[to] = previous[at] + cost;
        taken[index][to] = 1;
        from[index][to] = at;
      }
    }
  });
  // Rounding can leave a target the exact prices only just reach out of range.
  if (best[goal] === Infinity) return { rows: pool, reached: true };
  const kept = [];
  let at = goal;
  for (let index = pool.length - 1; index >= 0; index -= 1) {
    if (!taken[index][at]) continue;
    kept.push(pool[index]);
    at = from[index][at];
  }
  return { rows: kept, reached: true };
}

/* ---------------------------------------------------------------- scorecard */

const KEY_PREFIX = 'sport-analyst:edits';
const OPEN_KEY = `${KEY_PREFIX}:open`;
const DONE_KEY = `${KEY_PREFIX}:done`;
const itemKey = (id) => `${KEY_PREFIX}:item:${id}`;
const SETTLE_AFTER_MS = 2.5 * 60 * 60_000;
const GIVE_UP_MS = 14 * 86_400_000;
// SportyBet drops some markets (goals by a set minute) from a code once they
// settle. A day after kickoff, a leg missing from a readable code has no result.
const MISSING_AFTER_MS = 86_400_000;
const FINAL = new Set(['won', 'lost', 'void']);
export const EDIT_ID = /^[a-f0-9]{16}$/;

const storedPick = (pick) => ({
  selection: pick.selection,
  market: pick.market,
  pick: pick.pick,
  family: pick.family,
  price: pick.price,
  fair: pick.fair === null ? null : Number(pick.fair.toFixed(4)),
});

/** rows: every playable match on the original; kept: the rows on the edit. */
export function editEntry({ id, code, editedCode, target, sameKind, likely, rows, kept, now }) {
  const onEdit = new Set(kept);
  return {
    id,
    code,
    editedCode,
    target: target || null,
    sameKind: Boolean(sameKind),
    likely: Boolean(likely),
    createdAt: new Date(now).toISOString(),
    lastKickoff: new Date(Math.max(...rows.map((row) => Date.parse(row.leg.kickoff) || now))).toISOString(),
    legs: rows.map((row) => ({
      eventId: String(row.leg.eventId),
      event: row.leg.event,
      kickoff: row.leg.kickoff,
      before: storedPick(row.original),
      after: onEdit.has(row) ? storedPick(row.pick) : null,
      swapped: onEdit.has(row) && row.swapped,
      beforeResult: 'pending',
      afterResult: onEdit.has(row) ? 'pending' : null,
    })),
  };
}

export function slipStatus(results) {
  if (!results.length) return 'unknown';
  if (results.includes('lost')) return 'lost';
  if (results.every((result) => result === 'won' || result === 'void')) return 'won';
  return results.includes('pending') ? 'open' : 'unknown';
}

const beforeStatus = (entry) => slipStatus(entry.legs.map((leg) => leg.beforeResult));
const afterStatus = (entry) => slipStatus(entry.legs.filter((leg) => leg.after).map((leg) => leg.afterResult));

function sideRecord(pairs, side) {
  const record = { won: 0, lost: 0, void: 0, expected: 0, priced: 0, returned: 0 };
  for (const pair of pairs) {
    const pick = pair[side];
    const result = pair[`${side}Result`];
    record[result] += 1;
    record.returned += result === 'won' ? pick.price : result === 'void' ? 1 : 0;
    if (pick.fair !== null && result !== 'void') {
      record.expected += pick.fair;
      record.priced += 1;
    }
  }
  const decided = record.won + record.lost;
  return {
    won: record.won,
    lost: record.lost,
    void: record.void,
    hitRate: decided ? Number((record.won / decided).toFixed(4)) : null,
    expectedRate: record.priced ? Number((record.expected / record.priced).toFixed(4)) : null,
    // What 100 staked on every one of these legs as a single gave back.
    per100: pairs.length ? Number(((record.returned / pairs.length) * 100).toFixed(1)) : null,
  };
}

/** Every pick on the originals against every pick on our edits, one count a
 * pick however many codes carry it, and the games the edits left out. */
function pickRecords(entries) {
  const sides = { before: new Map(), after: new Map(), cut: new Map() };
  const settledPick = (leg, side) => leg[side] && FINAL.has(leg[`${side}Result`]);
  for (const { legs } of entries) {
    for (const leg of legs) {
      if (settledPick(leg, 'before')) {
        sides.before.set(JSON.stringify(leg.before.selection), leg);
        if (!leg.after) sides.cut.set(JSON.stringify(leg.before.selection), leg);
      }
      if (settledPick(leg, 'after')) sides.after.set(JSON.stringify(leg.after.selection), leg);
    }
  }
  return {
    before: sideRecord([...sides.before.values()], 'before'),
    after: sideRecord([...sides.after.values()], 'after'),
    cut: sideRecord([...sides.cut.values()], 'before'),
  };
}

export const ENOUGH_SWAPS = 200;

/** Old pick against new pick on the same matches, plus whole slips. */
export function scoreEdits(entries) {
  const unique = [...new Map(entries.map((entry) => [entry.id, entry])).values()];
  const pairs = new Map();
  const unscored = new Set();
  for (const entry of unique) {
    for (const leg of entry.legs) {
      if (!leg.swapped || leg.beforeResult === 'pending' || leg.afterResult === 'pending') continue;
      // A 1k and a 10k edit of one code repeat the same swap; it counts once.
      const key = JSON.stringify([leg.before.selection, leg.after.selection]);
      if (FINAL.has(leg.beforeResult) && FINAL.has(leg.afterResult)) pairs.set(key, leg);
      else unscored.add(key);
    }
  }
  const swaps = [...pairs.values()];
  const count = (status, wanted) => unique.filter((entry) => status(entry) === wanted).length;
  const kinds = Object.keys(FAMILY_LABELS)
    .map((family) => {
      const rows = swaps.filter((leg) => leg.before.family === family);
      return {
        family,
        label: FAMILY_LABELS[family],
        swaps: rows.length,
        before: sideRecord(rows, 'before'),
        after: sideRecord(rows, 'after'),
      };
    })
    .filter((row) => row.swaps);
  return {
    edits: unique.length,
    open: unique.filter((entry) => !entry.settledAt).length,
    originals: { won: count(beforeStatus, 'won'), lost: count(beforeStatus, 'lost') },
    edited: { won: count(afterStatus, 'won'), lost: count(afterStatus, 'lost') },
    swaps: { count: swaps.length, before: sideRecord(swaps, 'before'), after: sideRecord(swaps, 'after') },
    picks: pickRecords(unique),
    unscored: [...unscored].filter((key) => !pairs.has(key)).length,
    kinds,
    enoughData: swaps.length >= ENOUGH_SWAPS,
    needed: ENOUGH_SWAPS,
  };
}

/** One edit as its owner sees it. */
export function editSummary(entry) {
  const after = entry.legs.filter((leg) => leg.after);
  const tally = (results) => ({
    won: results.filter((result) => result === 'won').length,
    lost: results.filter((result) => result === 'lost').length,
    noResult: results.filter((result) => result === 'unknown').length,
    legs: results.length,
  });
  return {
    id: entry.id,
    code: entry.code,
    editedCode: entry.editedCode,
    target: entry.target,
    createdAt: entry.createdAt,
    original: { status: beforeStatus(entry), ...tally(entry.legs.map((leg) => leg.beforeResult)) },
    edit: { status: afterStatus(entry), ...tally(after.map((leg) => leg.afterResult)) },
  };
}

/**
 * store: { getJson, setJson, append, list, addMember, members, removeMember }
 * readResults(code) → Map of eventId → 'won' | 'lost' | 'void' | 'pending', or
 *   null when the code can no longer be read. The book settles its own legs, so
 *   corners, shots and other specials are scored too.
 */
export function createEditScorecard({ store, readResults, now = () => Date.now() }) {
  const load = async (ids) => (await Promise.all(ids.map((id) => store.getJson(itemKey(id))))).filter(Boolean);

  async function settleOne(entry) {
    const [before, after] = await Promise.all([readResults(entry.code), readResults(entry.editedCode)]);
    let changed = false;
    // Results already read are kept: codes expire, sometimes before the last match.
    const apply = (leg, field, results) => {
      const result = results?.get(leg.eventId);
      if (!FINAL.has(leg[field]) && result && result !== leg[field]) {
        leg[field] = result;
        changed = true;
      }
    };
    for (const leg of entry.legs) {
      apply(leg, 'beforeResult', before);
      if (leg.after) apply(leg, 'afterResult', after);
      // An unchanged leg has one result, whichever code still shows it.
      if (leg.after && !leg.swapped) {
        for (const [to, source] of [
          ['beforeResult', 'afterResult'],
          ['afterResult', 'beforeResult'],
        ]) {
          if (!FINAL.has(leg[to]) && FINAL.has(leg[source])) {
            leg[to] = leg[source];
            changed = true;
          }
        }
      }
    }
    const expired = now() - Date.parse(entry.lastKickoff) > GIVE_UP_MS;
    for (const leg of entry.legs) {
      const missingAfter = Date.parse(leg.kickoff) + MISSING_AFTER_MS <= now();
      for (const [field, results] of [
        ['beforeResult', before],
        ['afterResult', after],
      ]) {
        if (leg[field] !== 'pending') continue;
        if (!expired && !(missingAfter && results && !results.has(leg.eventId))) continue;
        leg[field] = 'unknown';
        changed = true;
      }
    }
    const waiting = entry.legs.some(
      (leg) => leg.beforeResult === 'pending' || (leg.after && leg.afterResult === 'pending'),
    );
    const done = !waiting;
    if (done) entry.settledAt = new Date(now()).toISOString();
    if (changed || done) await store.setJson(itemKey(entry.id), entry);
    if (done) {
      await store.append(DONE_KEY, entry);
      await store.removeMember(OPEN_KEY, entry.id);
    }
    return changed || done;
  }

  return {
    async record(input) {
      const entry = editEntry({ ...input, now: now() });
      await store.setJson(itemKey(entry.id), entry);
      await store.addMember(OPEN_KEY, entry.id);
      return entry;
    },

    /** Reads results for open edits with a finished match. */
    async settle({ limit = 5 } = {}) {
      const due = (await load(await store.members(OPEN_KEY)))
        .filter((entry) =>
          entry.legs.some(
            (leg) =>
              (leg.beforeResult === 'pending' || leg.afterResult === 'pending') &&
              Date.parse(leg.kickoff) + SETTLE_AFTER_MS <= now(),
          ),
        )
        .sort((a, b) => (a.checkedAt || a.createdAt).localeCompare(b.checkedAt || b.createdAt))
        .slice(0, limit);
      let updated = 0;
      for (const entry of due) {
        entry.checkedAt = new Date(now()).toISOString();
        if (await settleOne(entry)) updated += 1;
        else await store.setJson(itemKey(entry.id), entry);
      }
      return { checked: due.length, updated };
    },

    async report(ids = []) {
      const [open, done, mine] = await Promise.all([
        store.members(OPEN_KEY).then(load),
        store.list(DONE_KEY),
        load(ids),
      ]);
      return { ...scoreEdits([...open, ...(done || [])]), mine: mine.map(editSummary) };
    },
  };
}
