/**
 * Vercel Function entry. Every /api/*, /convert/* and /go/* request is
 * rewritten here (see vercel.json); static files in public/ are served by
 * Vercel directly. The handler itself lives in ../worker.js and only uses
 * web-standard Request/Response, so it runs unchanged on Vercel and in tests.
 */
import app from '../worker.js';

export const config = { maxDuration: 60 };

function originalRequest(request) {
  const url = new URL(request.url);
  const original = url.searchParams.get('__path');
  if (!original) return request;
  url.searchParams.delete('__path');
  url.pathname = original.startsWith('/') ? original : `/${original}`;
  return new Request(url, request);
}

async function handle(request) {
  return app.fetch(originalRequest(request), process.env);
}

export const GET = handle;
export const POST = handle;
export const HEAD = handle;
export const OPTIONS = handle;
