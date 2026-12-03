/* Prediction ledger.
 *
 * Every slip the builder mints is written down before kickoff: each leg's
 * SportyBet selection, price, the book's de-vigged probability and the
 * context it was picked in. Once the matches are over the slip's own code is
 * read back from SportyBet and every leg gets its result. That gives a
 * labelled, time-stamped dataset that nobody can backfill with hindsight:
 *
 *   - the report scores the probabilities we used (Brier score, log loss and
 *     a calibration table) so we can see whether "70%" really wins 70% of the
 *     time;
 *   - the CSV export is the training and test set for a better model, which
 *     only replaces the market numbers if it beats them on later fixtures.
 *
 * Storage is append-only per Lagos day (an atomic list push, so concurrent
 * builds never overwrite each other) plus one results document per day that
 * only the settler writes.
 */

const KEY_PREFIX = 'sport-analyst:ledger';
const DAYS_KEY = `${KEY_PREFIX}:days`;
const SETTLE_AFTER_MS = 2.5 * 60 * 60 * 1000;
const SETTLE_LOOKBACK_DAYS = 10;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

const logKey = (day) => `${KEY_PREFIX}:log:${day}`;
const resultsKey = (day) => `${KEY_PREFIX}:results:${day}`;

export function ledgerDay(ms) {
  return new Date(ms + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

const finite = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);

export function selectionKey(selection) {
  if (!selection?.eventId) return null;
  return [selection.eventId, selection.marketId, selection.specifier ?? '', selection.outcomeId].join('|');
}

/** Turns a built slip into a ledger entry. Legs that have kicked off, or that
 * have no SportyBet selection to settle against, are left out. */
export function ledgerEntry({ source = 'build', code, picks, target = null, marketPreference = null, now }) {
  if (!code || !Array.isArray(picks)) return null;
  const loggedAt = new Date(now).toISOString();
  const legs = picks
    .filter((pick) => pick?.sportySelection?.eventId && Date.parse(pick.kickoff) > now)
    .map((pick) => {
      const price = finite(pick.price);
      const fair = finite(pick.fair);
      return {
        key: selectionKey(pick.sportySelection),
        selection: {
          eventId: pick.sportySelection.eventId,
          marketId: String(pick.sportySelection.marketId),
          specifier: pick.sportySelection.specifier ?? null,
          outcomeId: String(pick.sportySelection.outcomeId),
        },
        event: pick.event || null,
        league: pick.league || null,
        kickoff: pick.kickoff,
        market: pick.market || null,
        marketFamily: pick.marketFamily || null,
        marketRole: pick.marketRole || null,
        pick: pick.pick || null,
        price,
        // The builder reports percentages; the ledger keeps probabilities.
        fair: fair === null ? null : Number((fair > 1 ? fair / 100 : fair).toFixed(4)),
        implied: price ? Number((1 / price).toFixed(4)) : null,
        oddsUpdated: pick.oddsUpdated || null,
        hoursToKickoff: Number(((Date.parse(pick.kickoff) - now) / 3_600_000).toFixed(2)),
      };
    });
  if (!legs.length) return null;
  const kickoffs = legs.map((leg) => Date.parse(leg.kickoff));
  return {
    code: String(code).toUpperCase(),
    source,
    loggedAt,
    target: finite(target),
    marketPreference,
    combined: Number(legs.reduce((total, leg) => total * (leg.price || 1), 1).toFixed(2)),
    firstKickoff: new Date(Math.min(...kickoffs)).toISOString(),
    lastKickoff: new Date(Math.max(...kickoffs)).toISOString(),
    legs,
  };
}

/** Pairs a SportyBet share payload with the logged legs. settle() is the
 * worker's settleShareEvents, which returns legs in the payload's order. */
export function legResults(entry, payload, settle) {
  const events = Array.isArray(payload?.outcomes) ? payload.outcomes : [];
  if (!events.length) return null;
  const selections = payload.ticket?.selections || payload.ticket?.bets || [];
  const settled = settle(events, selections);
  const byEvent = new Map();
  events.forEach((event, index) => byEvent.set(String(event.eventId), settled.legs[index]));
  const legs = {};
  for (const leg of entry.legs) {
    const row = byEvent.get(String(leg.selection.eventId));
    legs[leg.key] = { result: row?.result || 'missing', score: row?.score || null };
  }
  return { status: settled.status, legs };
}

const FINAL = new Set(['won', 'lost', 'push', 'manual', 'expired']);

/** Scores probabilities against outcomes. Only won/lost legs count; voids and
 * half-results are left out rather than guessed. */
export function scoreLegs(rows) {
  const scored = rows.filter((row) => (row.result === 'won' || row.result === 'lost') && row.fair !== null);
  const n = scored.length;
  const summary = {
    legs: n,
    won: scored.filter((row) => row.result === 'won').length,
    averageFair: null,
    hitRate: null,
    brier: null,
    brierImplied: null,
    logLoss: null,
    roiPerLeg: null,
    calibration: [],
  };
  if (!n) return summary;
  const clamp = (p) => Math.min(1 - 1e-6, Math.max(1e-6, p));
  let brier = 0;
  let brierImplied = 0;
  let impliedCount = 0;
  let logLoss = 0;
  let profit = 0;
  let pricedLegs = 0;
  for (const row of scored) {
    const y = row.result === 'won' ? 1 : 0;
    brier += (row.fair - y) ** 2;
    logLoss += -(y * Math.log(clamp(row.fair)) + (1 - y) * Math.log(1 - clamp(row.fair)));
    if (row.implied !== null) {
      brierImplied += (row.implied - y) ** 2;
      impliedCount += 1;
    }
    if (row.price) {
      profit += y ? row.price - 1 : -1;
      pricedLegs += 1;
    }
  }
  const round = (value, places = 4) => Number(value.toFixed(places));
  summary.averageFair = round(scored.reduce((sum, row) => sum + row.fair, 0) / n);
  summary.hitRate = round(summary.won / n);
  summary.brier = round(brier / n);
  summary.brierImplied = impliedCount ? round(brierImplied / impliedCount) : null;
  summary.logLoss = round(logLoss / n);
  summary.roiPerLeg = pricedLegs ? round(profit / pricedLegs) : null;
  for (let low = 0.4; low < 1; low += 0.1) {
    const high = low + 0.1;
    const bucket = scored.filter((row) => row.fair >= low - 1e-9 && (row.fair < high - 1e-9 || high >= 1));
    if (!bucket.length) continue;
    summary.calibration.push({
      range: `${Math.round(low * 100)}-${Math.round(high * 100)}%`,
      legs: bucket.length,
      expected: round(bucket.reduce((sum, row) => sum + row.fair, 0) / bucket.length),
      actual: round(bucket.filter((row) => row.result === 'won').length / bucket.length),
    });
  }
  return summary;
}

const CSV_COLUMNS = [
  'logged_at',
  'kickoff',
  'hours_to_kickoff',
  'source',
  'league',
  'event',
  'market',
  'market_family',
  'market_role',
  'pick',
  'price',
  'implied',
  'fair',
  'target',
  'slip_legs',
  'event_id',
  'market_id',
  'specifier',
  'outcome_id',
  'result',
  'score',
];

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  // Leading =, +, - or @ would be read as a formula by spreadsheets.
  const safe = /^[=+\-@]/.test(text) && !/^-?\d/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function ledgerCsv(rows) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const row of rows) {
    lines.push(
      [
        row.loggedAt,
        row.kickoff,
        row.hoursToKickoff,
        row.source,
        row.league,
        row.event,
        row.market,
        row.marketFamily,
        row.marketRole,
        row.pick,
        row.price,
        row.implied,
        row.fair,
        row.target,
        row.slipLegs,
        row.selection.eventId,
        row.selection.marketId,
        row.selection.specifier,
        row.selection.outcomeId,
        row.result,
        row.score,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * store: { getJson, setJson, addMember, members, append, list }
 * fetchShare(code) → SportyBet share payload `data` or null
 * settle(events, selections) → settleShareEvents result
 */
export function createLedger({ store, fetchShare, settle, now = () => Date.now() }) {
  async function days() {
    return (await store.members(DAYS_KEY)).sort();
  }

  async function loadDay(day) {
    const [entries, results] = await Promise.all([store.list(logKey(day)), store.getJson(resultsKey(day))]);
    return { day, entries: entries || [], results: results || {} };
  }

  return {
    async record(input) {
      const entry = ledgerEntry({ ...input, now: now() });
      if (!entry) return null;
      const day = ledgerDay(Date.parse(entry.firstKickoff));
      await store.append(logKey(day), entry);
      await store.addMember(DAYS_KEY, day);
      return entry;
    },

    /** Reads finished slips back from SportyBet. budget caps the lookups. */
    async settle({ budget = 20 } = {}) {
      const today = ledgerDay(now());
      const recent = (await days()).filter(
        (day) => Date.parse(today) - Date.parse(day) <= SETTLE_LOOKBACK_DAYS * 86_400_000,
      );
      let lookups = 0;
      let settled = 0;
      for (const day of recent) {
        if (lookups >= budget) break;
        const { entries, results } = await loadDay(day);
        let changed = false;
        for (const entry of entries) {
          if (lookups >= budget) break;
          const done = results[entry.code];
          if (done && FINAL.has(done.status)) continue;
          if (Date.parse(entry.lastKickoff) + SETTLE_AFTER_MS > now()) continue;
          lookups += 1;
          const payload = await fetchShare(entry.code).catch(() => null);
          const outcome = payload ? legResults(entry, payload, settle) : null;
          if (!outcome) {
            // Codes expire. After the lookback window there is nothing to read.
            if (Date.parse(today) - Date.parse(day) >= SETTLE_LOOKBACK_DAYS * 86_400_000) {
              results[entry.code] = { status: 'expired', legs: {}, checkedAt: new Date(now()).toISOString() };
              changed = true;
            }
            continue;
          }
          results[entry.code] = { ...outcome, checkedAt: new Date(now()).toISOString() };
          changed = true;
          if (FINAL.has(outcome.status)) settled += 1;
        }
        if (changed) await store.setJson(resultsKey(day), results);
      }
      return { lookups, settled };
    },

    /** One row per distinct selection (its earliest logging), with results. */
    async rows() {
      const loaded = await Promise.all((await days()).map((day) => loadDay(day)));
      const seen = new Map();
      for (const { entries, results } of loaded) {
        for (const entry of entries) {
          const settledEntry = results[entry.code];
          for (const leg of entry.legs) {
            const row = {
              ...leg,
              source: entry.source,
              target: entry.target,
              slipLegs: entry.legs.length,
              loggedAt: entry.loggedAt,
              result: settledEntry?.legs?.[leg.key]?.result || 'pending',
              score: settledEntry?.legs?.[leg.key]?.score || null,
            };
            const current = seen.get(leg.key);
            if (!current) seen.set(leg.key, row);
            else if (current.result === 'pending' && row.result !== 'pending') {
              // Same selection on a later slip that did settle: keep the
              // earliest price but take the known result.
              seen.set(leg.key, { ...current, result: row.result, score: row.score });
            }
          }
        }
      }
      return [...seen.values()].sort((a, b) => a.loggedAt.localeCompare(b.loggedAt));
    },

    async report() {
      const loaded = await Promise.all((await days()).map((day) => loadDay(day)));
      const slips = { logged: 0, settled: 0, won: 0, profit: 0 };
      for (const { entries, results } of loaded) {
        for (const entry of entries) {
          slips.logged += 1;
          const status = results[entry.code]?.status;
          if (status === 'won' || status === 'lost') {
            slips.settled += 1;
            if (status === 'won') {
              slips.won += 1;
              slips.profit += entry.combined - 1;
            } else slips.profit -= 1;
          }
        }
      }
      const rows = await this.rows();
      const legs = scoreLegs(rows);
      return {
        slips: {
          logged: slips.logged,
          settled: slips.settled,
          won: slips.won,
          roi: slips.settled ? Number((slips.profit / slips.settled).toFixed(4)) : null,
        },
        legs: { ...legs, logged: rows.length, pending: rows.filter((row) => row.result === 'pending').length },
        enoughData: legs.legs >= 300,
        note:
          legs.legs >= 300
            ? 'Fair is the bookmaker price with its margin removed. A Brier score below the implied-price Brier means removing the margin helps; a calibration row whose actual rate sits well away from expected shows where the probabilities are off.'
            : `Only ${legs.legs} settled leg(s) so far. Calibration needs a few hundred before any row means much; keep building slips.`,
      };
    },
  };
}
