/* A person's saved things, kept so they can move to a new phone.
 *
 * The browser encrypts everything with a key made from the person's private
 * code, and sends only the result, filed under a mark that is also made from
 * the code. So the site can neither read what is saved nor tell whose it is,
 * and without the code nobody else can fetch it.
 */

import { createHash } from 'node:crypto';

const KEEP_SECONDS = 400 * 86_400;
/** Letters of base64, so about 260 KB of saved things. */
export const MAX_SYNC_DATA = 350_000;
/** New copies one address can start in a day; each is a new code. */
const NEW_PER_DAY = 6;

const ID = /^[a-f0-9]{64}$/;
const DATA = /^[A-Za-z0-9+/]+=*$/;

const refuse = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

export function createSync({ store, now = () => Date.now() }) {
  const keyOf = (id) => {
    if (!ID.test(String(id || ''))) throw refuse(400, 'That code is not complete.');
    return `sport-analyst:sync:${id}`;
  };

  return {
    async load(id) {
      const saved = await store.getJson(keyOf(id));
      if (!saved) throw refuse(404, 'Nothing is saved under that code. Check each letter.');
      return saved;
    },

    /**
     * rev is the version this phone last saw. Another phone that has taken over
     * since moves it on, so an old phone cannot write over the new one.
     */
    async save({ id, rev = 0, data }, client = 'unknown') {
      const key = keyOf(id);
      if (typeof data !== 'string' || !DATA.test(data)) throw refuse(400, 'There was nothing to save.');
      if (data.length > MAX_SYNC_DATA) throw refuse(413, 'There is too much to save. Delete some old chats first.');
      const saved = await store.getJson(key);
      if (saved && saved.rev !== rev) throw refuse(409, 'Another phone is using this code now.');
      if (!saved) {
        const mark = createHash('sha256').update(`${client}|sync`).digest('hex');
        const day = new Date(now()).toISOString().slice(0, 10);
        const started = await store.incr(`sport-analyst:sync-new:${day}:${mark.slice(0, 24)}`, 2 * 86_400);
        if (started > NEW_PER_DAY) throw refuse(429, 'Too many new codes today. Try again tomorrow.');
      }
      const next = { rev: (saved?.rev || 0) + 1, savedAt: new Date(now()).toISOString(), data };
      await store.setJsonEx(key, next, KEEP_SECONDS);
      return { rev: next.rev, savedAt: next.savedAt };
    },

    async remove(id) {
      await store.remove(keyOf(id));
      return { removed: true };
    },
  };
}
