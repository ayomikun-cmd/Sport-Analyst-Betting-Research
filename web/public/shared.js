/* Sport Analyst — what another app shared with this one (client)
 *
 * On Android the installed app is in the Share menu. The phone hands the
 * picture or text to the service worker, which keeps it just long enough for
 * the Convert page to pick it up. Nothing is uploaded on the way. */

const CACHE = 'sa-shared';

/** A booking code in shared text: a SportyBet link's own code, or the only
 * code-shaped word in it. */
export function codeInText(value) {
  const text = String(value || '');
  const linked = text.match(/shareCode=([A-Za-z0-9-]{4,24})/i)?.[1];
  if (linked) return linked.toUpperCase();
  const words = text.match(/\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,8}\b/g) || [];
  return new Set(words).size === 1 ? words[0] : null;
}

/** { files, code } that was shared, once; null when nothing was. */
export async function takeShared() {
  const address = new URL(location.href);
  if (!address.searchParams.has('shared')) return null;
  address.searchParams.delete('shared');
  history.replaceState(null, '', address);
  if (!('caches' in window)) return { files: [], code: null };
  const cache = await caches.open(CACHE);
  const files = [];
  let text = '';
  for (const request of await cache.keys()) {
    const response = await cache.match(request);
    if (request.url.endsWith('/shared/text')) text = await response.text();
    else files.push(await response.blob());
  }
  await caches.delete(CACHE);
  return { files, code: codeInText(text) };
}
