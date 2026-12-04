import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

/**
 * An ESPN team-list outage must not be read as "these leagues have no crests".
 * Prices are what the card is for, so a feed that prices every fixture keeps
 * its leagues trusted, crest coverage is reported as unchecked, and the card
 * does not empty out.
 *
 * Own file: the multi-league payload is memoised per scope for three minutes,
 * so a second sweep in the same process would never reach the stub below.
 */

function jsonResponse(value) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

function pricedEvent(tournamentId) {
  return {
    eventId: `sr:match:${tournamentId}`,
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
  };
}

test('a missing ESPN team list leaves the trusted card intact', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      return jsonResponse({ data: { tournaments: [{ events: [pricedEvent(url.searchParams.get('tournamentId'))] }] } });
    }
    // Team lists are down: every logo lookup comes back empty.
    if (url.pathname.endsWith('/teams')) return jsonResponse({});
    return jsonResponse({});
  };
  try {
    const response = await worker.fetch(new Request('https://sa.test/api/odds?sport=all'), {});
    assert.equal(response.status, 200);
    const body = await response.json();

    // The card is not emptied by a logo outage: prices are fine, so every
    // trusted league stays trusted and its fixtures are still offered.
    assert.equal(body.scope.tierUsed, 'trusted');
    assert.equal(body.scope.widenReason, null, 'a logo outage is not a reason to widen');
    assert.equal(body.scope.leagues.length, 15);
    assert.ok(
      body.scope.leagues.every((row) => row.trust === 'ok'),
      'no league is dropped on an unmeasurable crest check',
    );
    assert.equal(body.pricedEvents, 15);
    assert.equal(body.events.length, 15);

    // Crest coverage is still reported, and it says it was not checked.
    assert.ok(body.scope.leagues.every((row) => row.logoShare === 0));
    assert.ok(body.scope.leagues.every((row) => row.crestsChecked === false));
    assert.ok(body.scope.leagues.every((row) => row.failed === undefined));
  } finally {
    globalThis.fetch = original;
  }
});
