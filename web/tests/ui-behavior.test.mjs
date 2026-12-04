import assert from 'node:assert/strict';
import test from 'node:test';

import {
  askConversationTitle,
  askHistory,
  parseAskConversations,
  serializeAskConversations,
  setBusy,
} from '../public/ui-behavior.js';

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

test('Ask history keeps the latest slip context after several follow-up turns', () => {
  const history = askHistory([
    { role: 'user', content: 'Build a mixed-sport slip' },
    {
      role: 'assistant',
      content: 'I built a shortlist.',
      build: {
        target: 20,
        combined: 22.4,
        picks: [{ event: 'Lakers vs Celtics', market: 'Moneyline', pick: 'Lakers', price: 2.2 }],
      },
    },
    { role: 'user', content: 'Why did you pick the Lakers?' },
    { role: 'assistant', content: 'Their multi-book price was stronger.' },
    { role: 'user', content: 'What alternatives were available?' },
    { role: 'assistant', content: 'Only a moneyline was priced.' },
    { role: 'user', content: 'Which of those games has the most uncertainty?' },
  ]);

  assert.ok(history.some((message) => /Lakers vs Celtics: Moneyline Lakers @2\.20/.test(message.content)));
  assert.ok(history.some((message) => /Only a moneyline was priced/.test(message.content)));
});

test('Ask conversations retain slip context locally without provider selection details', () => {
  const saved = serializeAskConversations([
    {
      id: 'chat-1',
      title: 'Build this slip',
      updatedAt: '2026-12-03T12:00:00.000Z',
      sport: 'all',
      event: { id: 'event-1', name: 'Arsenal vs Chelsea' },
      messages: [
        { role: 'user', content: 'Build a mixed-sport slip' },
        {
          role: 'assistant',
          content: 'I built a shortlist.',
          build: {
            target: 20,
            combined: 22.4,
            reachedTarget: true,
            sportLabel: 'Mixed sports',
            bookingCode: { code: 'SAFE123', url: 'https://unsafe.example/' },
            picks: [
              {
                event: 'Arsenal vs Chelsea',
                market: 'Match result',
                pick: 'Arsenal',
                price: 2.2,
                sportySelection: { eventId: 'private-provider-id' },
              },
            ],
          },
          trim: {
            combined: 2.2,
            target: 3,
            reached: false,
            kept: [{ event: 'Arsenal vs Chelsea', market: 'Match result', selection: 'Arsenal', odds: 2.2 }],
          },
          split: {
            groups: [
              {
                from: '2026-12-04T12:00:00.000Z',
                combined: 2.2,
                legs: [{ event: 'Arsenal vs Chelsea', selection: 'Arsenal', odds: 2.2 }],
                bookingCode: { code: 'SPLIT123' },
              },
            ],
            started: ['Started fixture'],
          },
        },
      ],
    },
  ]);
  const [conversation] = parseAskConversations(saved);

  assert.equal(conversation.sport, 'all');
  assert.equal(conversation.event.id, 'event-1');
  assert.equal(conversation.messages[1].build.combined, 22.4);
  assert.deepEqual(conversation.messages[1].build.bookingCode, {
    code: 'SAFE123',
    url: '/go/sportybet/SAFE123',
  });
  assert.equal('sportySelection' in conversation.messages[1].build.picks[0], false);
  assert.equal(conversation.messages[1].trim.kept[0].selection, 'Arsenal');
  assert.equal(conversation.messages[1].split.groups[0].bookingCode.url, '/go/sportybet/SPLIT123');
  assert.equal(askConversationTitle(conversation.messages), 'Build a mixed-sport slip');
});
