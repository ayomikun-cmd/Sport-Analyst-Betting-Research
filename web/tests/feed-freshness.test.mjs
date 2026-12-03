import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { oddsSnapshot } from '../public/feed-state.js';

test('odds snapshot labels distinguish recent, stale, and unavailable prices', () => {
  const now = Date.parse('2026-04-04T12:00:00Z');

  assert.equal(oddsSnapshot(new Date(now - 5 * 60_000).toISOString(), now).state, 'current');
  assert.equal(oddsSnapshot(new Date(now - 11 * 60_000).toISOString(), now).state, 'stale');
  assert.equal(oddsSnapshot('', now).state, 'unknown');
  assert.equal(oddsSnapshot(new Date(now + 2 * 60_000).toISOString(), now).state, 'unknown');
});

test('feed response timestamps stay tied to the cached odds snapshot', async () => {
  const originalFetch = globalThis.fetch;
  const capturedAt = Date.now();
  let sportFeedRequests = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/pcUpcomingEvents')) {
      sportFeedRequests += 1;
      return new Response(
        JSON.stringify({
          data: {
            tournaments: [
              {
                events: [
                  {
                    eventId: 'sr:match:990001',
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
        }),
      );
    }
    return new Response('{}');
  };

  try {
    const request = () => worker.fetch(new Request('https://sa.test/api/odds?sport=epl&limit=1'), {});
    const first = await (await request()).json();
    const second = await (await request()).json();

    assert.equal(first.events.length, 1);
    assert.equal(first.updated, first.events[0].oddsUpdated);
    assert.equal(second.updated, first.updated);
    assert.equal(sportFeedRequests, 1);
    assert.ok(Date.parse(first.updated) >= capturedAt);
    assert.ok(Date.parse(first.updated) <= Date.now());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('invalid feed limits are rejected before contacting an odds provider', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Provider must not be called for invalid limits');
  };

  try {
    const response = await worker.fetch(new Request('https://sa.test/api/odds?sport=epl&limit=1.5'), {});
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /positive whole number/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
