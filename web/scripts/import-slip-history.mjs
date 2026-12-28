#!/usr/bin/env node
/**
 * Adds builder slips whose SportyBet codes were minted outside the live worker
 * to the builder's track-record ledger. It runs in a Vercel production build,
 * where the Upstash keys exist, and once per code: a marker in the database
 * stops later builds from writing the same slip twice. Games that have already
 * kicked off are left out, as the ledger never logs a game after its kickoff.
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
const CODE_SHAPE = /^[A-Za-z0-9-]{4,24}$/;
const LOOKUPS = 6;

const log = (message) => console.log(`[slip history] ${message}`);
const round = (value, places = 4) => Number(value.toFixed(places));

async function fetchJson(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`SportyBet ${res.status}`);
  return res.json();
}

const oddsOf = (market) =>
  (market?.outcomes || []).map((row) => ({ ...row, odds: Number(row.odds) })).filter((row) => row.odds > 1);

/** De-vigged chance of the outcome that matches the description or the id. */
function fairShare(market, match) {
  const outcomes = oddsOf(market);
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

export async function importCode(ledger, store, item) {
  const code = String(item?.code || '').toUpperCase();
  if (!CODE_SHAPE.test(code)) {
    log(`ignored a bad code: ${code || '(empty)'}`);
    return;
  }
  if (await store.getJson(`${MARK_KEY}:${code}`)) {
    log(`${code} is already in the ledger`);
    return;
  }
  const payload = await fetchJson(`${SHARE_BASE}/${code}`, SHARE_HEADERS);
  const outcomes = Array.isArray(payload?.data?.outcomes) ? payload.data.outcomes : [];
  if (!outcomes.length) {
    log(`${code}: SportyBet returned no legs`);
    return;
  }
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
  if (!legs.length) {
    log(`${code}: every game has kicked off, so nothing was logged`);
    return;
  }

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
    const streakMarket = tree.find((market) => String(market.id) === '60020') || booked;
    const chance = fairShare(streakMarket, (desc, id) => id === '76' || desc === 'no');
    const fallback = Number(picked.probability);
    const fair =
      chance !== null
        ? round(chance * 100, 1)
        : Number.isFinite(fallback) && fallback > 0
          ? round(fallback * 100, 1)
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

  const entry = await ledger.record({
    source: 'build',
    code,
    picks,
    candidates: [],
    fixtures,
    target: Number(item?.target) || 1.2,
    marketPreference: item?.marketPreference || 'three-in-a-row-no',
  });
  if (!entry) {
    log(`${code}: the ledger took no legs`);
    return;
  }
  await store.setJson(`${MARK_KEY}:${code}`, {
    code,
    legs: picks.length,
    added: item?.added || null,
    importedAt: new Date().toISOString(),
  });
  log(`${code}: logged ${picks.length} legs to the track record`);
}

async function main() {
  const enabled = process.env.VERCEL_ENV === 'production' || process.env.IMPORT_SLIPS === '1';
  const store = storeFromEnv(process.env);
  if (!enabled || !store?.append) {
    log('skipped: needs a production build and the Upstash database');
    return;
  }
  let history;
  try {
    history = JSON.parse(await readFile(new URL('../slip-history.json', import.meta.url), 'utf8'));
  } catch (error) {
    log(`no slip-history.json: ${error.message}`);
    return;
  }
  const ledger = createLedger({ store });
  for (const item of history?.slips || []) {
    try {
      await importCode(ledger, store, item);
    } catch (error) {
      log(`${item?.code || 'slip'} failed: ${error.message}`);
    }
  }
}

main().catch((error) => log(`import stopped: ${error.message}`));
