#!/usr/bin/env node
/**
 * Safely writes an AI provider key into .env without echoing it.
 *
 *   npm run set-key          # prompts, input is hidden
 *   printf '%s\n' "$KEY" | npm run set-key --silent
 *
 * Set ENV_FILE to target another file (used by tests).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const file = process.env.ENV_FILE || '.env';
const isTTY = Boolean(process.stdin.isTTY);

async function askKey() {
  if (!isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8').trim();
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  process.stdout.write('Paste your Anthropic API key (input hidden), then press Enter: ');
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true; // suppress echo while typing
  try {
    return (await new Promise((resolve) => rl.question('', resolve))).trim();
  } finally {
    process.stdout.write = realWrite;
    rl.close();
    process.stdout.write('\n');
  }
}

const key = await askKey();

if (!key) {
  console.error('No key entered - nothing written.');
  process.exit(1);
}
if (/\s/.test(key)) {
  console.error('That value contains whitespace, so it is not a single API key. Nothing written.');
  process.exit(1);
}

const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
let replaced = false;

const updated = lines.map((line) => {
  if (/^\s*(?:export\s+)?ANTHROPIC_API_KEY\s*=/.test(line)) {
    replaced = true;
    return `ANTHROPIC_API_KEY=${key}`;
  }
  return line;
});

if (!replaced) updated.push(`ANTHROPIC_API_KEY=${key}`);

const defaults = [
  ['ANTHROPIC_MODEL', 'claude-opus-5-5'],
  ['ODDS_REGIONS', 'uk,eu'],
];
for (const [name, value] of defaults) {
  if (!updated.some((line) => line.startsWith(`${name}=`))) updated.push(`${name}=${value}`);
}

writeFileSync(file, `${updated.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
console.log(`Saved key (${key.length} chars) to ${file}.`);
console.log('Restart `npm run dev` so it reloads .env. On Vercel, add ANTHROPIC_API_KEY under Project Settings → Environment Variables.');
