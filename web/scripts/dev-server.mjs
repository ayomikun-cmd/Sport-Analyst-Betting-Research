#!/usr/bin/env node
/**
 * Local dev server: serves public/ and sends API routes to the same handler
 * Vercel runs. No Vercel login needed.
 *
 *   npm run dev            # http://127.0.0.1:8787 (reads .env when present)
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import app from '../worker.js';
import { createMemoryStore } from '../tipsters.js';

const root = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const port = Number(process.env.PORT || 8787);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};
// Without Redis, records live in memory until the server stops.
const env = process.env.UPSTASH_REDIS_REST_URL ? process.env : { ...process.env, TIPSTER_STORE: createMemoryStore() };
const dynamic = /^\/(api|convert|go)\//;

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || `127.0.0.1:${port}`}`);
    if (dynamic.test(url.pathname)) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
      headers.set('x-forwarded-for', req.socket.remoteAddress || '127.0.0.1');
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
      const response = await app.fetch(new Request(url, { method: req.method, headers, body }), env);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    const path = normalize(join(root, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
    if (!path.startsWith(root)) throw Object.assign(new Error('forbidden'), { code: 'ENOENT' });
    const file = await readFile(path);
    res.writeHead(200, { 'content-type': types[extname(path)] || 'application/octet-stream' });
    res.end(file);
  } catch (error) {
    res.writeHead(error.code === 'ENOENT' || error.code === 'EISDIR' ? 404 : 500, { 'content-type': 'text/plain' });
    res.end(error.code === 'ENOENT' || error.code === 'EISDIR' ? 'Not found' : 'Server error');
  }
}).listen(port, '127.0.0.1', () => console.log(`Sport Analyst on http://127.0.0.1:${port}`));
