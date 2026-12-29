import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    // .wrangler is a leftover from the Cloudflare deploy: its dev bundles are
    // generated Worker code, not ours, and linting them hides real findings.
    ignores: ['node_modules/**', 'dist/**', '.wrangler/**'],
  },
  js.configs.recommended,
  {
    rules: {
      'no-unused-vars': ['error', { ignoreRestSiblings: true }],
    },
  },
  {
    files: [
      'worker.js',
      'tipsters.js',
      'tipster-feed.js',
      'pick-match.js',
      'telegram-bot.js',
      'ledger.js',
      'edit.js',
      'live.js',
      'push.js',
      'streak.js',
      'bonus.js',
      'draws.js',
      'cards.js',
      'nba.js',
      'value.js',
      'team-news.js',
      'public/sw.js',
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.serviceworker,
    },
  },
  {
    files: ['public/**/*.js'],
    ignores: ['public/sw.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.browser,
    },
  },
  {
    files: ['scripts/**/*.mjs', 'tests/**/*.mjs', 'eslint.config.js', 'vercel-*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
  },
  {
    // Parts of these run inside the page.
    files: ['tests/browser/*.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
];
