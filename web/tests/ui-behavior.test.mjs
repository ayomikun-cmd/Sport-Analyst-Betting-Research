import assert from 'node:assert/strict';
import test from 'node:test';

import { askHistory, setBusy } from '../public/ui-behavior.js';

function fakeButton(label) {
  const attributes = new Map();
  return {
    dataset: {},
    textContent: label,
    disabled: false,
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
    getAttribute: (name) => attributes.get(name) ?? null,
  };
}

test('busy UI state disables the button and restores its label', () => {
  const button = fakeButton('Research');

  setBusy(button, true, 'Loading research…');

  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'Loading research…');
  assert.equal(button.getAttribute('aria-busy'), 'true');

  setBusy(button, false);

  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Research');
  assert.equal(button.getAttribute('aria-busy'), null);
});

test('overlapping actions keep the button busy until every action finishes', () => {
  const button = fakeButton('Convert');

  setBusy(button, true, 'Converting…');
  setBusy(button, true, 'Checking…');
  setBusy(button, false);

  assert.equal(button.disabled, true);
  assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.equal(button.textContent, 'Checking…');

  setBusy(button, false);

  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute('aria-busy'), null);
  assert.equal(button.textContent, 'Convert');
});

test('Ask history carries compact slip context without serializing build payloads', () => {
  const history = askHistory([
    { role: 'user', content: 'Build this slip' },
    {
      role: 'assistant',
      content: 'Built the requested slip.',
      build: {
        target: 200,
        combined: 218.4,
        startDay: '2026-12-04',
        endDay: '2026-12-06',
        bookingCode: { code: 'SECRET-CODE' },
        picks: [{ event: 'Arsenal vs Chelsea', market: 'Match result', pick: 'Arsenal', price: 2.2 }],
        sportySelection: { eventId: 'private-provider-id' },
      },
    },
    { role: 'user', content: 'Which leg is weakest?' },
  ]);

  assert.deepEqual(
    history.map((message) => message.role),
    ['user', 'assistant'],
  );
  assert.match(history[1].content, /target 200/);
  assert.match(history[1].content, /Arsenal vs Chelsea: Match result Arsenal @2.20/);
  assert.doesNotMatch(history[1].content, /SECRET-CODE|private-provider-id|sportySelection/);
  assert.ok(history.every((message) => message.content.length <= 1400));
});
