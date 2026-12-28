const busyCounts = new WeakMap();

const ASK_CONVERSATION_LIMIT = 12;
const ASK_MESSAGE_LIMIT = 60;

function limitedText(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function storedBookingCode(value) {
  const code = String(value?.code || '').toUpperCase();
  if (!/^[A-Z0-9-]{4,24}$/.test(code)) return null;
  return { code, url: `/go/sportybet/${encodeURIComponent(code)}` };
}

function storedCardResults(value) {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 50)
      .filter(([key, row]) => key && row && ['won', 'lost'].includes(row.status))
      .map(([key, row]) => [
        limitedText(key, 200),
        {
          status: row.status,
          cards:
            row.cards && Number.isFinite(Number(row.cards.home)) && Number.isFinite(Number(row.cards.away))
              ? { home: Number(row.cards.home), away: Number(row.cards.away) }
              : null,
        },
      ]),
  );
}

function storedBookingCodes(value) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 10)
    .map((entry) => {
      const stored = storedBookingCode(entry);
      if (!stored) return null;
      return {
        ...stored,
        legs: Number.isFinite(Number(entry.legs)) ? Number(entry.legs) : null,
        combined: Number.isFinite(Number(entry.combined)) ? Number(entry.combined) : null,
      };
    })
    .filter(Boolean);
}

function storedNews(value) {
  if (!value || typeof value !== 'object') return null;
  if (!value.checked) return { checked: false, reason: limitedText(value.reason, 160) };
  const side = (players) =>
    (Array.isArray(players) ? players : [])
      .slice(0, 6)
      .map((player) => ({ name: limitedText(player?.name, 60), status: limitedText(player?.status, 12) }));
  return {
    checked: true,
    source: limitedText(value.source, 40),
    url: /^https:\/\//.test(value.url || '') ? limitedText(value.url, 200) : '',
    home: side(value.home),
    away: side(value.away),
  };
}

function storedWorth(value) {
  if (!value || typeof value !== 'object') return null;
  const number = (key) => (Number.isFinite(Number(value[key])) ? Number(value[key]) : 0);
  return { worth: number('worth'), bonusPays: number('bonusPays'), chance: number('chance'), legs: number('legs') };
}

function storedBuild(value) {
  if (!value || typeof value !== 'object') return null;
  const picks = Array.isArray(value.picks)
    ? // A counted slip (cards, shots) can carry a whole day of legs, so a reload keeps them all.
      value.picks.slice(0, 200).map((pick) => ({
        eventId: limitedText(pick.eventId, 64),
        event: limitedText(pick.event, 120),
        league: limitedText(pick.league, 80),
        kickoff: limitedText(pick.kickoff, 40),
        sportLabel: limitedText(pick.sportLabel, 60),
        source: limitedText(pick.source, 24),
        bookmakerCount: Number.isFinite(pick.bookmakerCount) ? pick.bookmakerCount : null,
        market: limitedText(pick.market, 80),
        pick: limitedText(pick.pick, 80),
        price: Number.isFinite(Number(pick.price)) ? Number(pick.price) : null,
        fair: Number.isFinite(Number(pick.fair)) ? Number(pick.fair) : null,
        probabilityType: limitedText(pick.probabilityType, 100),
        oddsUpdated: limitedText(pick.oddsUpdated, 40),
        slipShare: Number.isFinite(Number(pick.slipShare)) ? Number(pick.slipShare) : null,
        slipSample: Number.isFinite(Number(pick.slipSample)) ? Number(pick.slipSample) : null,
        model:
          pick.model && typeof pick.model === 'object'
            ? {
                label: limitedText(pick.model.label, 60),
                probability: Number.isFinite(Number(pick.model.probability)) ? Number(pick.model.probability) : null,
                edge: Number.isFinite(Number(pick.model.edge)) ? Number(pick.model.edge) : null,
                disputed: Boolean(pick.model.disputed),
              }
            : null,
        why: Array.isArray(pick.why) ? pick.why.slice(0, 6).map((line) => limitedText(line, 160)) : null,
        news: storedNews(pick.news),
        modelNote: limitedText(pick.modelNote, 260) || null,
        modelSwapped:
          pick.modelSwapped && typeof pick.modelSwapped === 'object'
            ? {
                market: limitedText(pick.modelSwapped.market, 80),
                pick: limitedText(pick.modelSwapped.pick, 80),
                price: Number.isFinite(Number(pick.modelSwapped.price)) ? Number(pick.modelSwapped.price) : null,
                note: limitedText(pick.modelSwapped.note, 260) || null,
              }
            : null,
      }))
    : [];
  return {
    target: Number.isFinite(Number(value.target)) ? Number(value.target) : null,
    legsRequested: Number.isFinite(Number(value.legsRequested)) ? Number(value.legsRequested) : null,
    minChance: Number.isFinite(Number(value.minChance)) ? Number(value.minChance) : null,
    minChanceRequested: Boolean(value.minChanceRequested),
    marketPreference: limitedText(value.marketPreference, 32) || 'any',
    cardResults: storedCardResults(value.cardResults),
    marketLabel: limitedText(value.marketLabel, 80),
    combined: Number.isFinite(Number(value.combined)) ? Number(value.combined) : null,
    winChance: Number.isFinite(Number(value.winChance)) ? Number(value.winChance) : null,
    worth: storedWorth(value.worth),
    reachedTarget: Boolean(value.reachedTarget),
    riskyFallback: Boolean(value.riskyFallback),
    startDay: limitedText(value.startDay, 10),
    endDay: limitedText(value.endDay, 10),
    day: limitedText(value.day, 10),
    considered: Number.isFinite(Number(value.considered)) ? Number(value.considered) : 0,
    profile: limitedText(value.profile, 16) || 'standard',
    leagues: Array.isArray(value.leagues)
      ? value.leagues
          .slice(0, 8)
          .map((league) => limitedText(league, 40))
          .filter(Boolean)
      : [],
    sport: limitedText(value.sport, 24),
    sportLabel: limitedText(value.sportLabel, 60),
    note: limitedText(value.note, 500),
    bookingCode: storedBookingCode(value.bookingCode),
    bookingCodes: storedBookingCodes(value.bookingCodes),
    bookingCodeMessage: limitedText(value.bookingCodeMessage, 300),
    picks,
  };
}

function storedTrim(value) {
  if (!value || typeof value !== 'object') return null;
  const kept = Array.isArray(value.kept)
    ? value.kept.slice(0, 20).map((leg) => ({
        event: limitedText(leg.event, 120),
        market: limitedText(leg.market, 80),
        selection: limitedText(leg.selection, 80),
        odds: Number.isFinite(leg.odds) ? leg.odds : null,
        implied: Number.isFinite(leg.implied) ? leg.implied : null,
        swapped: Boolean(leg.swapped),
        from: leg.from
          ? {
              market: limitedText(leg.from.market, 80),
              selection: limitedText(leg.from.selection, 80),
              odds: Number.isFinite(leg.from.odds) ? leg.from.odds : null,
            }
          : null,
      }))
    : [];
  return {
    combined: Number.isFinite(value.combined) ? value.combined : null,
    target: Number.isFinite(value.target) ? value.target : null,
    cap: Boolean(value.cap),
    reached: Boolean(value.reached),
    bookingCode: storedBookingCode(value.bookingCode),
    bookingCodeMessage: limitedText(value.bookingCodeMessage, 300),
    note: limitedText(value.note, 500),
    kept,
  };
}

function storedSplit(value) {
  if (!value || typeof value !== 'object') return null;
  const groups = Array.isArray(value.groups)
    ? value.groups.slice(0, 20).map((group) => ({
        from: limitedText(group.from, 40),
        to: limitedText(group.to, 40),
        combined: Number.isFinite(group.combined) ? group.combined : null,
        legs: Array.isArray(group.legs)
          ? group.legs.slice(0, 20).map((leg) => ({
              event: limitedText(leg.event, 120),
              selection: limitedText(leg.selection, 80),
              odds: Number.isFinite(leg.odds) ? leg.odds : null,
            }))
          : [],
        bookingCode: storedBookingCode(group.bookingCode),
        error: limitedText(group.error, 300),
      }))
    : [];
  return {
    groups,
    started: Array.isArray(value.started) ? value.started.slice(0, 20).map((row) => limitedText(row, 120)) : [],
  };
}

function storedMessage(message) {
  if (!message || !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string') return null;
  return {
    role: message.role,
    content: message.content.slice(0, 1800),
    build: storedBuild(message.build),
    trim: storedTrim(message.trim),
    split: storedSplit(message.split),
  };
}

function normalizeAskConversations(value) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, ASK_CONVERSATION_LIMIT)
    .filter((conversation) => conversation && typeof conversation === 'object' && typeof conversation.id === 'string')
    .map((conversation) => ({
      id: limitedText(conversation.id, 80),
      title: limitedText(conversation.title, 60) || 'Saved conversation',
      updatedAt: limitedText(conversation.updatedAt, 40),
      sport: limitedText(conversation.sport, 24) || 'all',
      marketPreference: limitedText(conversation.marketPreference, 32) || 'any',
      minChance:
        conversation.minChance === undefined || conversation.minChance === null
          ? ''
          : limitedText(String(conversation.minChance), 4),
      event:
        conversation.event && typeof conversation.event === 'object'
          ? {
              id: limitedText(conversation.event.id, 120),
              name: limitedText(conversation.event.name, 120),
            }
          : null,
      messages: Array.isArray(conversation.messages)
        ? conversation.messages.slice(-ASK_MESSAGE_LIMIT).map(storedMessage).filter(Boolean)
        : [],
    }))
    .filter((conversation) => conversation.id);
}

export function parseAskConversations(serialized) {
  if (!serialized) return [];
  return normalizeAskConversations(JSON.parse(serialized));
}

export function serializeAskConversations(conversations) {
  return JSON.stringify(normalizeAskConversations(conversations));
}

export function askConversationTitle(messages) {
  const firstQuestion = Array.isArray(messages) ? messages.find((message) => message?.role === 'user')?.content : '';
  return (
    String(firstQuestion || 'New conversation')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 52) || 'New conversation'
  );
}

function slipSummary(slip) {
  const rows = Array.isArray(slip?.picks) ? slip.picks : Array.isArray(slip?.kept) ? slip.kept : [];
  const selections = rows
    .slice(0, 20)
    .map((row) => {
      const event = String(row.event || '').slice(0, 50);
      const market = String(row.market || 'market').slice(0, 32);
      const selection = String(row.pick || row.selection || '').slice(0, 32);
      const price = Number(row.price ?? row.odds);
      const sport = String(row.sportLabel || '').slice(0, 24);
      const league = String(row.league || '').slice(0, 32);
      const fair = Number(row.fair);
      const books = Number(row.bookmakerCount);
      const details = [
        sport,
        league,
        Number.isFinite(fair) ? `${fair}% market` : '',
        Number.isFinite(books) && books > 0 ? `${books} books` : '',
      ]
        .filter(Boolean)
        .join(', ');
      return `${event}: ${market} ${selection}${Number.isFinite(price) ? ` @${price.toFixed(2)}` : ''}${details ? ` (${details})` : ''}`;
    })
    .filter((row) => row !== ': market ');
  if (!selections.length) return '';
  const range = slip.startDay
    ? slip.startDay === slip.endDay
      ? `for ${slip.startDay}`
      : `from ${slip.startDay} to ${slip.endDay}`
    : '';
  const target = Number(slip.target);
  return `Slip context ${range}${Number.isFinite(target) ? `, target ${target}` : ''}, ${Number(slip.combined || 0).toFixed(2)} combined odds: ${selections.join('; ')}`.slice(
    0,
    1200,
  );
}

export function askHistory(messages) {
  if (!Array.isArray(messages)) return [];
  const priorMessages = messages.slice(0, -1);
  const recent = priorMessages.slice(-4);
  let latestSlip = null;
  for (let index = priorMessages.length - 1; index >= 0; index -= 1) {
    if (priorMessages[index]?.build || priorMessages[index]?.trim) {
      latestSlip = priorMessages[index];
      break;
    }
  }
  if (latestSlip && !recent.includes(latestSlip)) recent.unshift(latestSlip);
  return recent
    .filter((message) => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
    .map((message) => {
      const context = slipSummary(message.build || message.trim);
      const prefix = message.content.slice(0, context ? 200 : 800);
      return {
        role: message.role,
        content: [prefix, context].filter(Boolean).join('\n').slice(0, 1400),
      };
    });
}

export function setBusy(button, busy, busyText = 'Working…') {
  if (!button) return;
  if (busy) {
    const count = busyCounts.get(button) || 0;
    if (count === 0) button.dataset.label = button.textContent;
    busyCounts.set(button, count + 1);
    button.textContent = busyText;
    button.setAttribute('aria-busy', 'true');
  } else {
    const count = Math.max(0, (busyCounts.get(button) || 0) - 1);
    if (count > 0) {
      busyCounts.set(button, count);
      return;
    }
    busyCounts.delete(button);
    button.textContent = button.dataset.label || button.textContent;
    delete button.dataset.label;
    button.removeAttribute('aria-busy');
  }
  button.disabled = busy;
}
