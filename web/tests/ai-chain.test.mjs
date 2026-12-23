import assert from 'node:assert/strict';
import test from 'node:test';
import { aiConfigured, aiProviders, aiText } from '../worker.js';

const reply = (text) =>
  new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test('only providers with a key join the chain, strongest first', () => {
  assert.equal(aiConfigured({}), false);
  assert.deepEqual(
    aiProviders({ GROQ_API_KEY: 'g' }).map((p) => p.id),
    ['groq'],
  );
  const all = {
    GROQ_API_KEY: 'g',
    GROQ_FALLBACK_MODEL: 'llama-3.1-8b-instant',
    GEMINI_API_KEY: 'm',
    OPENROUTER_API_KEY: 'o',
  };
  assert.deepEqual(
    aiProviders(all).map((p) => p.id),
    ['gemini', 'groq', 'groq-fallback', 'openrouter'],
  );
  assert.equal(aiProviders(all)[0].model, 'gemini-flash-latest');
  assert.equal(aiProviders(all)[3].model, 'openrouter/free');
  assert.deepEqual(
    aiProviders({ ...all, AI_PROVIDERS: 'groq, openrouter, nonsense' }).map((p) => p.id),
    ['groq', 'openrouter'],
  );
});

test('a rate-limited provider hands over to the next one at once', async () => {
  const calls = [];
  const text = await withFetch(
    async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push([new URL(url).host, body.model]);
      if (String(url).includes('googleapis')) return new Response('slow down', { status: 429 });
      return reply('from groq');
    },
    () =>
      aiText(
        { GEMINI_API_KEY: 'm', GROQ_API_KEY: 'g' },
        { system: 'sys', messages: [{ role: 'user', content: 'hi' }] },
      ),
  );
  assert.equal(text, 'from groq');
  assert.deepEqual(calls, [
    ['generativelanguage.googleapis.com', 'gemini-flash-latest'],
    ['api.groq.com', 'openai/gpt-oss-120b'],
  ]);
});

test('each provider gets its own token field and key', async () => {
  const seen = [];
  await assert.rejects(
    withFetch(
      async (url, init) => {
        seen.push({ host: new URL(url).host, auth: init.headers.authorization, body: JSON.parse(init.body) });
        return new Response('busy', { status: 429 });
      },
      () =>
        aiText(
          { GEMINI_API_KEY: 'm', GROQ_API_KEY: 'g', OPENROUTER_API_KEY: 'o' },
          { system: '', messages: [{ role: 'user', content: 'hi' }] },
        ),
    ),
    /Every AI provider is at its free-tier limit/,
  );
  assert.deepEqual(
    seen.map((s) => [s.host, s.auth]),
    [
      ['generativelanguage.googleapis.com', 'Bearer m'],
      ['api.groq.com', 'Bearer g'],
      ['openrouter.ai', 'Bearer o'],
    ],
  );
  assert.ok(seen[0].body.max_tokens > 0 && !('max_completion_tokens' in seen[0].body));
  assert.ok(seen[1].body.max_completion_tokens > 0 && !('max_tokens' in seen[1].body));
  assert.equal(seen[1].body.reasoning_effort, 'medium');
  assert.ok(!('reasoning_effort' in seen[2].body));
});

test('a network failure also moves on to the next provider', async () => {
  const text = await withFetch(
    async (url) => {
      if (String(url).includes('groq')) throw new Error('socket hang up');
      return reply('from openrouter');
    },
    () =>
      aiText(
        { GROQ_API_KEY: 'g', OPENROUTER_API_KEY: 'o' },
        { system: '', messages: [{ role: 'user', content: 'hi' }] },
      ),
  );
  assert.equal(text, 'from openrouter');
});

test('a rate limit is retried once when there is no other provider', async () => {
  let calls = 0;
  const text = await withFetch(
    async () => {
      calls += 1;
      return calls === 1 ? new Response('slow down', { status: 429 }) : reply('second try');
    },
    () => aiText({ GROQ_API_KEY: 'g' }, { system: '', messages: [{ role: 'user', content: 'hi' }] }),
  );
  assert.equal(text, 'second try');
  assert.equal(calls, 2);
});
