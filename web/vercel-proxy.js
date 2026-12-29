import worker from './worker.js';
import { createVercelRateLimiters } from './vercel-rate-limit.js';

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://a.espncdn.com https://site.api.espn.com https://media.api-sports.io; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'cross-origin-opener-policy': 'same-origin',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

export function createProxyHandler({
  environment = process.env,
  workerFetch = worker.fetch,
  redisFetch = globalThis.fetch,
} = {}) {
  let rateLimiters;
  try {
    rateLimiters = createVercelRateLimiters(environment, redisFetch);
  } catch {
    console.error('Vercel rate limiter configuration is invalid');
    rateLimiters = null;
  }

  return async function proxy(request) {
    const headers = new Headers(request.headers);
    const clientIp = request.headers.get('x-vercel-forwarded-for') || request.headers.get('x-forwarded-for');
    headers.set('cf-connecting-ip', clientIp ? clientIp.split(',')[0].trim() : 'unknown-client');

    const proxiedRequest = new Request(request, { headers });
    const workerEnvironment = {
      GROQ_API_KEY: environment.GROQ_API_KEY,
      GROQ_MODEL: environment.GROQ_MODEL,
      GROQ_FALLBACK_MODEL: environment.GROQ_FALLBACK_MODEL,
      GROQ_VISION_MODEL: environment.GROQ_VISION_MODEL,
      GEMINI_API_KEY: environment.GEMINI_API_KEY,
      GEMINI_MODEL: environment.GEMINI_MODEL,
      OPENROUTER_API_KEY: environment.OPENROUTER_API_KEY,
      OPENROUTER_MODEL: environment.OPENROUTER_MODEL,
      AI_PROVIDERS: environment.AI_PROVIDERS,
      AI_DAILY_CAP: environment.AI_DAILY_CAP,
      CANARY_WEBHOOK_URL: environment.CANARY_WEBHOOK_URL,
      TELEGRAM_BOT_TOKEN: environment.TELEGRAM_BOT_TOKEN,
      ODDS_API_KEY: environment.ODDS_API_KEY,
      ODDS_REGIONS: environment.ODDS_REGIONS,
      // Tipster records share the rate limiter's Upstash database.
      UPSTASH_REDIS_REST_URL: environment.UPSTASH_REDIS_REST_URL,
      UPSTASH_REDIS_REST_TOKEN: environment.UPSTASH_REDIS_REST_TOKEN,
      CRON_SECRET: environment.CRON_SECRET,
      // Live match centre and alerts (all optional).
      API_FOOTBALL_KEY: environment.API_FOOTBALL_KEY,
      VAPID_PUBLIC_KEY: environment.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: environment.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: environment.VAPID_SUBJECT,
      ...rateLimiters,
      REQUIRE_RATE_LIMITING: true,
    };

    const response = await workerFetch(proxiedRequest, workerEnvironment);
    const responseHeaders = new Headers(response.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (!responseHeaders.has(name)) responseHeaders.set(name, value);
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });
  };
}

export default createProxyHandler();
