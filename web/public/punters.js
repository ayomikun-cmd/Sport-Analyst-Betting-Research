/* Sport Analyst — which punters a person follows (client)
 *
 * Kept in this browser, so it needs no account. */

const KEY = 'sa.follows';

function read() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : null;
  } catch {
    return null;
  }
}

let chosen = read();
let punters = [];

/** The feed tells us who there is. Until a person chooses, the main ones count. */
export function setPunters(rows) {
  punters = rows;
}
export const getPunters = () => punters;
export const punterById = (id) => punters.find((row) => row.id === id) || null;
export const punterByHandle = (handle) => punters.find((row) => row.handle === handle) || null;

export const follows = () => chosen || punters.filter((row) => row.main).map((row) => row.id);
export const isFollowed = (id) => follows().includes(id);

export function toggleFollow(id) {
  const now = follows();
  chosen = now.includes(id) ? now.filter((row) => row !== id) : [...now, id];
  try {
    localStorage.setItem(KEY, JSON.stringify(chosen));
  } catch {
    /* storage off: it lasts until the page closes */
  }
  document.dispatchEvent(new CustomEvent('sa:follows', { detail: { id, followed: chosen.includes(id) } }));
  return chosen.includes(id);
}

const COLOURS = ['#7d0710', '#24477a', '#1f6b4a', '#7a5a16', '#5b2f7a', '#1d6673', '#7a3b1d', '#4a4a55'];

/** A round mark with the punter's initials; the colour is theirs every time. */
export function avatar(name) {
  const words = String(name || '?')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .trim()
    .split(/\s+/);
  const initials = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
  const colour = COLOURS[[...String(name)].reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % COLOURS.length];
  return `<span class="avatar" style="background:${colour}" aria-hidden="true">${initials}</span>`;
}

export const followersText = (count) => {
  if (!(count > 0)) return '';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M followers`;
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K followers`;
  return `${count} followers`;
};

export const followButton = (id) =>
  `<button class="btn btn-sm ${isFollowed(id) ? 'btn-ghost' : 'btn-red'}" type="button" data-punter-follow="${id}" aria-pressed="${isFollowed(id)}">${isFollowed(id) ? 'Following' : 'Follow'}</button>`;
