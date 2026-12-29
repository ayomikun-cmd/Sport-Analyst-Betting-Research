import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import worker from '../worker.js';
import { createMemoryStore } from '../tipsters.js';
import { codeInText } from '../public/shared.js';

test('a code is found in shared text, and nothing is guessed', () => {
  assert.equal(codeInText('My slip https://www.sportybet.com/ng/?shareCode=pbbwpe&c=ng'), 'PBBWPE');
  assert.equal(codeInText('Bet9ja code 677QTTF, good luck'), '677QTTF');
  assert.equal(codeInText('ABC123 or DEF456'), null);
  assert.equal(codeInText('ABC123 again ABC123'), 'ABC123');
  assert.equal(codeInText('WINNER TONIGHT 2026'), null);
  assert.equal(codeInText(null), null);
});

test('the service worker keeps what was shared and opens Convert', async () => {
  const kept = new Map();
  const handlers = {};
  const cache = { put: async (key, response) => kept.set(key, response) };
  const scope = {
    addEventListener: (name, handler) => (handlers[name] = handler),
    location: new URL('https://sa.test/'),
  };
  vm.runInNewContext(await readFile(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: scope,
    caches: { open: async () => cache, delete: async () => kept.clear() },
    URL,
    File,
    Promise,
    Response: Object.assign(
      function (body, init) {
        return new Response(body, init);
      },
      {
        redirect: (to, status) => ({ to, status }),
        error: () => Response.error(),
      },
    ),
  });
  const share = async (form) => {
    let answer;
    const request = { method: 'POST', url: 'https://sa.test/share', formData: async () => form };
    handlers.fetch({ request, respondWith: (value) => (answer = value) });
    return answer;
  };
  const form = new FormData();
  form.append('text', 'code 677QTTF');
  form.append('pictures', new File(['x'], 'slip.jpg', { type: 'image/jpeg' }));
  const answer = await share(form);
  assert.deepEqual([answer.to, answer.status], ['/?shared=1#scan', 303]);
  assert.match(await kept.get('/shared/text').text(), /677QTTF/);
  assert.equal(kept.get('/shared/0').headers.get('content-type'), 'image/jpeg');
});

test('a backup reads the picture when Groq is used up, and the same picture is read once', async (t) => {
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    asked.push([new URL(url).hostname, body.max_tokens ?? body.max_completion_tokens]);
    if (/groq/.test(url))
      return new Response('Rate limit reached', { status: 429, headers: { 'retry-after': '9000' } });
    return Response.json({
      choices: [{ message: { content: 'Arsenal | Chelsea | 30 Dec 20:00 | 1X2 | Home | 1.80\nTOTAL | 1.80 | 1' } }],
    });
  });
  const env = { GROQ_API_KEY: 'test', GEMINI_API_KEY: 'test', TIPSTER_STORE: createMemoryStore() };
  const read = async () =>
    (
      await worker.fetch(
        new Request('https://sa.test/api/slip-picture', {
          method: 'POST',
          headers: { origin: 'https://sa.test', 'content-type': 'application/json' },
          body: JSON.stringify({ image: `data:image/png;base64,${Buffer.from('backup picture').toString('base64')}` }),
        }),
        env,
      )
    ).json();
  assert.equal((await read()).legs[0].home, 'Arsenal');
  assert.equal(asked.length, 2);
  // A thinking model needs room to think as well as to answer.
  assert.ok(asked[1][1] > 2000);
  assert.equal((await read()).legs[0].home, 'Arsenal');
  assert.equal(asked.length, 2);
});
