const STALE_AFTER_MS = 10 * 60 * 1000;
const FUTURE_CLOCK_SKEW_MS = 60 * 1000;

export function oddsSnapshot(timestamp, now = Date.now()) {
  const parsed = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
  if (!Number.isFinite(parsed) || parsed > now + FUTURE_CLOCK_SKEW_MS) {
    return { state: 'unknown', stale: true, text: 'Odds snapshot time unavailable' };
  }

  const captured = new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(parsed);
  const stale = now - parsed > STALE_AFTER_MS;

  return {
    state: stale ? 'stale' : 'current',
    stale,
    text: `Odds captured ${captured} UTC${stale ? ' · stale' : ''}`,
  };
}
