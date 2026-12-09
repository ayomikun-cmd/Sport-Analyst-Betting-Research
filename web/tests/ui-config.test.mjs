import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker from '../worker.js';
import {
  exportRecordPayload,
  mergeRecords,
  normalizeRecords,
  parseRecordExport,
  recordMetrics,
} from '../public/record-store.js';

test('Groq model defaults are consistent', async () => {
  const [envExample, setKey, worker, proxy] = await Promise.all([
    readFile('.env.example', 'utf8'),
    readFile('scripts/set-key.mjs', 'utf8'),
    readFile('worker.js', 'utf8'),
    readFile('vercel-proxy.js', 'utf8'),
  ]);
  for (const text of [envExample, setKey, worker]) assert.match(text, /openai\/gpt-oss-120b/);
  for (const text of [envExample, setKey, proxy]) assert.match(text, /GROQ_API_KEY/);
  for (const text of [worker, proxy]) assert.doesNotMatch(text, /OPENAI_API_KEY|ANTHROPIC_API_KEY|@anthropic-ai/);
});

test('no Cloudflare deploy path remains', async () => {
  const [workflow, pkg] = await Promise.all([
    readFile('../.github/workflows/web.yml', 'utf8'),
    readFile('package.json', 'utf8'),
  ]);
  assert.doesNotMatch(workflow, /wrangler|CLOUDFLARE/);
  assert.doesNotMatch(pkg, /wrangler/);
});

test('mobile and accessible navigation are present', async () => {
  const [html, app] = await Promise.all([readFile('public/index.html', 'utf8'), readFile('public/app.js', 'utf8')]);

  assert.match(html, /class="skip-link"/);
  assert.match(html, /aria-label="Primary navigation"/);
  assert.match(html, /class="mobile-nav"/);
  assert.match(html, /id="main-content"/);
  const primaryNav = html.match(/<nav[^>]*id="nav"[^>]*>([\s\S]*?)<\/nav>/)?.[1] || '';
  assert.match(primaryNav, /href="#feed"[^>]*>Fixtures/);
  assert.doesNotMatch(primaryNav, /href="#(?:build|research)"/);
  assert.doesNotMatch(html, /id="(?:build|research|build-run|research-form)"/);
  assert.match(app, /data-ask-event=/);
  assert.match(app, /\/api\/ask/);
  assert.doesNotMatch(app, /\/api\/research|build-run|research-form/);
  assert.match(app, /GROQ_API_KEY is not configured/);
  assert.doesNotMatch(app, /OPENAI_API_KEY/);
});

test('API failures do not expose a worker detail field', async () => {
  const worker = await readFile('worker.js', 'utf8');
  const catchHandler = worker.slice(worker.lastIndexOf('export default'));

  assert.doesNotMatch(catchHandler, /detail:/);
  assert.doesNotMatch(worker, /detail: String\(error\.message/);
  assert.match(catchHandler, /could not complete this request/);
});

test('worker adds security headers and hides internal exception details', async () => {
  const originalError = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args.join(' '));
  try {
    const response = await worker.fetch(new Request('https://sport-analyst.example/'), {
      ASSETS: {
        fetch: async () => {
          throw new Error('https://provider.test/data?apiKey=secret-value&token=token-value');
        },
      },
    });
    const body = await response.text();

    assert.equal(response.status, 500);
    assert.match(body, /could not complete this request/i);
    assert.doesNotMatch(body, /secret-value|token-value/);
    assert.doesNotMatch(logs.join(' '), /secret-value|token-value/);
    assert.match(logs.join(' '), /\[redacted\]/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  } finally {
    console.error = originalError;
  }
});

test('public conversion fails closed when its configured limiter is unavailable', async () => {
  const originalError = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args.join(' '));
  try {
    const response = await worker.fetch(
      new Request('https://sport-analyst.example/convert/sportybet-to-sportybet/ABCD1234.json'),
      {
        PUBLIC_RATE_LIMITER: {
          limit: async () => {
            throw new Error('limiter failed for apiKey=secret-value');
          },
        },
      },
    );
    const body = await response.json();

    assert.equal(response.status, 503);
    assert.match(body.error, /rate limiting is temporarily unavailable/i);
    assert.equal(response.headers.get('retry-after'), '60');
    assert.doesNotMatch(logs.join(' '), /secret-value/);
  } finally {
    console.error = originalError;
  }
});

test('record validation skips malformed and duplicate rows', () => {
  const valid = {
    id: 'one',
    slip: 'Home win',
    odds: 2,
    stake: 100,
    status: 'open',
    date: '2026-01-01T10:00:00Z',
  };
  const result = normalizeRecords([
    valid,
    valid,
    { ...valid, id: 'bad-odds', odds: Infinity },
    { ...valid, id: 'bad-status', status: 'pending' },
  ]);

  assert.deepEqual(
    result.records.map((row) => row.id),
    ['one'],
  );
  assert.equal(result.skipped, 3);
});

test('record import merges by id without replacing existing entries', () => {
  const current = [
    {
      id: 'same',
      slip: 'Existing slip',
      odds: 2,
      stake: 100,
      status: 'open',
      date: '2026-01-01T10:00:00Z',
    },
  ];
  const incoming = [
    { ...current[0], slip: 'Changed by imported file' },
    { ...current[0], id: 'new', slip: 'Imported slip' },
  ];
  const payload = exportRecordPayload(incoming, '2026-01-02T00:00:00Z');
  const imported = parseRecordExport(JSON.stringify(payload));
  const merged = mergeRecords(current, imported.records);

  assert.equal(merged.records.length, 2);
  assert.equal(merged.records.find((row) => row.id === 'same').slip, 'Existing slip');
  assert.equal(merged.skipped, 1);
});

test('settled ROI excludes open stakes while total staked includes them', () => {
  const rows = [
    { id: 'open', slip: 'Open', odds: 2, stake: 100, status: 'open', date: '2026-01-01T00:00:00Z' },
    { id: 'won', slip: 'Won', odds: 3, stake: 100, status: 'won', date: '2026-01-02T00:00:00Z' },
    { id: 'lost', slip: 'Lost', odds: 2, stake: 50, status: 'lost', date: '2026-01-03T00:00:00Z' },
  ];
  const metrics = recordMetrics(rows);

  assert.equal(metrics.totalStaked, 250);
  assert.equal(metrics.settledStaked, 150);
  assert.equal(metrics.profit, 150);
  assert.equal(metrics.roi, 100);
});

test('configured rate limiters reject with 429 before route work', async () => {
  const calls = [];
  const limiter = {
    limit: async (input) => {
      calls.push(input);
      return { success: false };
    },
  };
  const response = await worker.fetch(
    new Request('https://sport-analyst.example/api/health', {
      headers: { 'CF-Connecting-IP': '203.0.113.8' },
    }),
    { API_RATE_LIMITER: limiter },
  );
  const body = await response.json();

  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
  assert.match(body.error, /wait a minute/i);
  assert.deepEqual(calls, [{ key: '203.0.113.8:/api/health' }]);
});

test('health reports which rate-limit bindings are configured', async () => {
  const response = await worker.fetch(new Request('https://sport-analyst.example/api/health'), {
    API_RATE_LIMITER: { limit: async () => ({ success: true }) },
    AI_RATE_LIMITER: {},
    PUBLIC_RATE_LIMITER: {},
    MINT_RATE_LIMITER: {},
  });
  const body = await response.json();

  assert.deepEqual(body.rateLimiting, { api: true, ai: true, publicConversion: true, mint: true });
});

test('AI routes use the additional AI rate limit', async () => {
  const calls = [];
  const response = await worker.fetch(
    new Request('https://sport-analyst.example/api/ask', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.8', 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'Explain the market' }),
    }),
    {
      API_RATE_LIMITER: {
        limit: async (input) => {
          calls.push(['api', input]);
          return { success: true };
        },
      },
      AI_RATE_LIMITER: {
        limit: async (input) => {
          calls.push(['ai', input]);
          return { success: false };
        },
      },
    },
  );

  assert.equal(response.status, 429);
  assert.deepEqual(calls, [
    ['api', { key: '203.0.113.8:/api/ask' }],
    ['ai', { key: '203.0.113.8:/api/ask' }],
  ]);
});
