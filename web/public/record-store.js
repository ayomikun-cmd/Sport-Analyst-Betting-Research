/* Bets marked as placed, kept in this browser. */

const MAX_RECORDS = 5000;

const STATUSES = new Set(['open', 'won', 'lost', 'push', 'cashed']);

/** The saved bets, with anything unreadable or repeated dropped. */
export function normalizeRecords(value) {
  if (!Array.isArray(value)) return [];

  const records = [];
  const ids = new Set();

  for (const row of value) {
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      typeof row.id !== 'string' ||
      !row.id.trim() ||
      row.id.length > 100 ||
      typeof row.slip !== 'string' ||
      !row.slip.trim() ||
      row.slip.length > 500 ||
      !Number.isFinite(row.odds) ||
      row.odds <= 1 ||
      row.odds > 1_000_000_000 ||
      !Number.isFinite(row.stake) ||
      row.stake <= 0 ||
      row.stake > 1_000_000_000_000 ||
      !STATUSES.has(row.status) ||
      typeof row.date !== 'string' ||
      !Number.isFinite(Date.parse(row.date)) ||
      ids.has(row.id)
    ) {
      continue;
    }

    ids.add(row.id);
    records.push({
      id: row.id,
      slip: row.slip.trim(),
      odds: row.odds,
      stake: row.stake,
      status: row.status,
      date: new Date(row.date).toISOString(),
      // Optional: the SportyBet code the bet came from, used to settle it.
      ...(typeof row.code === 'string' && /^[A-Z0-9-]{4,24}$/.test(row.code) ? { code: row.code } : {}),
      // Optional: what it really paid, when that is known.
      ...(Number.isFinite(row.paid) && row.paid >= 0 && row.paid <= 1_000_000_000_000 ? { paid: row.paid } : {}),
    });

    if (records.length === MAX_RECORDS) break;
  }

  return records;
}
