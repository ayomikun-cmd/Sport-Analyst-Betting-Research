/* Live alerts.
 *
 * A browser subscribes with a standard Web Push subscription and a list of
 * matches to watch (with any picks on them). A scheduler calls poll() every
 * minute: each watched match gets a fresh snapshot, it is compared with the
 * last one, and every watcher is sent what changed (goals, cards, corners,
 * half/full time, and their own picks moving). Subscriptions the push service
 * reports as gone are deleted.
 *
 * Storage (Upstash):
 *   push:sub:<id>       { subscription, watches: { [eventId]: watch }, createdAt }
 *   push:watchers:<eid> set of subscription ids
 *   push:events         set of watched event ids
 *   push:snap:<eid>     last snapshot of that match
 */

import { alertsBetween } from './live.js';

const PREFIX = 'sport-analyst:push';
const EVENTS_KEY = `${PREFIX}:events`;
const subKey = (id) => `${PREFIX}:sub:${id}`;
const watchersKey = (eventId) => `${PREFIX}:watchers:${eventId}`;
const snapKey = (eventId) => `${PREFIX}:snap:${eventId}`;

const MAX_WATCHES = 30;
const MAX_POLL_EVENTS = 40;
const DROP_AFTER_END_MS = 30 * 60 * 1000;
const EVENT_ID = /^sr:match:\d{1,20}$/;
const PREF_KEYS = ['goals', 'cards', 'corners', 'picks', 'results'];

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export const subscriptionId = async (subscription) => (await sha256Hex(subscription.endpoint)).slice(0, 32);

/** Validates a browser PushSubscription JSON. */
export function cleanSubscription(raw) {
  const endpoint = String(raw?.endpoint || '');
  const p256dh = String(raw?.keys?.p256dh || '');
  const auth = String(raw?.keys?.auth || '');
  if (!/^https:\/\/[^\s]+$/.test(endpoint) || endpoint.length > 1000) return null;
  if (!/^[A-Za-z0-9_-]{40,200}$/.test(p256dh) || !/^[A-Za-z0-9_-]{10,64}$/.test(auth)) return null;
  return { endpoint, keys: { p256dh, auth } };
}

/** Validates the matches a browser wants alerts for. */
export function cleanWatches(raw) {
  const watches = {};
  for (const row of Array.isArray(raw) ? raw.slice(0, MAX_WATCHES) : []) {
    const eventId = String(row?.eventId || '');
    if (!EVENT_ID.test(eventId)) continue;
    const prefs = {};
    for (const key of PREF_KEYS) if (row.prefs && key in row.prefs) prefs[key] = Boolean(row.prefs[key]);
    const picks = (Array.isArray(row.picks) ? row.picks.slice(0, 10) : [])
      .map((pick) => ({
        key: String(pick?.key || '').slice(0, 120),
        label: String(pick?.label || '').slice(0, 120),
        selection: {
          eventId,
          marketId: String(pick?.selection?.marketId || '').slice(0, 12),
          specifier: pick?.selection?.specifier ? String(pick.selection.specifier).slice(0, 60) : null,
          outcomeId: String(pick?.selection?.outcomeId || '').slice(0, 12),
        },
        market: String(pick?.market || '').slice(0, 80),
        pick: String(pick?.pick || '').slice(0, 80),
      }))
      .filter((pick) => pick.key && pick.selection.marketId && pick.selection.outcomeId);
    watches[eventId] = { prefs, picks };
  }
  return watches;
}

/**
 * store: tipsters-style store with getJson/setJson/addMember/members/
 *        removeMember/remove
 * send(subscription, payload) → resolves; rejects with { statusCode } on failure
 * snapshot(eventId, picks, previous) → { state, stats, events, picks } or null
 * prefetch(states) → optional batch warm-up for the live matches' statistics
 */
export function createPushHub({ store, send, snapshot, prefetch = null, now = () => Date.now() }) {
  async function removeSubscription(id) {
    const record = await store.getJson(subKey(id));
    for (const eventId of Object.keys(record?.watches || {})) await store.removeMember(watchersKey(eventId), id);
    await store.remove(subKey(id));
  }

  return {
    async subscribe(rawSubscription, rawWatches) {
      const subscription = cleanSubscription(rawSubscription);
      if (!subscription) throw new Error('That push subscription is not valid.');
      const watches = cleanWatches(rawWatches);
      if (!Object.keys(watches).length) throw new Error('Choose at least one match to follow.');
      const id = await subscriptionId(subscription);
      const existing = (await store.getJson(subKey(id))) || { createdAt: new Date(now()).toISOString(), watches: {} };
      const merged = { ...existing.watches, ...watches };
      const ids = Object.keys(merged).slice(-MAX_WATCHES);
      const record = {
        ...existing,
        subscription,
        watches: Object.fromEntries(ids.map((eventId) => [eventId, merged[eventId]])),
        updatedAt: new Date(now()).toISOString(),
      };
      await store.setJson(subKey(id), record);
      for (const eventId of Object.keys(watches)) {
        await store.addMember(watchersKey(eventId), id);
        await store.addMember(EVENTS_KEY, eventId);
      }
      return { id, following: Object.keys(record.watches) };
    },

    async unsubscribe(rawSubscription, eventIds = null) {
      const subscription = cleanSubscription(rawSubscription);
      if (!subscription) throw new Error('That push subscription is not valid.');
      const id = await subscriptionId(subscription);
      const record = await store.getJson(subKey(id));
      if (!record) return { following: [] };
      if (!Array.isArray(eventIds)) {
        await removeSubscription(id);
        return { following: [] };
      }
      for (const eventId of eventIds.map(String)) {
        delete record.watches[eventId];
        await store.removeMember(watchersKey(eventId), id);
      }
      await store.setJson(subKey(id), record);
      return { following: Object.keys(record.watches) };
    },

    async following(rawSubscription) {
      const subscription = cleanSubscription(rawSubscription);
      if (!subscription) return [];
      const id = await subscriptionId(subscription);
      return Object.keys((await store.getJson(subKey(id)))?.watches || {});
    },

    /** One scheduler tick. */
    async poll() {
      const eventIds = (await store.members(EVENTS_KEY)).slice(0, MAX_POLL_EVENTS);
      let sent = 0;
      let gone = 0;
      let checked = 0;
      if (prefetch) {
        const states = [];
        for (const eventId of eventIds) {
          const state = (await store.getJson(snapKey(eventId)))?.state;
          if (state && ['live', 'ht'].includes(state.status)) states.push(state);
        }
        if (states.length) await prefetch(states).catch(() => null);
      }
      for (const eventId of eventIds) {
        const watcherIds = await store.members(watchersKey(eventId));
        if (!watcherIds.length) {
          await store.removeMember(EVENTS_KEY, eventId);
          await store.remove(snapKey(eventId));
          continue;
        }
        const records = new Map();
        for (const id of watcherIds) {
          const record = await store.getJson(subKey(id));
          if (record?.watches?.[eventId]) records.set(id, record);
          else await store.removeMember(watchersKey(eventId), id);
        }
        const picks = [...records.values()].flatMap((record) => record.watches[eventId].picks || []);
        const previous = await store.getJson(snapKey(eventId));
        if (previous?.state?.status === 'pre' && previous.state.kickoff) {
          // Nothing changes before kickoff; skip until ten minutes out.
          if (Date.parse(previous.state.kickoff) - now() > 10 * 60 * 1000 && previous.checkedAt) {
            if (now() - Date.parse(previous.checkedAt) < 30 * 60 * 1000) continue;
          }
        }
        checked += 1;
        let next;
        try {
          next = await snapshot(eventId, picks, previous);
        } catch {
          continue;
        }
        if (!next?.state) continue;
        next.checkedAt = new Date(now()).toISOString();
        if (['ended', 'void'].includes(next.state.status)) next.endedAt = previous?.endedAt || next.checkedAt;

        if (previous) {
          for (const [id, record] of records) {
            const alerts = alertsBetween(previous, next, record.watches[eventId]);
            for (const alert of alerts) {
              try {
                await send(
                  record.subscription,
                  JSON.stringify({ ...alert, eventId, tag: `${eventId}:${alert.type}`, url: `/#live` }),
                );
                sent += 1;
              } catch (error) {
                if ([404, 410].includes(error?.statusCode)) {
                  await removeSubscription(id);
                  gone += 1;
                  break;
                }
              }
            }
          }
        }
        await store.setJson(snapKey(eventId), next);

        // Stop following a match half an hour after it ends.
        if (next.endedAt && now() - Date.parse(next.endedAt) > DROP_AFTER_END_MS) {
          for (const id of records.keys()) {
            const record = records.get(id);
            delete record.watches[eventId];
            await store.setJson(subKey(id), record);
            await store.removeMember(watchersKey(eventId), id);
          }
          await store.removeMember(EVENTS_KEY, eventId);
          await store.remove(snapKey(eventId));
        }
      }
      return { events: eventIds.length, checked, sent, gone };
    },
  };
}
