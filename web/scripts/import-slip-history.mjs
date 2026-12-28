#!/usr/bin/env node
/**
 * Adds builder slips whose SportyBet codes were minted outside the live worker
 * to the builder's track-record ledger. It runs in a Vercel production build,
 * where the Upstash keys exist, and once per code: a marker in the database
 * stops later builds from writing the same slip twice. Games that have already
 * kicked off are left out, as the ledger never logs a game after its kickoff.
 *
 * The Vercel build host cannot read SportyBet's market trees, so slip-prices
 * and fixture context are prepared from a machine that can (see
 * slip-history-prep.json). Without that file the code is read from the share
 * page and the book's own probability is used.
 *
 *   VERCEL_ENV=production node scripts/import-slip-history.mjs
 *   IMPORT_SLIPS=1 node --env-file=.env scripts/import-slip-history.mjs
 */
import { readFile } from 'node:fs/promises';
import { createLedger } from '../ledger.js';
import { storeFromEnv } from '../tipsters.js';

const SHARE_BASE = 'https://www.sportybet.com/api/ng/orders/share';
const EVENT_BASE = 'https://www.sportybet.com/api/ng/factsCenter/event';
const SHARE_HEADERS = {
  accept: 'application/json',
  origin: 'https://www.sportybet.com',
  referer: 'https://www.sportybet.com/ng/',
  platform: 'web',
  operid: '2',
  operidclient: '2',
  clientid: 'web',
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};
const MARK_KEY = 'sport-analyst:ledger:imported';
const LOG_KEY = 'sport-analyst:ledger:log:';
const DAYS_KEY = 'sport-analyst:ledger:days';
const CODE_SHAPE = /^[A-Za-z0-9-]{4,24}$/;
const LOOKUPS = 6;
// Version 2 keeps the de-vigged price and fixture context, not just the odds.
const IMPORT_VERSION = 2;

const log = (message) => console.log(`[slip history] ${message}`);
const round = (value, places = 4) => Number(value.toFixed(places));

async function fetchJson(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`SportyBet ${res.status}`);
  return res.json();
}

const oddsOf = (market) =>
  (market?.outcomes || []).map((row) => ({ ...row, odds: Number(row.odds) })).filter((row) => row.odds > 1);

/** De-vigged chance of the outcome that matches the description or the id.
 * Null unless the market prices at least two outcomes: one booked outcome
 * alone would look like a 100% chance. */
function fairShare(market, match) {
  const outcomes = oddsOf(market);
  if (outcomes.length < 2) return null;
  const total = outcomes.reduce((sum, row) => sum + 1 / row.odds, 0);
  const row = outcomes.find((item) => match(String(item.desc || '').toLowerCase(), String(item.id || '')));
  if (!row || !(total > 0)) return null;
  return 1 / row.odds / total;
}

function fixtureMarket(tree) {
  const find = (id, test = () => true) => tree.find((market) => String(market.id) === id && test(market));
  const oneXtwo = find('1');
  const over = find('18', (market) => String(market.specifier || '').includes('total=2.5'));
  const btts = find('29');
  const value = (market, match) => {
    const fair = fairShare(market, match);
    return fair === null ? null : round(fair);
  };
  return {
    home: value(oneXtwo, (desc, id) => id === '1' || desc === 'home'),
    draw: value(oneXtwo, (desc, id) => id === '2' || desc === 'draw'),
    away: value(oneXtwo, (desc, id) => id === '3' || desc === 'away'),
    over25: value(over, (desc) => desc.startsWith('over')),
    btts: value(btts, (desc) => desc === 'yes'),
  };
}

async function mapLimit(items, limit, run) {
  let index = 0;
  const worker = async () => {
    while (index < items.length) {
      const current = items[index];
      index += 1;
      await run(current);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function leagueLabel(raw) {
  const category = raw?.sport?.category || {};
  const tournament = category.tournament || {};
  const country = String(category.name || '').trim();
  const league = String(tournament.name || '').trim();
  if (country && league) return `${country} · ${league}`;
  return league || country || null;
}

/** Reads one SportyBet code into the legs and fixtures the ledger stores. */
export async function collectFromSporty(code, item) {
  const payload = await fetchJson(`${SHARE_BASE}/${code}`, SHARE_HEADERS);
  const outcomes = Array.isArray(payload?.data?.outcomes) ? payload.data.outcomes : [];
  if (!outcomes.length) return { code, picks: [], fixtures: [] };
  const now = Date.now();
  const legs = [];
  for (const raw of outcomes) {
    const kickoffMs = Number(raw.estimateStartTime);
    if (!Number.isFinite(kickoffMs) || kickoffMs <= now) continue;
    const booked = (raw.markets || []).find((market) => String(market.id) === '60020') || (raw.markets || [])[0];
    const picked = booked?.outcomes?.[0];
    if (!booked || !picked || !raw.eventId) continue;
    legs.push({ raw, booked, picked, kickoffMs });
  }
  if (!legs.length) return { code, picks: [], fixtures: [] };

  const trees = new Map();
  await mapLimit(legs, LOOKUPS, async ({ raw }) => {
    try {
      const data = await fetchJson(
        `${EVENT_BASE}?productId=3&eventId=${encodeURIComponent(raw.eventId)}`,
        SHARE_HEADERS,
      );
      const markets = Array.isArray(data?.data?.markets) ? data.data.markets : [];
      if (markets.length) trees.set(raw.eventId, markets);
    } catch (error) {
      log(`${code}: no market tree for ${raw.eventId}: ${error.message}`);
    }
  });

  const picks = [];
  const fixtures = [];
  for (const { raw, booked, picked, kickoffMs } of legs) {
    const tree = trees.get(raw.eventId) || [];
    const streakMarket = tree.find((market) => String(market.id) === '60020');
    const chance = fairShare(streakMarket, (desc, id) => id === '76' || desc === 'no');
    const bookChance = Number(picked.probability);
    const fair =
      chance !== null
        ? round(chance * 100, 1)
        : Number.isFinite(bookChance) && bookChance > 0 && bookChance < 1
          ? round(bookChance * 100, 1)
          : null;
    const home = raw.homeTeamName || null;
    const away = raw.awayTeamName || null;
    const league = leagueLabel(raw);
    const kickoff = new Date(kickoffMs).toISOString();
    const event = home && away ? `${home} vs ${away}` : raw.eventId;
    picks.push({
      event,
      eventId: `sporty:${raw.eventId}`,
      league,
      kickoff,
      market: booked.desc || 'Any Team To Score 3 or More Goals in a Row',
      pick: picked.desc || 'No',
      price: Number(picked.odds) || null,
      fair,
      marketFamily: 'three-in-a-row',
      marketRole: 'request-only',
      probabilityType: 'de-vigged probability',
      source: 'sportybet',
      sportySelection: {
        eventId: raw.eventId,
        marketId: String(booked.id),
        specifier: booked.specifier ?? null,
        outcomeId: String(picked.id),
      },
    });
    fixtures.push({
      eventId: raw.eventId,
      event,
      home,
      away,
      league,
      leagueKey: null,
      kickoff,
      market: tree.length ? fixtureMarket(tree) : { home: null, draw: null, away: null, over25: null, btts: null },
    });
  }
  return {
    code,
    target: Number(item?.target) || 1.2,
    marketPreference: item?.marketPreference || 'three-in-a-row-no',
    picks,
    fixtures,
  };
}

/** Removes an earlier import of the same code from the day logs it was added
 * to, so a corrected entry does not leave the old rows in the track record. */
async function dropEarlierImport(store, code) {
  const days = await store.members(DAYS_KEY);
  for (const day of days) {
    const key = `${LOG_KEY}${day}`;
    const entries = await store.list(key);
    const kept = entries.filter((entry) => entry.code !== code);
    if (kept.length === entries.length) continue;
    await store.remove(key);
    for (const entry of kept) await store.append(key, entry);
    log(`${code}: replaced the earlier ${day} entry`);
  }
}

export async function importCode(ledger, store, item, prepared = null) {
  const code = String(item?.code || '').toUpperCase();
  if (!CODE_SHAPE.test(code)) {
    log(`ignored a bad code: ${code || '(empty)'}`);
    return;
  }
  const markKey = `${MARK_KEY}:${code}`;
  const marker = await store.getJson(markKey);
  if (marker?.version >= IMPORT_VERSION) {
    log(`${code} is already in the ledger`);
    return;
  }
  if (marker) await dropEarlierImport(store, code);

  const source = prepared?.[code]?.picks?.length ? prepared[code] : await collectFromSporty(code, item);
  const now = Date.now();
  const picks = (source.picks || []).filter((pick) => Date.parse(pick.kickoff) > now);
  if (!picks.length) {
    log(`${code}: every game has kicked off, so nothing was logged`);
    return;
  }
  const eventIds = new Set(picks.map((pick) => pick.sportySelection.eventId));
  const fixtures = (source.fixtures || []).filter((fixture) => eventIds.has(fixture.eventId));
  const entry = await ledger.record({
    source: 'build',
    code,
    picks,
    candidates: [],
    fixtures,
    target: Number(source.target ?? item?.target) || 1.2,
    marketPreference: source.marketPreference || item?.marketPreference || 'three-in-a-row-no',
  });
  if (!entry) {
    log(`${code}: the ledger took no legs`);
    return;
  }
  await store.setJson(markKey, {
    code,
    version: IMPORT_VERSION,
    legs: picks.length,
    added: item?.added || null,
    importedAt: new Date().toISOString(),
  });
  log(`${code}: logged ${picks.length} legs to the track record`);
}

async function readJson(url, fallback) {
  try {
    return JSON.parse(await readFile(url, 'utf8'));
  } catch {
    return fallback;
  }
}

async function main() {
  const enabled = process.env.VERCEL_ENV === 'production' || process.env.IMPORT_SLIPS === '1';
  const store = storeFromEnv(process.env);
  if (!enabled || !store?.append) {
    log('skipped: needs a production build and the Upstash database');
    return;
  }
  const history = await readJson(new URL('../slip-history.json', import.meta.url), { slips: [] });
  const prepared = await readJson(new URL('../slip-history-prep.json', import.meta.url), {});
  const ledger = createLedger({ store });
  for (const item of history?.slips || []) {
    try {
      await importCode(ledger, store, item, prepared);
    } catch (error) {
      log(`${item?.code || 'slip'} failed: ${error.message}`);
    }
  }
}

main().catch((error) => log(`import stopped: ${error.message}`));
