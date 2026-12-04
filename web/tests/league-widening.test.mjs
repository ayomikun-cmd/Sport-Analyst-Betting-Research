import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

/**
 * A feed that lists fixtures but prices none of them. Every trusted league is
 * therefore untrusted, which is exactly the evidence the ladder is allowed to
 * act on. This lives in its own file because the feed loader memoises per league
 * for the life of the process, and a healthy card here would hide the widening.
 */
function stubPricelessFeed() {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      return new Response(JSON.stringify({ data: { tournaments: [{ events: [] }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return () => {
    globalThis.fetch = original;
  };
}

test('an unusable trusted card widens to the research-only leagues and says why', async () => {
  const restore = stubPricelessFeed();
  try {
    const response = await worker.fetch(new Request('https://sa.test/api/odds?sport=all'), {});
    assert.equal(response.status, 200);
    const body = await response.json();

    assert.equal(body.scope.requested, 'trusted');
    assert.equal(body.scope.tierUsed, 'widened');
    assert.equal(body.scope.passRate, 0);
    assert.equal(body.scope.pricedTotal, 0);
    assert.equal(body.scope.widenReason, 'trusted_pass_rate');

    // The widening is visible, not inferred: all 23 leagues were asked and each
    // one carries the check that failed.
    assert.equal(body.scope.leagues.length, 23);
    assert.ok(body.scope.leagues.some((row) => row.key === 'poland'));
    assert.ok(body.scope.leagues.every((row) => row.trust === 'untrusted'));
    assert.ok(body.scope.leagues.every((row) => row.failed === 'no_priced_events'));

    assert.equal(body.events.length, 0);
    assert.equal(body.pricedEvents, 0);
  } finally {
    restore();
  }
});

test('the explicit 23-league scope does not go through the ladder at all', async () => {
  const restore = stubPricelessFeed();
  try {
    const body = await (await worker.fetch(new Request('https://sa.test/api/odds?sport=all&scope=all'), {})).json();
    assert.equal(body.scope.requested, 'all');
    assert.equal(body.scope.tierUsed, 'all');
    assert.equal(body.scope.widenReason, null);
    assert.equal(body.scope.leagues.length, 23);
  } finally {
    restore();
  }
});
