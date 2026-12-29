/* Telegram bot.
 *
 * The site's own actions in a chat: send a code, a screenshot or a question and
 * the answer comes back with a SportyBet code. Nothing here prices or picks; it
 * reads what was asked, calls the same action the page calls, and words the reply.
 *
 * Telegram posts each message to /api/telegram and sends it again when it gets no
 * answer, so every update is handled once and errors are replied to, not thrown.
 * Private chats only: in a group, anyone could spend the chat's allowance.
 */

const PREFIX = 'sport-analyst:telegram';
const ALERTS_KEY = `${PREFIX}:alerts`;
const DAY = 86_400;

export const BOT_LIMITS = { perMinute: 10, perDay: 80, codes: 4, legs: 20, text: 3900 };
export const CUTS = [1000, 10_000];

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]);
const odds = (value) =>
  Number(value).toLocaleString('en', value >= 100 ? { maximumFractionDigits: 0 } : { maximumFractionDigits: 2 });
const games = (count) => `${count} ${count === 1 ? 'game' : 'games'}`;
const short = (target) => (target >= 1000 && target % 100 === 0 ? `${target / 1000}k` : odds(target));
const slipUrl = (code) => `https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(code)}`;

/** "about 1 in 1,300" is easier to picture than 0.077%. */
export function chanceText(chance) {
  if (!(chance > 0)) return '';
  const n = 1 / chance;
  if (n < 2) return `about ${Math.round(chance * 100)}% to win`;
  const step = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1);
  return `about 1 in ${(Math.round(n / step) * step).toLocaleString('en')} to win`;
}

export function lagosTime(iso, now = Date.now()) {
  const at = Date.parse(iso || '');
  if (!Number.isFinite(at)) return '';
  const lagos = (ms) => new Date(ms + 3_600_000).toISOString();
  const clock = lagos(at).slice(11, 16);
  if (lagos(at).slice(0, 10) === lagos(now).slice(0, 10)) return `today ${clock}`;
  if (lagos(at).slice(0, 10) === lagos(now + DAY * 1000).slice(0, 10)) return `tomorrow ${clock}`;
  const day = new Date(at + 3_600_000).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
  return `${day} ${clock}`;
}

/* ------------------------------------------------------ reading a message */

/** Words that look like a code: "50odds", "3in", "10k", "1x2". */
const NOT_A_CODE =
  /^(\d+(k|m|odds?|games?|legs?|picks?|teams?|in|x|x2|am|pm|st|nd|rd|th|days?|naira)|\d+x\d+|bet9ja|1xbet|22bet|bet365|u\d+)$/i;

const NOT_CAPITALS = /^(REDUCE|CHANGE|SPORTY|PLEASE|COUPON|TICKET|TODAYS|SAFEST|RISKYS?|WEEKLY|SUNDAY|MONDAY|FRIDAY)$/;

/** Booking codes in a message, in capitals, in order. Letters and digits
 * together make a code; a word of letters only counts when it is named as one
 * or is the whole message in capitals. */
export function messageCodes(text) {
  const raw = String(text || '');
  const found = [];
  const add = (match, code = match[1]) => found.push({ at: match.index, code: code.toUpperCase() });
  for (const match of raw.matchAll(/shareCode=([A-Za-z0-9]{4,12})/gi)) add(match);
  const plain = raw.replace(/https?:\/\/\S+|@\w+/g, (part) => ' '.repeat(part.length));
  for (const match of plain.matchAll(/(?<![A-Za-z0-9])([A-Za-z0-9]{5,8})(?![A-Za-z0-9])/g)) {
    if (/[a-z]/i.test(match[1]) && /\d/.test(match[1]) && !NOT_A_CODE.test(match[1])) add(match);
  }
  for (const match of plain.matchAll(/\b(?:odds|code)\s*[-–:]?\s*([A-Z]{6})(?![A-Za-z0-9])/g)) add(match);
  // About one code in eight has no digit. Six capitals are one when the message
  // is nothing else, or says what to do with it.
  const whole = plain.trim();
  if (
    /^[A-Z]{6}$/.test(whole) ||
    /\d\s*k?\b|\b(cut|trim|edit|convert|combine|merge|open|check|risk\w*)\b/i.test(plain)
  ) {
    for (const match of plain.matchAll(/(?<![A-Za-z0-9])([A-Z]{6})(?![A-Za-z0-9])/g)) {
      if (!NOT_CAPITALS.test(match[1])) add(match);
    }
  }
  return [...new Set(found.sort((a, b) => a.at - b.at).map((row) => row.code))];
}

/** The total odds asked for: "to 1k", "50 odds", "10k and 1k". Codes are taken
 * out first, so the digits in one are not read as a target. */
export function messageTargets(text, codes = []) {
  let rest = String(text || '').replace(/https?:\/\/\S+/g, ' ');
  for (const code of codes) rest = rest.replace(new RegExp(code, 'gi'), ' ');
  const found = [
    /(\d[\d,]*(?:\.\d+)?)\s*(k)?\s*-?\s*odds?\b/gi,
    /\b(?:to|cut|trim|target|about|around|under|below)\s+(\d[\d,]*(?:\.\d+)?)\s*(k)?\b/gi,
    /\b(\d+(?:\.\d+)?)(k)\b/gi,
  ].flatMap((pattern) =>
    [...rest.matchAll(pattern)].map((match) => ({
      at: match.index,
      value: Number(match[1].replace(/,/g, '')) * (match[2] ? 1000 : 1),
    })),
  );
  const values = found.filter((row) => row.value >= 2 && row.value <= 100_000).sort((a, b) => a.at - b.at);
  return [...new Set(values.map((row) => row.value))].slice(0, 3);
}

/** What a message asks for. `about` is the code the chat was last on. */
export function readMessage(text, { replied = '', about = null } = {}) {
  const said = String(text || '').trim();
  const command = said.match(/^\/([a-z]+)(?:@\w+)?\s*([\s\S]*)$/i);
  if (command) {
    const [, name, rest] = command;
    const what = name.toLowerCase();
    if (what === 'start' || what === 'help') return { do: 'help' };
    if (what === 'tips') return { do: 'tips' };
    if (what === 'alerts')
      return { do: 'alerts', on: /\boff\b/i.test(rest) ? false : /\bon\b/i.test(rest) ? true : null };
    return rest ? readMessage(rest, { replied, about }) : { do: 'help' };
  }
  let codes = messageCodes(said);
  const words = said.toLowerCase();
  const wantsRisk = /\b(risk|risky|riskiest|weak|weakest|danger\w*|kill\w*|worst)\b/.test(words);
  const wantsJoin = /\b(combine|merge|join|add (?:them|these)|together)\b/.test(words);
  const pointsBack = /\b(this|it|that|these|them|slip|code)\b/.test(words);
  const targets = messageTargets(said, codes);
  // "Safest 20 odds from this" under a tipster's post is about that post.
  if (!codes.length && replied) codes = messageCodes(replied);
  if (!codes.length && about && (wantsRisk || (targets.length && pointsBack))) codes = [about];
  codes = codes.slice(0, BOT_LIMITS.codes);
  if (codes.length > 1 && wantsJoin) return { do: 'combine', codes };
  if (codes.length && targets.length) return { do: 'edit', codes: codes.slice(0, 1), targets };
  if (codes.length && wantsRisk) return { do: 'risk', codes: codes.slice(0, 1) };
  if (codes.length) return { do: 'open', codes };
  if (/^(latest |new |today'?s? )?(tips|tipsters?|tipster codes)\??$/.test(words)) return { do: 'tips' };
  if (/^(alerts?|notify me)( on| off)?$/.test(words)) return { do: 'alerts', on: words.endsWith('off') ? false : true };
  return said ? { do: 'ask', text: said } : { do: 'help' };
}

/* ----------------------------------------------------------------- replies */

const HELP = `<b>Sport Analyst</b>

Send me:
• a <b>SportyBet code</b>, to see what is on it
• <b>a code and the odds you want</b>, like <i>JYNEQZ to 1k</i>
• a <b>screenshot</b> of a slip from Bet9ja or any bookmaker, for a SportyBet code
• two codes and <i>combine</i>
• <i>riskiest</i> after a code
• a question, like <i>give me 10 odds today</i> or <i>5 best draws today</i>

/tips  latest codes from Moore Tips, Sammy Odims and 39billion
/alerts on  a message here when they post

I never place bets. 18+. Only stake what you can afford to lose.`;

const button = (text, data) => ({ text, callback_data: data });
const openButton = (code) => ({ text: 'Open on SportyBet', url: slipUrl(code) });

/** Lines up to Telegram's message size, saying how many did not fit. */
function fitted(head, lines, tail = '') {
  const kept = [];
  let size = head.length + tail.length + 40;
  for (const line of lines.slice(0, BOT_LIMITS.legs)) {
    if (size + line.length > BOT_LIMITS.text) break;
    kept.push(line);
    size += line.length + 1;
  }
  if (kept.length < lines.length) kept.push(`…and ${lines.length - kept.length} more, all on the code`);
  return [head, kept.join('\n'), tail].filter(Boolean).join('\n\n');
}

function codeReply({ title, code, legs, total, chance, lines = [], notes = [], now }) {
  const first = legs
    .map((leg) => leg.kickoff)
    .filter(Boolean)
    .sort()[0];
  const facts = [games(legs.length), `${odds(total)} odds`, chanceText(chance)].filter(Boolean).join(' · ');
  const head = [
    `<b>${escapeHtml(title)}</b>`,
    `<code>${escapeHtml(code)}</code>`,
    facts,
    first ? `First game ${lagosTime(first, now)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return fitted(head, lines, notes.filter(Boolean).map(escapeHtml).join('\n'));
}

const legLine = (leg, now) =>
  `${leg.kickoff ? `${lagosTime(leg.kickoff, now)}  ` : ''}<b>${escapeHtml(leg.event)}</b>\n${escapeHtml(leg.label)}${leg.price ? `  ${odds(leg.price)}` : ''}`;

/* --------------------------------------------------------------------- bot */

/**
 * api     (method, body) → Telegram's result, or throws
 * store   tipsters-style store
 * file    (file_id) → { type, data } with base64 data, or null when too big
 * actions the site's own work, each returning { error } or what it made:
 *   check(code)          { status, legs, odds, chance }
 *   convert(code)        { code, legs, odds, missing }
 *   edit(code, target)   { code, legs, odds, chance, swaps, reached, notes }
 *   combine(codes)       { code, legs, odds, left }
 *   read(picture)        { legs, total, count }
 *   convertPicks(legs)   { code, legs, odds, missing }
 *   ask(text, memory)    { answer, code, legs, odds, chance, memory, open }
 *   tips()               the feed's posts, with source names
 */
export function createTelegramBot({ api, store, file, actions, onError = () => null, now = () => Date.now() }) {
  const chatKey = (chat) => `${PREFIX}:chat:${chat}`;
  const remember = async (chat, change) => {
    const memory = { ...(await store.getJson(chatKey(chat)).catch(() => null)), ...change };
    await store.setJsonEx(chatKey(chat), memory, DAY).catch((error) => onError('Telegram memory failed:', error));
  };

  /** A chat's allowance, so one person cannot use up what everyone shares. */
  async function overLimit(chat) {
    const minute = await store.incr(`${PREFIX}:rate:${chat}:${Math.floor(now() / 60_000)}`, 120);
    if (minute > BOT_LIMITS.perMinute)
      return minute === BOT_LIMITS.perMinute + 1 ? 'Slow down a little and try again in a minute.' : '';
    const day = await store.incr(`${PREFIX}:day:${chat}:${Math.floor(now() / 86_400_000)}`, 2 * DAY);
    if (day <= BOT_LIMITS.perDay) return null;
    return day === BOT_LIMITS.perDay + 1 ? 'That is all for today. The bot answers again tomorrow.' : '';
  }

  const say = (chat, text, rows = []) =>
    api('sendMessage', {
      chat_id: chat,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}),
    });

  /** One message that says what is happening and then becomes the answer. */
  async function working(chat, text) {
    const sent = await say(chat, text);
    return (answer, rows = []) =>
      api('editMessageText', {
        chat_id: chat,
        message_id: sent.message_id,
        text: answer,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: rows },
      });
  }

  const slipButtons = (code, total) => [
    [
      ...CUTS.filter((target) => total > target * 1.05).map((target) =>
        button(`Cut to ${short(target)}`, `edit:${code}:${target}`),
      ),
      button('Riskiest picks', `risk:${code}`),
    ],
    [openButton(code)],
  ];

  async function open(chat, code) {
    const done = await working(chat, `Reading <code>${escapeHtml(code)}</code>…`);
    const slip = await actions.check(code);
    if (!slip.error) {
      await remember(chat, { code });
      const left = slip.legs.filter((leg) => !leg.started);
      const title = {
        won: 'This slip won',
        lost: 'This slip has lost',
        running: 'This slip is in play',
      }[slip.status];
      const text = codeReply({
        title: title || 'SportyBet code',
        code,
        legs: slip.legs,
        total: slip.odds,
        chance: slip.status === 'waiting' ? slip.chance : null,
        lines: slip.legs.map((leg) => legLine(leg, now())),
        notes: [slip.status === 'running' ? `${left.length} of ${games(slip.legs.length)} still to start.` : ''],
        now: now(),
      });
      return done(text, left.length ? slipButtons(code, slip.odds) : [[openButton(code)]]);
    }
    const moved = await actions.convert(code);
    if (moved.error) {
      return done(
        moved.blocked
          ? `<code>${escapeHtml(code)}</code> looks like a Bet9ja code, and Bet9ja does not let me open those.\n\nOpen it on Bet9ja, <b>screenshot the slip</b> and send me the picture. I will turn it into a SportyBet code.`
          : `I could not open <code>${escapeHtml(code)}</code>. ${escapeHtml(moved.error)}`,
      );
    }
    return converted(chat, done, moved, 'Converted to SportyBet');
  }

  async function converted(chat, done, moved, title, notes = []) {
    await remember(chat, { code: moved.code });
    const missing = (moved.missing || []).map(
      (leg) => `✗ <b>${escapeHtml(leg.event)}</b>\n${escapeHtml(leg.pick)}\n<i>${escapeHtml(leg.reason)}</i>`,
    );
    const text = codeReply({
      title,
      code: moved.code,
      legs: moved.legs,
      total: moved.odds,
      lines: [
        ...missing.slice(0, 6),
        ...moved.legs.map((leg) => `✓ <b>${escapeHtml(leg.event)}</b>\n${escapeHtml(leg.label)}  ${odds(leg.price)}`),
      ],
      notes: [
        missing.length ? `${games(missing.length)} left out, marked ✗. Add them yourself if you want them.` : '',
        ...notes,
        'Compare it with your own slip before you bet.',
      ],
      now: now(),
    });
    return done(text, slipButtons(moved.code, moved.odds));
  }

  async function edit(chat, code, target) {
    const done = await working(
      chat,
      `Cutting <code>${escapeHtml(code)}</code> to about ${odds(target)} odds. A long slip can take half a minute…`,
    );
    const made = await actions.edit(code, target);
    if (made.error) {
      const again = made.retry ? [[button('Try again', `edit:${code}:${target}`)]] : [];
      return done(escapeHtml(made.error), again);
    }
    await remember(chat, { code: made.code });
    const text = codeReply({
      title: `Cut to about ${odds(target)} odds`,
      code: made.code,
      legs: made.legs,
      total: made.odds,
      chance: made.chance,
      lines: made.legs.map((leg) => legLine(leg, now())),
      notes: [
        made.swaps
          ? `${made.swaps} ${made.swaps === 1 ? 'pick was' : 'picks were'} swapped for better value on the same game.`
          : '',
        made.reached ? '' : 'The games left could not reach the odds you asked for.',
        ...(made.notes || []),
      ],
      now: now(),
    });
    return done(text, [[button('Riskiest picks', `risk:${made.code}`)], [openButton(made.code)]]);
  }

  async function risk(chat, code) {
    const done = await working(chat, `Checking <code>${escapeHtml(code)}</code>…`);
    const slip = await actions.check(code);
    if (slip.error) return done(`I could not open <code>${escapeHtml(code)}</code>. ${escapeHtml(slip.error)}`);
    await remember(chat, { code });
    const left = slip.legs.filter((leg) => !leg.started && leg.chance > 0).sort((a, b) => a.chance - b.chance);
    if (!left.length) return done('Every game on that slip has started.', [[openButton(code)]]);
    const lines = left
      .slice(0, 5)
      .map(
        (leg, index) =>
          `${index + 1}. <b>${escapeHtml(leg.event)}</b>\n${escapeHtml(leg.label)}  ${odds(leg.price)}\nabout ${Math.round(leg.chance * 100)}% to land${leg.against ? '\n⚠️ The side this pick needs is missing several regular players' : ''}`,
      );
    return done(
      fitted(
        `<b>Riskiest picks on</b> <code>${escapeHtml(code)}</code>`,
        lines,
        "Going by SportyBet's own prices, with its cut taken out.",
      ),
      slipButtons(code, slip.odds),
    );
  }

  async function combine(chat, codes) {
    const done = await working(chat, `Combining ${codes.length} codes…`);
    const made = await actions.combine(codes);
    if (made.error) return done(escapeHtml(made.error));
    await remember(chat, { code: made.code });
    const text = codeReply({
      title: `${codes.length} codes combined`,
      code: made.code,
      legs: made.legs,
      total: made.odds,
      lines: made.legs.map((leg) => legLine(leg, now())),
      notes: [made.left ? `${games(made.left)} left out: repeated or already started.` : ''],
      now: now(),
    });
    return done(text, slipButtons(made.code, made.odds));
  }

  /** Screenshots. An album arrives as one update a picture, in any order, so
   * each adds what it read to a shared list and the fullest answer is kept. */
  async function picture(chat, message, fileId) {
    const album = message.media_group_id ? `${PREFIX}:album:${message.media_group_id}` : null;
    const first = !album || (await store.incr(`${album}:n`, 900)) === 1;
    if (first) await api('sendChatAction', { chat_id: chat, action: 'typing' }).catch(() => null);
    const image = await file(fileId);
    if (!image) return say(chat, 'That file is too big or is not a picture. Send a normal screenshot.');
    const seen = await actions.read(image);
    if (seen.error) return say(chat, escapeHtml(seen.error));
    let parts = [seen];
    if (album) {
      await store.append(`${album}:parts`, seen);
      parts = await store.list(`${album}:parts`);
    }
    const slip = actions.join(parts);
    if (!slip.legs.length) {
      if (album) return null;
      return say(
        chat,
        'I found no games on that picture. Send a screenshot of the open slip, with the team names showing.',
      );
    }
    const done = await working(
      chat,
      `Read ${slip.legs.length} ${slip.legs.length === 1 ? 'pick' : 'picks'}. Finding them on SportyBet…`,
    );
    const moved = await actions.convertPicks(slip.legs);
    if (album && (await store.list(`${album}:parts`)).length > parts.length) {
      return done('More of this slip arrived. The full answer is below.');
    }
    if (moved.error) return done(escapeHtml(moved.error));
    return converted(chat, done, moved, 'Your screenshot on SportyBet', [slip.check]);
  }

  async function ask(chat, text, memory) {
    const done = await working(chat, 'Looking…');
    const reply = await actions.ask(text, memory || {});
    if (reply.error) return done(escapeHtml(reply.error));
    if (reply.open) {
      await done(escapeHtml(reply.answer || 'Opening that code…'));
      return open(chat, reply.open);
    }
    await remember(chat, {
      ...(reply.memory ? { build: reply.memory } : {}),
      ...(reply.code ? { code: reply.code } : {}),
    });
    if (!reply.code) return done(escapeHtml(String(reply.answer).slice(0, 3000)));
    const made = codeReply({
      title: 'Your SportyBet code',
      code: reply.code,
      legs: reply.legs,
      total: reply.odds,
      chance: reply.chance,
      lines: reply.legs.map((leg) => legLine(leg, now())),
      now: now(),
    });
    return done(made, slipButtons(reply.code, reply.odds));
  }

  async function tips(chat) {
    const posts = (await actions.tips()).slice(0, 6);
    if (!posts.length) return say(chat, 'No new tipster codes in the last few days.');
    const lines = posts.map((post) => {
      const codes = post.codes.slice(0, 3).map((row) => {
        const own = row.sporty
          ? `${escapeHtml(row.code)} → <code>${escapeHtml(row.sporty.code)}</code>`
          : `<code>${escapeHtml(row.code)}</code>`;
        const left = row.book === 'SportyBet' && !row.left ? ' (started)' : '';
        const facts = row.legs && !left ? `  ${games(row.legs)}, ${odds((row.sporty || row).odds)} odds` : '';
        const cuts = (row.versions || [])
          .filter((version) => version.state === 'done')
          .map((version) => `\n   ${short(version.target)}: <code>${escapeHtml(version.code)}</code>`);
        return `${own}${facts}${left}${cuts.join('')}`;
      });
      const whole = (post.whole?.versions || [])
        .filter((version) => version.state === 'done')
        .map((version) => `${short(version.target)}: <code>${escapeHtml(version.code)}</code>`);
      return [`<b>${escapeHtml(post.name)}</b>  ${lagosTime(post.postedAt, now())}`, ...codes, ...whole].join('\n');
    });
    return say(
      chat,
      fitted(
        '<b>Latest tipster codes</b>',
        lines.map((line) => `${line}\n`),
        'Send me a code to see what is on it.',
      ),
    );
  }

  async function alerts(chat, on) {
    if (on === null) {
      const has = (await store.members(ALERTS_KEY)).includes(String(chat));
      return say(chat, `Alerts are <b>${has ? 'on' : 'off'}</b>.`, [
        [button(has ? 'Turn off' : 'Turn on', `alerts:${has ? 'off' : 'on'}`)],
      ]);
    }
    if (on) await store.addMember(ALERTS_KEY, String(chat));
    else await store.removeMember(ALERTS_KEY, String(chat));
    return say(
      chat,
      on
        ? 'Alerts are on. I will message you here when Moore Tips, Sammy Odims or 39billion posts a code.'
        : 'Alerts are off.',
    );
  }

  async function act(chat, wanted, memory) {
    if (wanted.do === 'help') return say(chat, HELP);
    if (wanted.do === 'tips') return tips(chat);
    if (wanted.do === 'alerts') return alerts(chat, wanted.on);
    if (wanted.do === 'edit') {
      for (const target of wanted.targets) await edit(chat, wanted.codes[0], target);
      return null;
    }
    if (wanted.do === 'risk') return risk(chat, wanted.codes[0]);
    if (wanted.do === 'combine') return combine(chat, wanted.codes);
    if (wanted.do === 'ask') return ask(chat, wanted.text, memory);
    for (const code of wanted.codes) await open(chat, code);
    return null;
  }

  /** A tapped button: "edit:CODE:1000", "risk:CODE", "alerts:on". */
  function readButton(data) {
    const [what, code, target] = String(data || '').split(':');
    if (what === 'alerts') return { do: 'alerts', on: code === 'on' };
    if (!/^[A-Z0-9]{4,12}$/.test(code || '')) return null;
    if (what === 'risk') return { do: 'risk', codes: [code] };
    return what === 'edit' && Number(target) >= 2 ? { do: 'edit', codes: [code], targets: [Number(target)] } : null;
  }

  return {
    /** Handles one update. Never throws: Telegram would send it again. */
    async handle(update) {
      if (!Number.isInteger(update?.update_id)) return;
      if ((await store.incr(`${PREFIX}:update:${update.update_id}`, DAY)) !== 1) return;
      const tap = update.callback_query;
      const message = tap ? tap.message : update.message;
      const chat = message?.chat?.id;
      if (!chat || message.chat.type !== 'private') return;
      try {
        if (tap) await api('answerCallbackQuery', { callback_query_id: tap.id }).catch(() => null);
        const stop = await overLimit(chat);
        if (stop !== null) {
          if (stop) await say(chat, stop);
          return;
        }
        if (tap) {
          const wanted = readButton(tap.data);
          if (wanted) await act(chat, wanted, null);
          return;
        }
        const image =
          message.photo?.at(-1) || (/^image\//.test(message.document?.mime_type || '') ? message.document : null);
        const text = message.text || message.caption || '';
        // A code written under a picture is surer than one read from it.
        if (image && !messageCodes(text).length) {
          await picture(chat, message, image.file_id);
          return;
        }
        const memory = await store.getJson(chatKey(chat)).catch(() => null);
        const replied = message.reply_to_message?.text || message.reply_to_message?.caption || '';
        await act(chat, readMessage(text, { replied, about: memory?.code }), memory);
      } catch (error) {
        onError('Telegram message failed:', error);
        await say(chat, 'Something went wrong with that one. Try again in a minute.').catch(() => null);
      }
    },

    /** Tells every chat with alerts on about a tipster's post. */
    async announce(alert) {
      let sent = 0;
      for (const chat of await store.members(ALERTS_KEY)) {
        try {
          await say(chat, `<b>${escapeHtml(alert.title)}</b>\n${escapeHtml(alert.body)}`, [
            [button('Turn off alerts', 'alerts:off')],
          ]);
          sent += 1;
        } catch (error) {
          // The person blocked the bot or deleted the chat.
          if (error?.status === 403) await store.removeMember(ALERTS_KEY, chat);
          else onError('Telegram alert failed:', error);
        }
      }
      return sent;
    },
  };
}
