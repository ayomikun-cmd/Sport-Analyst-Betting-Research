#!/usr/bin/env node
/**
 * Checks the Groq API key in the environment (npm run check-ai loads .env)
 * and that the configured model is available. Never prints the key.
 *
 * Exit codes: 0 all good, 1 no key, 2 key rejected, 3 model unavailable,
 * 4 provider unreachable.
 */
const key = process.env.GROQ_API_KEY || '';
const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';

console.log('Groq API check\n');
console.log(`  model     ${model}`);
if (!key) {
  console.log('  FAIL GROQ_API_KEY is not set.');
  console.log('\nAdd it with: npm run set-key');
  process.exit(1);
}
console.log(`  key       present, ${key.length} chars\n`);

// Groq answers 404 on /models/<id> even for models the key can call, so check
// the model list instead of the single-model endpoint.
let res;
try {
  res = await fetch('https://api.groq.com/openai/v1/models', {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20_000),
  });
} catch {
  console.log('  FAIL could not reach api.groq.com.');
  process.exit(4);
}
if (res.status === 401 || res.status === 403) {
  console.log('  FAIL the key was rejected.');
  process.exit(2);
}
if (!res.ok) {
  console.log(`  FAIL Groq answered ${res.status}.`);
  process.exit(4);
}
let ids = [];
try {
  ids = ((await res.json()).data || []).map((entry) => entry.id);
} catch {
  console.log('  FAIL Groq sent a response that is not JSON.');
  process.exit(4);
}
if (!ids.includes(model)) {
  console.log(`  FAIL model ${model} is not available to this key.`);
  console.log(`       Available: ${ids.join(', ') || '(none)'}`);
  process.exit(3);
}
console.log(`  ok   key accepted; ${model} is available`);
