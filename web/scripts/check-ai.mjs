#!/usr/bin/env node
/**
 * Checks the Claude API key in the environment (npm run check-ai loads .env)
 * and that the configured model is available. Never prints the key.
 *
 * Exit codes: 0 all good, 1 no key, 2 key rejected, 3 model unavailable,
 * 4 provider unreachable.
 */
import Anthropic from '@anthropic-ai/sdk';

const key = process.env.ANTHROPIC_API_KEY || '';
const model = process.env.ANTHROPIC_MODEL || 'claude-opus-5-5';

console.log('Claude API check\n');
console.log(`  model     ${model}`);
if (!key) {
  console.log('  FAIL ANTHROPIC_API_KEY is not set.');
  console.log('\nAdd it with: npm run set-key');
  process.exit(1);
}
console.log(`  key       present, ${key.length} chars\n`);

const client = new Anthropic({ apiKey: key, maxRetries: 0, timeout: 20_000 });
try {
  const info = await client.models.retrieve(model);
  console.log(`  ok   key accepted; ${info.display_name || model} is available`);
  process.exit(0);
} catch (error) {
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    console.log('  FAIL the key was rejected.');
    process.exit(2);
  }
  if (error instanceof Anthropic.NotFoundError) {
    console.log(`  FAIL model ${model} is not available to this key.`);
    process.exit(3);
  }
  if (error instanceof Anthropic.APIConnectionError) {
    console.log('  FAIL could not reach api.anthropic.com.');
    process.exit(4);
  }
  console.log(`  FAIL ${error.message}`);
  process.exit(4);
}
