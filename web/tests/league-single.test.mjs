import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

/**
 * A single league is explicit: its verdict is reported, and the fixtures the
 * caller asked for are still returned even when that verdict is untrusted.
 *
 * This test lives in its own file because loadEvents memoises a league's
 * fixtures for the life of the process. Sharing a file with the multi-league
 * sweeps would serve this request a cached card that already carries crests,
 * which would quietly change what the crest check sees.
 */

function jsonResponse(value) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('a single league reports its verdict without hiding the fixtures asked for', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      return jsonResponse({
        data: {
          tournaments: [
            {
              events: [
                {
                  eventId: 'sr:match:9001',
                  homeTeamName: 'Alpha FC',
                  awayTeamName: 'Beta FC',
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
    // ESPN lists no teams here, so crest coverage cannot be measured at all.
    return jsonResponse({});
  };
  try {
    const body = await (await worker.fetch(new Request('https://sa.test/api/odds?sport=portugal&limit=1'), {})).json();
    assert.equal(body.events.length, 1, 'an explicit league request still returns its fixture');
    assert.equal(body.scope.requested, 'league');
    assert.equal(body.scope.tierUsed, 'widened');
    assert.equal(body.scope.pricedTotal, 1);
    assert.equal(body.scope.leagues[0].key, 'portugal');
    // A logo outage is reported, not enforced: the league is still trusted.
    assert.equal(body.scope.leagues[0].trust, 'ok');
    assert.equal(body.scope.leagues[0].crestsChecked, false);
    assert.equal(body.scope.leagues[0].logoShare, 0);
    assert.equal(body.scope.leagues[0].failed, undefined);
    assert.equal(body.listedEvents, 1);
    assert.equal(body.pricedEvents, 1);
  } finally {
    globalThis.fetch = original;
  }
});
