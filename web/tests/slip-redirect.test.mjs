import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

const ORIGIN = 'https://sport-analyst.example';

function slipRequest(code, init = {}) {
  return new Request(`${ORIGIN}/go/sportybet/${code}`, init);
}

test('a valid slip code redirects to the SportyBet share page', async () => {
  const response = await worker.fetch(slipRequest('PZ2XJC'), {});

  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get('location'),
    'https://www.sportybet.com/ng/?shareCode=PZ2XJC',
  );
  assert.equal(response.headers.get('cache-control'), 'no-store');

  // Codes are shared in lower case too, and the redirect should not hand the
  // bookie a spelling it will reject.
  const lower = await worker.fetch(slipRequest('pz2xjc'), {});
  assert.equal(lower.status, 302);
  assert.match(lower.headers.get('location'), /shareCode=PZ2XJC$/);
});

test('a malformed slip code is a 404, not a redirect to nowhere', async () => {
  const response = await worker.fetch(slipRequest('AB'), {});

  assert.equal(response.status, 404);
  assert.equal(response.headers.get('location'), null);
});

test('a non-GET slip request is rejected with 405', async () => {
  const response = await worker.fetch(
    slipRequest('PZ2XJC', { method: 'POST' }),
    {},
  );

  assert.equal(response.status, 405);
  assert.equal(response.headers.get('location'), null);
  assert.equal((await response.json()).error, 'Method not allowed');
});
