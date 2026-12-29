import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker from '../worker.js';
import { normalizeRecords } from '../public/record-store.js';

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
  for (const [id, label] of [
    ['tipster-feed', 'Feed'],
    ['tipsters', 'Discover'],
    ['scan', 'Convert'],
    ['alerts', 'Alerts'],
    ['slips', 'Me'],
  ]) {
    assert.match(primaryNav, new RegExp(`href="#${id}"[^>]*>${label}`));
  }
  assert.doesNotMatch(primaryNav, /href="#(?:build|research)"/);
  assert.doesNotMatch(html, /id="(?:build|research|build-run|research-form)"/);
  assert.match(app, /data-ask-event=/);
  assert.match(app, /\/api\/ask/);
  assert.doesNotMatch(app, /\/api\/research|build-run|research-form/);
  assert.match(app, /AI chat is off right now/);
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

test('saved bets drop malformed and repeated rows', () => {
  const valid = { id: 'one', slip: 'Slip', odds: 2_500_000, stake: 100, status: 'open', date: '2026-01-01T10:00:00Z' };
  const rows = [valid, valid, { ...valid, id: 'b', odds: Infinity }, { ...valid, id: 'c', status: 'pending' }, null];
  assert.deepEqual(normalizeRecords(rows), [{ ...valid, date: '2026-01-01T10:00:00.000Z' }]);
  assert.deepEqual(normalizeRecords('broken'), []);
});

test('the page has no removed sections, and every menu link leads somewhere', async () => {
  const html = await readFile('public/index.html', 'utf8');
  const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]));
  for (const gone of ['lab', 'record', 'methodology', 'ledger']) assert.equal(ids.has(gone), false, gone);
  for (const [, target] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.has(target), target);
  // A page script that looks for an element that is gone would stop at that line.
  for (const file of [
    'app.js',
    'slips-ui.js',
    'edit-ui.js',
    'feed-ui.js',
    'install-ui.js',
    'sync-ui.js',
    'tipsters-ui.js',
    'live-ui.js',
    'views.js',
  ]) {
    const script = await readFile(`public/${file}`, 'utf8');
    for (const [, id] of script.matchAll(/\$\('#([a-z-]+)'\)[.\n]/g)) {
      assert.ok(ids.has(id) || script.includes(`id="${id}"`), `${file} looks for #${id}`);
    }
  }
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
