/* Whether the site's own timer is running.
 *
 * A QStash schedule calls /api/feed/scheduled every five minutes. Vercel's free
 * plan runs a job once a day, and GitHub's schedule never fired here. This notes
 * each call, so the site can say truthfully if it is looked after when no page
 * is open.
 */

const KEY = 'sport-analyst:schedule';
const EVERY_MINUTES = 5;
/** A round this recent means the timer works. */
const FRESH_MS = 3 * EVERY_MINUTES * 60_000;

export function createSchedule({ store, now = () => Date.now() }) {
  return {
    /** Notes a round that the timer started. */
    ran: () => store.setJson(KEY, { ranAt: new Date(now()).toISOString() }),

    async status() {
      const { ranAt = null } = (await store.getJson(KEY)) || {};
      return { ranAt, running: now() - Date.parse(ranAt || '') < FRESH_MS, everyMinutes: EVERY_MINUTES };
    },
  };
}
