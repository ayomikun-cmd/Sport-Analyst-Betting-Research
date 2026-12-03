import assert from 'node:assert/strict';
import test from 'node:test';

import { setBusy } from '../public/ui-behavior.js';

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
