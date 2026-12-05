import { createHash } from 'node:crypto';

const WINDOW_SECONDS = 60;
const DAY_SECONDS = 86_400;
// The mint ceiling is daily: creating a code and re-pricing a slip both read
// SportyBet's market trees, so one client cannot spend the whole upstream
// budget in a single session.
const RATE_LIMITS = {
  API_RATE_LIMITER: { limit: 120 },
  AI_RATE_LIMITER: { limit: 10 },
  PUBLIC_RATE_LIMITER: { limit: 20 },
  MINT_RATE_LIMITER: { limit: 60, windowSeconds: DAY_SECONDS },
};

const INCREMENT_SCRIPT =
  "local count = redis.call('INCR', KEYS[1]); " +
  "if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; " +
  'return count';

function parseRedisUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Upstash Redis URL must be an HTTPS REST endpoint without credentials or query parameters');
  }
  return url.toString().replace(/\/+$/, '');
}

export function createRedisRateLimiter({
  url,
  token,
  namespace,
  limit,
  windowSeconds = WINDOW_SECONDS,
  fetchImpl = globalThis.fetch,
}) {
  const endpoint = parseRedisUrl(url);
  if (
    !token ||
    !namespace ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    !Number.isInteger(windowSeconds) ||
    windowSeconds < 1
  ) {
    throw new Error('Invalid Redis rate limiter configuration');
  }
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');

  return {
    async limit({ key }) {
      if (typeof key !== 'string' || !key) throw new Error('A non-empty rate-limit key is required');
      const digest = createHash('sha256').update(key).digest('hex');
      const redisKey = `sport-analyst:${namespace}:${digest}`;
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(['EVAL', INCREMENT_SCRIPT, 1, redisKey, windowSeconds]),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`Upstash rate-limit request failed with status ${response.status}`);

      const payload = await response.json();
      const count = Number(payload?.result);
      if (!Number.isSafeInteger(count) || count < 1 || payload?.error) {
        throw new Error('Upstash returned an invalid rate-limit result');
      }
      return { success: count <= limit };
    },
  };
}

export function createVercelRateLimiters(environment = process.env, fetchImpl = globalThis.fetch) {
  const url = environment.UPSTASH_REDIS_REST_URL;
  const token = environment.UPSTASH_REDIS_REST_TOKEN;
  if (!url && !token) return null;
  if (!url || !token) throw new Error('Both Upstash Redis environment variables are required');

  return Object.fromEntries(
    Object.entries(RATE_LIMITS).map(([namespace, { limit, windowSeconds }]) => [
      namespace,
      createRedisRateLimiter({ url, token, namespace, limit, windowSeconds, fetchImpl }),
    ]),
  );
}
