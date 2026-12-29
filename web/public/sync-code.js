/* Sport Analyst — the private code that moves a person's things to a new phone
 *
 * The code never leaves the phone. It is turned into two things: a mark to file
 * the saved copy under, and the key that locks it. The site only ever sees the
 * mark and the locked copy. */

// No 0/O, 1/I/L or U, which are easy to misread or mistype.
const LETTERS = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const LENGTH = 16;
const ROUNDS = 250_000;

/** What is saved. Anything else in a restored copy is ignored. */
export const SAVED_KEYS = [
  'sa.follows',
  'sa.slips',
  'sa.edits',
  'sa.weekLimit',
  'sa.nbaWatch',
  'sa.tipfeed.seen',
  'sa.alerts.read',
  'sa.tipsterKeys',
  'sa.livePrefs',
  'sport-analyst.record.v1',
  'sport-analyst.favourites.v1',
  'sport-analyst.ask-conversations.v1',
];

/** A new code: 16 letters and numbers, about 78 bits, too many to guess. */
export function newCode() {
  let code = '';
  while (code.length < LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(LENGTH))) {
      // Bytes past the last whole round of letters would favour the first few.
      if (byte < 256 - (256 % LETTERS.length) && code.length < LENGTH) code += LETTERS[byte % LETTERS.length];
    }
  }
  return code;
}

export const showCode = (code) => code.match(/.{1,4}/g).join('-');

/** The code as typed, or null when it cannot be one. */
export function readCode(value) {
  const code = String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return code.length === LENGTH && [...code].every((letter) => LETTERS.includes(letter)) ? code : null;
}

const toBase64 = (bytes) => {
  let text = '';
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(text);
};
const fromBase64 = (text) => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));

/** { id, key } made from a code. Slow on purpose: about a second on a phone. */
export async function keysFor(code) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        hash: 'SHA-256',
        salt: new TextEncoder().encode('sport-analyst-sync-v1'),
        iterations: ROUNDS,
      },
      base,
      512,
    ),
  );
  return {
    id: [...bits.slice(0, 32)].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
    key: await crypto.subtle.importKey('raw', bits.slice(32), 'AES-GCM', false, ['encrypt', 'decrypt']),
  };
}

export async function lock(key, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const text = new TextEncoder().encode(JSON.stringify(value));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, text));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return toBase64(out);
}

export async function unlock(key, data) {
  const bytes = fromBase64(data);
  const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  return JSON.parse(new TextDecoder().decode(text));
}

const markOf = (row) => (row && typeof row === 'object' ? row.id || row.code || JSON.stringify(row) : row);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** One saved thing joined with what this phone already has. Nothing is lost:
 * lists keep both, and where only one can stay the saved one does. */
export function joinSaved(saved, here) {
  if (saved === null || saved === undefined) return here;
  if (here === null || here === undefined) return saved;
  if (Array.isArray(saved) && Array.isArray(here)) {
    const known = new Set(saved.map(markOf));
    return [...saved, ...here.filter((row) => !known.has(markOf(row)))];
  }
  if (isObject(saved) && isObject(here)) return { ...here, ...saved };
  return saved || here;
}
