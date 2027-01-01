import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { NO_ANSWER, request } from '../public/request.js';

const PUBLIC = new URL('../public/', import.meta.url);

test('the saved copy of the app holds every script and style it needs', async () => {
  const worker = await readFile(new URL('sw.js', PUBLIC), 'utf8');
  const files = (await readdir(PUBLIC)).filter((name) => /\.(js|css)$/.test(name) && name !== 'sw.js');
  for (const name of files) assert.ok(worker.includes(`'/${name}'`), `${name} is missing from SHELL in sw.js`);
});

test('a read that is never answered ends with words a person can act on', async (t) => {
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('too slow', 'TimeoutError')));
  t.mock.method(globalThis, 'fetch', async (_path, options) => options.signal.throwIfAborted());
  await assert.rejects(request('/api/feed'), { message: NO_ANSWER });
});

test('a build may take its time, and the server says what went wrong in its own words', async (t) => {
  let sent;
  t.mock.method(globalThis, 'fetch', async (_path, options) => {
    sent = options;
    return Response.json({ error: 'No such code' }, { status: 404 });
  });
  await assert.rejects(request('/api/slip', { method: 'POST' }), { message: 'No such code' });
  assert.equal(sent.signal, undefined);
});
