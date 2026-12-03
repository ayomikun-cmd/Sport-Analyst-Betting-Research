#!/usr/bin/env node
/**
 * Validates the AI provider configured in .env and lists the models the key can use.
 *
 *   npm run check-ai
 *
 * Reads OPENAI_API_KEY, AI_BASE_URL and AI_MODEL. Never prints the key itself.
 * Set ENV_FILE to target another file (used by tests).
 *
 * Exit codes: 0 all good, 1 no key, 2 key rejected, 3 model unavailable,
 * 4 provider unreachable.
 */
import { existsSync, readFileSync } from 'node:fs';

const file = process.env.ENV_FILE || '.env';

function readEnv(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const name = line
      .slice(0, eq)
      .replace(/^export\s+/, '')
      .trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[name] = value;
  }
  return out;
}

const pass = (t) => console.log(`  ok   ${t}`);
const fail = (t) => console.log(`  FAIL ${t}`);
const skip = (t) => console.log(`  --   ${t}`);

function describe(body) {
  const err = body?.error;
  if (!err) return body?.raw || JSON.stringify(body).slice(0, 160);
  return [err.code, err.type, err.message].filter(Boolean).join(' / ');
}

async function main() {
  const env = readEnv(file);
  const key = env.OPENAI_API_KEY || '';
  const model = env.AI_MODEL || '';
  const base = (env.AI_BASE_URL || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/, '');

  console.log(`Provider check (${file})\n`);

  if (!base) {
    fail('AI_BASE_URL is not set, so there is no endpoint to test.');
    console.log('\nSet it with: npm run set-key');
    return 1;
  }

  let host;
  try {
    host = new URL(base).host;
  } catch {
    fail(`AI_BASE_URL is not a valid URL: ${base}`);
    return 1;
  }

  console.log(`  endpoint  ${base}`);
  console.log(`  host      ${host}`);
  console.log(`  model     ${model || '(not set)'}`);

  if (!key) {
    fail('OPENAI_API_KEY is empty - nothing to test.');
    console.log('\nAdd it with: npm run set-key');
    return 1;
  }

  const looksTruncated = key.length < 24;
  console.log(`  key       present, ${key.length} chars${looksTruncated ? ' (suspiciously short)' : ''}\n`);

  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

  async function request(path, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const res = await fetch(`${base}${path}`, { ...init, signal: controller.signal });
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text.slice(0, 300) };
      }
      return { status: res.status, ok: res.ok, body };
    } catch (error) {
      return { status: 0, ok: false, body: { network: error.name } };
    } finally {
      clearTimeout(timer);
    }
  }

  // 1. Listing models proves the credential and shows what the key may call.
  console.log('Models available to this key:');
  const modelsRes = await request('/models', { headers });

  if (modelsRes.status === 0) {
    fail(`could not reach the provider (${modelsRes.body.network || 'network error'})`);
    console.log('\nCheck your connection or AI_BASE_URL, then retry.');
    return 4;
  }

  let modelIds = null;
  if (modelsRes.ok) {
    const list = modelsRes.body?.data || modelsRes.body?.models || [];
    modelIds = list
      .map((m) => (typeof m === 'string' ? m : m.id))
      .filter(Boolean)
      .sort();
    if (modelIds.length === 0) {
      skip('provider answered but returned no models');
    } else {
      for (const id of modelIds.slice(0, 40)) console.log(`  ${id === model ? '*' : ' '} ${id}`);
      if (modelIds.length > 40) console.log(`  ... and ${modelIds.length - 40} more`);
    }
  } else if (modelsRes.status === 401 || modelsRes.status === 403) {
    fail(`key rejected while listing models: ${describe(modelsRes.body)}`);
  } else {
    skip(`model listing not supported here (HTTP ${modelsRes.status})`);
  }

  // 2. A real completion is the only proof the configured model works.
  console.log('\nCompletion test:');
  const chatRes = await request('/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
      max_tokens: 8,
      temperature: 0,
    }),
  });

  if (chatRes.ok) {
    const reply = chatRes.body?.choices?.[0]?.message?.content ?? '';
    pass(`${model} replied ${JSON.stringify(reply.trim().slice(0, 40))}`);
  } else if (chatRes.status === 401 || chatRes.status === 403) {
    fail(`key rejected: ${describe(chatRes.body)}`);
    if (looksTruncated) {
      console.log(`\nThe key is only ${key.length} characters. Z.ai keys are id.secret pairs and`);
      console.log('run roughly 50-60 characters, so this looks like a partial copy.');
    }
    console.log('Re-copy the full key and run: npm run set-key');
    return 2;
  } else if (chatRes.status === 404 || /model/i.test(describe(chatRes.body))) {
    fail(`model "${model}" is not usable: ${describe(chatRes.body)}`);
    if (modelIds?.length) console.log('Pick one of the models listed above and set AI_MODEL.');
    return 3;
  } else if (chatRes.status === 429) {
    fail(`rate limited or out of credit: ${describe(chatRes.body)}`);
    return 3;
  } else {
    fail(`HTTP ${chatRes.status}: ${describe(chatRes.body)}`);
    return 3;
  }

  if (modelIds && !modelIds.includes(model)) {
    console.log(`\nNote: "${model}" was not in the model list, but the completion worked.`);
  }

  console.log('\nAll checks passed. Restart the dev server so the worker picks up any change.');
  return 0;
}

process.exitCode = await main();
