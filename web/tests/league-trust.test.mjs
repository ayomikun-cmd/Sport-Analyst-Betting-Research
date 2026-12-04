import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { ODDS_RULES, escalationDecision, leagueTrust } from '../worker.js';

/* ------------------------------------------------------------ fixtures */

const NOW = Date.parse('2026-12-03T12:00:00Z');
const FRESH = { now: NOW, updatedAt: new Date(NOW - 60_000).toISOString() };

/** A listed, priced fixture: what the trust checks read. */
function priced(id, extra = {}) {
  return {
    id,
    completed: false,
    home: { name: `Home ${id}`, logo: 'home.png' },
    away: { name: `Away ${id}`, logo: 'away.png' },
    books: [{ book: 'SportyBet', home: 2.1, draw: 3.2, away: 3.4 }],
    market: { averageMargin: 0.05, consensus: { home: 0.48, draw: 0.31, away: 0.29 } },
    ...extra,
  };
}

/** A listed fixture the feed did not price. */
function unpriced(id) {
  return {
    id,
    completed: false,
    home: { name: 'H', logo: null },
    away: { name: 'A', logo: null },
    books: [],
    market: null,
  };
}

const report = (trust, pricedEvents = 1) => ({ key: 'x', trust: { trust, pricedEvents } });

/* --------------------------------------------------------------- checks */

test('the published trust thresholds are the ones the verdict uses', () => {
  assert.equal(ODDS_RULES.TRUST_MIN_PRICED_SHARE, 0.5);
  assert.equal(ODDS_RULES.TRUST_MIN_PRICED_EVENTS, 1);
  assert.equal(ODDS_RULES.TRUST_MAX_MARGIN, 0.1);
  assert.equal(ODDS_RULES.TRUST_MIN_LOGO_SHARE, 0.5);
  assert.equal(ODDS_RULES.TRUST_MAX_STALENESS_MS, 30 * 60 * 1000);
  assert.equal(ODDS_RULES.TRUST_MIN_PASS_RATE, 0.6);
  assert.equal(ODDS_RULES.TRUST_MIN_PRICED_TOTAL, 3);
});

test('half the listed fixtures priced passes, one below fails on coverage', () => {
  const half = leagueTrust([priced('a'), unpriced('b')], FRESH);
  assert.equal(half.trust, 'ok');
  assert.equal(half.listedEvents, 2);
  assert.equal(half.pricedEvents, 1);
  assert.equal(half.pricedShare, 0.5);

  const low = leagueTrust([priced('a'), unpriced('b'), unpriced('c')], FRESH);
  assert.equal(low.trust, 'untrusted');
  assert.equal(low.failed, 'priced_coverage');
});

test('a league with nothing priced is untrusted before any share is computed', () => {
  const verdict = leagueTrust([unpriced('a'), unpriced('b')], FRESH);
  assert.equal(verdict.trust, 'untrusted');
  assert.equal(verdict.failed, 'no_priced_events');
  assert.equal(verdict.pricedEvents, 0);
});

test('a 10% average margin passes and 11% fails, and the mean is reported', () => {
  const edge = leagueTrust([priced('a', { market: { averageMargin: 0.1 } })], FRESH);
  assert.equal(edge.trust, 'ok');
  assert.equal(edge.averageMargin, 0.1);

  const thin = leagueTrust(
    [priced('a', { market: { averageMargin: 0.11 } }), priced('b', { market: { averageMargin: 0.11 } })],
    FRESH,
  );
  assert.equal(thin.trust, 'untrusted');
  assert.equal(thin.failed, 'price_quality');
  assert.equal(thin.averageMargin, 0.11);
});

test('a priced fixture with no margin cannot clear the price-quality check', () => {
  const verdict = leagueTrust([priced('a', { market: { consensus: {} } })], FRESH);
  assert.equal(verdict.failed, 'price_quality');
  assert.equal(verdict.averageMargin, null);
});

test('half the crests resolved passes; none resolved fails on crest coverage', () => {
  const half = leagueTrust([priced('a'), priced('b', { away: { name: 'A', logo: null } })], FRESH);
  assert.equal(half.trust, 'ok');
  assert.equal(half.logoShare, 0.5);

  const bare = leagueTrust([priced('a', { home: { name: 'H', logo: null }, away: { name: 'A', logo: null } })], FRESH);
  assert.equal(bare.trust, 'untrusted');
  assert.equal(bare.failed, 'crest_coverage');
});

test('an unavailable logo index is reported as unchecked, not enforced', () => {
  const bare = [priced('a', { home: { name: 'H', logo: null }, away: { name: 'A', logo: null } })];
  const unchecked = leagueTrust(bare, { ...FRESH, crestsAvailable: false });
  assert.equal(unchecked.trust, 'ok');
  assert.equal(unchecked.crestsChecked, false);
  assert.equal(unchecked.logoShare, 0, 'coverage is still reported');

  // When the index did load, the same fixtures still fail the check.
  const enforced = leagueTrust(bare, FRESH);
  assert.equal(enforced.trust, 'untrusted');
  assert.equal(enforced.failed, 'crest_coverage');
  assert.equal(enforced.crestsChecked, true);
});

test('a feed older than 30 minutes is untrusted, and a missing timestamp cannot be cleared', () => {
  const stale = leagueTrust([priced('a')], {
    now: NOW,
    updatedAt: new Date(NOW - 31 * 60_000).toISOString(),
  });
  assert.equal(stale.trust, 'untrusted');
  assert.equal(stale.failed, 'stale_feed');
  assert.equal(stale.stalenessMs, 31 * 60_000);

  const recent = leagueTrust([priced('a')], { now: NOW, updatedAt: new Date(NOW - 29 * 60_000).toISOString() });
  assert.equal(recent.trust, 'ok');

  const unknown = leagueTrust([priced('a')], { now: NOW });
  assert.equal(unknown.trust, 'untrusted');
  assert.equal(unknown.failed, 'stale_feed');
});

test('completed fixtures are not listed, so an empty slate is judged on what is upcoming', () => {
  const verdict = leagueTrust([priced('a'), { ...unpriced('b'), completed: true }, unpriced('c')], FRESH);
  assert.equal(verdict.listedEvents, 2);
  assert.equal(verdict.pricedEvents, 1);
});

/* ----------------------------------------------------------- escalation */

test('9 of 15 passing is exactly the 0.6 rate and does not widen', () => {
  const rows = [...Array(9)].map(() => report('ok', 4)).concat([...Array(6)].map(() => report('untrusted', 0)));
  const gate = escalationDecision(rows);
  assert.equal(gate.passRate, 0.6);
  assert.equal(gate.pricedTotal, 36);
  assert.equal(gate.widen, false);
  assert.equal(gate.reason, null);
});

test('8 of 15 passing widens on the pass rate', () => {
  const rows = [...Array(8)].map(() => report('ok', 4)).concat([...Array(7)].map(() => report('untrusted', 0)));
  const gate = escalationDecision(rows);
  assert.equal(gate.widen, true);
  assert.equal(gate.reason, 'trusted_pass_rate');
});

test('a full pass rate with fewer than three priced fixtures still widens', () => {
  const gate = escalationDecision([...Array(15)].map(() => report('ok', 0)));
  assert.equal(gate.passRate, 1);
  assert.equal(gate.pricedTotal, 0);
  assert.equal(gate.widen, true);
  assert.equal(gate.reason, 'trusted_priced_total');
});

test('an untrusted row that is not shaped like a pack is simply not counted', () => {
  const gate = escalationDecision([{ key: 'a', trust: 'ok', pricedEvents: 5 }]);
  assert.equal(gate.passRate, 1);
  assert.equal(gate.pricedTotal, 5);
  assert.equal(gate.widen, false);
});

/* ---------------------------------------------------------- the feed API */

/**
 * Every league answers with one priced fixture, and ESPN answers with the two
 * crests those fixtures name. That is a healthy trusted card, so the default
 * scope must stay on the 15 trusted leagues.
 */
function stubHealthyFeed() {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      const tournament = url.searchParams.get('tournamentId') || 'unknown';
      return jsonResponse({
        data: {
          tournaments: [
            {
              events: [
                {
                  eventId: `sr:match:${tournament}`,
                  homeTeamName: 'Home',
                  awayTeamName: 'Away',
                  estimateStartTime: Date.now() + 60 * 60_000,
                  markets: [
                    {
                      id: '1',
                      outcomes: [
                        { desc: 'Home', odds: '2.10' },
                        { desc: 'Draw', odds: '3.20' },
                        { desc: 'Away', odds: '3.40' },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/teams')) {
      return jsonResponse({
        sports: [
          {
            leagues: [
              {
                teams: [
                  { team: { displayName: 'Home', logo: 'home.png' } },
                  { team: { displayName: 'Away', logo: 'away.png' } },
                ],
              },
            ],
          },
        ],
      });
    }
    return jsonResponse({});
  };
  return () => {
    globalThis.fetch = original;
  };
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('the default card is the trusted tier and carries a verdict per league', async () => {
  const restore = stubHealthyFeed();
  try {
    const response = await worker.fetch(new Request('https://sa.test/api/odds?sport=all'), {});
    assert.equal(response.status, 200);
    const body = await response.json();

    assert.equal(body.scope.requested, 'trusted');
    assert.equal(body.scope.tierUsed, 'trusted');
    assert.equal(body.scope.passRate, 1);
    assert.equal(body.scope.pricedTotal, 15);
    assert.equal(body.scope.widenReason, null);

    assert.equal(body.scope.leagues.length, 15);
    assert.ok(body.scope.leagues.every((row) => row.trust === 'ok' && row.failed === undefined));
    assert.ok(body.scope.leagues.every((row) => row.pricedEvents === 1 && row.listedEvents === 1));
    assert.ok(body.scope.leagues.every((row) => row.averageMargin > 0.08 && row.averageMargin < 0.09));
    assert.ok(!body.scope.leagues.some((row) => row.key === 'poland'));

    assert.equal(body.listedEvents, 15);
    assert.equal(body.pricedEvents, 15);
    assert.equal(body.events.length, 15);
    assert.ok(body.events.every((event) => event.books.length && event.market));
  } finally {
    restore();
  }
});

test('scope=all is the explicit 23-league sweep and reports every verdict', async () => {
  const restore = stubHealthyFeed();
  try {
    const body = await (await worker.fetch(new Request('https://sa.test/api/odds?sport=all&scope=all'), {})).json();
    assert.equal(body.scope.requested, 'all');
    assert.equal(body.scope.tierUsed, 'all');
    assert.equal(body.scope.passRate, null);
    assert.equal(body.scope.leagues.length, 23);
    assert.ok(body.scope.leagues.some((row) => row.key === 'poland'));
    assert.equal(body.events.length, 23);
  } finally {
    restore();
  }
});

test('an explicit scope=trusted is the same card as no scope at all', async () => {
  const restore = stubHealthyFeed();
  try {
    const body = await (await worker.fetch(new Request('https://sa.test/api/odds?sport=all&scope=trusted'), {})).json();
    assert.equal(body.scope.requested, 'trusted');
    assert.equal(body.scope.tierUsed, 'trusted');
    assert.equal(body.scope.leagues.length, 15);
  } finally {
    restore();
  }
});

test('an unknown scope is rejected before any feed is contacted', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('No provider may be called for an invalid scope');
  };
  try {
    const response = await worker.fetch(new Request('https://sa.test/api/odds?sport=all&scope=everything'), {});
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /scope=trusted or scope=all/i);
  } finally {
    globalThis.fetch = original;
  }
});

// A single-league request cannot share a process with the sweeps above:
// loadEvents memoises a league's fixtures with their crests already attached,
// so this verdict lives in league-single.test.mjs.
