/* Sport Analyst — a slip as it was posted, and what an edit did to it (client)
 *
 * Used by the tipster feed and by Edit my code, so both read the same way:
 * the original slip first, then each edit with every change marked. */

export const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );

export const oddsText = (value) =>
  Number(value).toLocaleString(
    'en',
    value >= 1000 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 },
  );

/** 942,068 as 942K, for places with little room. */
export const shortOdds = (value) => {
  const n = Number(value);
  if (!(n > 0)) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}K`;
  if (n >= 100) return Math.round(n).toLocaleString('en');
  return n.toFixed(2);
};

export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export const kickoffText = (iso) =>
  iso ? new Date(iso).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '';

/** "about 1 in 1,300" is easier to picture than 0.077%. */
export function oneIn(chancePercent) {
  if (!(chancePercent > 0)) return '';
  const n = 100 / chancePercent;
  if (n < 2) return `about ${Math.round(chancePercent)}% to win`;
  const step = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1);
  return `about 1 in ${(Math.round(n / step) * step).toLocaleString('en')} to win`;
}

const RESULTS = { won: ['Won', 'good'], lost: ['Lost', 'bad'], void: ['Void', ''], partial: ['Part', ''] };

const pickLine = ({ market, pick, odds }, old = false) =>
  `<div class="sv-pick${old ? ' old' : ''}"><span>${old ? '<span class="sr-only">Was </span>' : ''}${escapeHtml(pick)}<small>${escapeHtml(market)}</small></span><b>${odds ? oddsText(odds) : '—'}</b></div>`;

/** One game. mark says what an edit did with it: kept, swapped or removed. */
export function gameHtml(game, mark = null) {
  const label = { kept: 'Kept', swapped: 'Swapped', removed: 'Taken out' }[mark];
  const result = RESULTS[game.result];
  return `<li class="sv-game${mark ? ` ${mark}` : ''}">
    <div class="sv-top"><b>${escapeHtml(game.event)}</b><span>${escapeHtml(kickoffText(game.kickoff))}</span></div>
    ${mark === 'swapped' ? pickLine(game.from, true) : ''}
    ${pickLine(game, mark === 'removed')}
    <div class="sv-tags">${label ? `<span class="sv-mark ${mark}">${label}</span>` : ''}${
      result
        ? `<span class="tag ${result[1]}">${result[0]}${game.score ? ` · ${escapeHtml(game.score)}` : ''}</span>`
        : ''
    }${mark && (game.why || game.reason) ? `<span class="sv-why">${escapeHtml(game.why || game.reason)}</span>` : ''}</div>
  </li>`;
}

const byKickoff = (a, b) => ((a.kickoff || '') < (b.kickoff || '') ? -1 : 1);

export const gamesHtml = (games) =>
  `<ul class="sv-games">${[...games]
    .sort(byKickoff)
    .map((game) => gameHtml(game))
    .join('')}</ul>`;

/** Swapped games first: they are what a person has to agree with. */
export function editGamesHtml({ picks, removed }) {
  const swapped = picks.filter((game) => game.from);
  const kept = picks.filter((game) => !game.from);
  const block = (title, games, mark, open = false) =>
    games.length
      ? `<details class="sv-block"${open ? ' open' : ''}><summary><span class="sv-mark ${mark}">${title}</span>${plural(games.length, 'game')}</summary><ul class="sv-games">${[
          ...games,
        ]
          .sort(byKickoff)
          .map((game) => gameHtml(game, mark))
          .join('')}</ul></details>`
      : '';
  return `${block('Swapped', swapped, 'swapped', true)}${block('Kept', kept, 'kept', !swapped.length)}${block('Taken out', removed, 'removed')}`;
}

export function editSummary({ picks, removed }) {
  const swapped = picks.filter((game) => game.from).length;
  return [
    swapped ? `${swapped} swapped` : 'none swapped',
    `${picks.length - swapped} kept`,
    `${removed.length} taken out`,
  ].join(' · ');
}

/** What the check an hour before kickoff found, with the code to use instead. */
export function recheckHtml(look) {
  if (!look?.at || !look.games) return '';
  const time = new Date(look.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (!look.problems?.length) {
    return `<p class="recheck good">Checked again at ${escapeHtml(time)}: every pick is still open. Team news read for ${look.newsChecked} of ${plural(look.games, 'game')}, nothing against these picks.</p>`;
  }
  const { repaired } = look;
  const rows = look.problems.map((row) => `<li>${escapeHtml(`${row.event} (${row.pick}): ${row.why}.`)}</li>`).join('');
  return `<div class="warn-line recheck"><b>Checked again at ${escapeHtml(time)}: ${plural(look.problems.length, 'pick')} went bad</b><ul>${rows}</ul>${
    repaired
      ? `<span>If you have not bet yet, use this one: ${plural(repaired.legs, 'game')} at ${escapeHtml(oddsText(repaired.odds))} odds${repaired.chance ? `, ${escapeHtml(oneIn(repaired.chance))}` : ''}.</span><div class="row"><strong class="booking-code">${escapeHtml(repaired.code)}</strong><button class="btn btn-ghost btn-sm" type="button" data-copy="${escapeHtml(repaired.code)}">Copy</button><a class="btn btn-red btn-sm" href="https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(repaired.code)}" target="_blank" rel="noopener noreferrer">Open ↗</a></div>`
      : '<span>No replacement code could be made, so check it on SportyBet before you bet.</span>'
  }</div>`;
}

/** "₦100 on it is worth about ₦56": the average return, not a promise. */
export const worthText = (worth) =>
  worth > 0 ? `₦100 on it is worth about ₦${Math.max(1, Math.round(worth)).toLocaleString('en')}` : '';

/** "14 of 18 right, 2 wrong, 2 to come". */
export function scoreText(score) {
  if (!score) return '';
  return [
    `${score.right} of ${score.games} right`,
    score.wrong ? `${score.wrong} wrong` : '',
    score.left ? `${score.left} to come` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** The games that lost a slip, by name. */
export function killersText(score) {
  if (!score?.wrong) return '';
  const names = score.killers.map((row) => `${row.event} (${row.pick}${row.score ? `, ended ${row.score}` : ''})`);
  const more = score.wrong - names.length;
  return `Lost by ${names.join('; ')}${more > 0 ? ` and ${more} more` : ''}.`;
}
