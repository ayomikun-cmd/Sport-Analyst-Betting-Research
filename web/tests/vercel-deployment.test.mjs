import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker from '../worker.js';
import { createProxyHandler } from '../vercel-proxy.js';
import { createRedisRateLimiter, createVercelRateLimiters } from '../vercel-rate-limit.js';

const ORIGIN = 'https://sport-analyst.example';

test('Vercel config serves only public assets and routes Worker endpoints through the adapter', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));

  assert.equal(config.outputDirectory, 'public');
  assert.equal(config.proxy.entrypoint, 'vercel-proxy.js');
  assert.deepEqual(config.proxy.matcher, ['/api/:path*', '/convert/:path*', '/go/:path*']);
});

function redisResponse(result, status = 200) {
  return new Response(JSON.stringify({ result }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('Redis rate limiter hashes client keys and enforces the configured cap', async () => {
  const requests = [];
  let count = 0;
  const limiter = createRedisRateLimiter({
    url: 'https://example.upstash.io',
    token: 'test-token',
    namespace: 'API_RATE_LIMITER',
    limit: 1,
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      count += 1;
      return redisResponse(count);
    },
  });

  assert.deepEqual(await limiter.limit({ key: '203.0.113.8:/api/ask' }), { success: true });
  assert.deepEqual(await limiter.limit({ key: '203.0.113.8:/api/ask' }), { success: false });
  assert.equal(requests.length, 2);
  assert.match(requests[0].options.body, /sport-analyst:API_RATE_LIMITER:[a-f0-9]{64}/);
  assert.doesNotMatch(requests[0].options.body, /203\.0\.113\.8/);
  assert.equal(requests[0].options.headers.authorization, 'Bearer test-token');
});

test('Redis rate limiter surfaces upstream and malformed-result failures', async () => {
  const makeLimiter = (fetchImpl) =>
    createRedisRateLimiter({
      url: 'https://example.upstash.io',
      token: 'test-token',
      namespace: 'API_RATE_LIMITER',
      limit: 10,
      fetchImpl,
    });

  await assert.rejects(
    makeLimiter(async () => new Response('unavailable', { status: 503 })).limit({ key: 'client' }),
    /status 503/,
  );
  await assert.rejects(
    makeLimiter(async () => redisResponse('not-a-count')).limit({ key: 'client' }),
    /invalid rate-limit result/,
  );
});

test('Vercel limiter configuration is optional locally but rejects incomplete credentials', () => {
  assert.equal(createVercelRateLimiters({}), null);
  assert.throws(
    () => createVercelRateLimiters({ UPSTASH_REDIS_REST_URL: 'https://example.upstash.io' }),
    /Both Upstash Redis environment variables are required/,
  );
  assert.throws(
    () =>
      createRedisRateLimiter({
        url: 'http://example.upstash.io',
        token: 'test-token',
        namespace: 'API_RATE_LIMITER',
        limit: 10,
      }),
    /HTTPS REST endpoint/,
  );
});

test('Vercel proxy passes paths, query strings, body, secrets, and trusted client IP to the Worker', async () => {
  let observed;
  const proxy = createProxyHandler({
    environment: {
      UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'test-token',
      OPENAI_API_KEY: 'ai-test-key',
      AI_BASE_URL: 'https://ai.example/v1',
      AI_MODEL: 'test-model',
      ODDS_API_KEY: 'odds-test-key',
      ODDS_REGIONS: 'uk,eu',
    },
    redisFetch: async () => redisResponse(1),
    workerFetch: async (request, env) => {
      observed = {
        url: request.url,
        method: request.method,
        body: await request.text(),
        ip: request.headers.get('cf-connecting-ip'),
        apiLimit: await env.API_RATE_LIMITER.limit({ key: 'client:/api/convert' }),
        aiLimit: env.AI_RATE_LIMITER,
        publicLimit: env.PUBLIC_RATE_LIMITER,
        aiKey: env.OPENAI_API_KEY,
        aiBaseUrl: env.AI_BASE_URL,
        aiModel: env.AI_MODEL,
        oddsKey: env.ODDS_API_KEY,
        oddsRegions: env.ODDS_REGIONS,
        required: env.REQUIRE_RATE_LIMITING,
      };
      return new Response('proxied', { status: 201 });
    },
  });
  const response = await proxy(
    new Request(`${ORIGIN}/api/convert?source=slip`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': '192.0.2.99',
        'x-forwarded-for': '203.0.113.8, 198.51.100.2',
      },
      body: '{"text":"sample"}',
    }),
  );

  assert.equal(response.status, 201);
  assert.equal(await response.text(), 'proxied');
  assert.equal(observed.url, `${ORIGIN}/api/convert?source=slip`);
  assert.equal(observed.method, 'POST');
  assert.equal(observed.body, '{"text":"sample"}');
  assert.equal(observed.ip, '203.0.113.8');
  assert.deepEqual(observed.apiLimit, { success: true });
  assert.ok(observed.aiLimit);
  assert.ok(observed.publicLimit);
  assert.equal(observed.aiKey, 'ai-test-key');
  assert.equal(observed.aiBaseUrl, 'https://ai.example/v1');
  assert.equal(observed.aiModel, 'test-model');
  assert.equal(observed.oddsKey, 'odds-test-key');
  assert.equal(observed.oddsRegions, 'uk,eu');
  assert.equal(observed.required, true);
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
});

test('Worker health stays available and API routes fail closed without Vercel Redis', async () => {
  const environment = { REQUIRE_RATE_LIMITING: true };
  const health = await worker.fetch(new Request(`${ORIGIN}/api/health`), environment);
  const healthBody = await health.json();

  assert.equal(health.status, 200);
  assert.deepEqual(healthBody.rateLimiting, { api: false, ai: false, publicConversion: false });

  const api = await worker.fetch(
    new Request(`${ORIGIN}/api/convert`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '1.50' }),
    }),
    environment,
  );
  assert.equal(api.status, 503);
  assert.equal(api.headers.get('retry-after'), '60');

  const publicConversion = await worker.fetch(
    new Request(`${ORIGIN}/convert/sportybet-to-sportybet/ABCD1234`),
    environment,
  );
  assert.equal(publicConversion.status, 503);
  assert.equal(publicConversion.headers.get('retry-after'), '60');
});

test('Worker returns service unavailable when Redis rejects a rate-limit operation', async () => {
  const response = await worker.fetch(
    new Request(`${ORIGIN}/api/settle`, { method: 'POST', headers: { origin: ORIGIN } }),
    {
      API_RATE_LIMITER: {
        limit: async () => {
          throw new Error('Redis unavailable');
        },
      },
    },
  );

  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '60');
  assert.match((await response.json()).error, /rate limiting is temporarily unavailable/i);
});
