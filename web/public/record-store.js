export const RECORD_FORMAT = 'sport-analyst-record';
export const RECORD_VERSION = 1;
export const MAX_RECORDS = 5000;

const STATUSES = new Set(['open', 'won', 'lost', 'push']);

export function normalizeRecords(value) {
  if (!Array.isArray(value)) {
    return { records: [], skipped: 0 };
  }

  const records = [];
  const ids = new Set();
  let skipped = 0;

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
      skipped += 1;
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
    });

    if (records.length === MAX_RECORDS) {
      skipped += value.length - records.length - skipped;
      break;
    }
  }

  return { records, skipped };
}

export function mergeRecords(current, incoming) {
  const normalizedCurrent = normalizeRecords(current);
  const normalizedIncoming = normalizeRecords(incoming);
  const records = [...normalizedCurrent.records];
  const ids = new Set(records.map((row) => row.id));
  let skipped = normalizedCurrent.skipped + normalizedIncoming.skipped;

  for (const row of normalizedIncoming.records) {
    if (ids.has(row.id) || records.length >= MAX_RECORDS) {
      skipped += 1;
      continue;
    }
    ids.add(row.id);
    records.push(row);
  }

  records.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  return { records, skipped };
}

export function parseRecordExport(text) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('This file is not valid JSON.');
  }

  if (
    !payload ||
    payload.format !== RECORD_FORMAT ||
    payload.version !== RECORD_VERSION ||
    !Array.isArray(payload.records)
  ) {
    throw new Error('This file is not a supported Sport Analyst record export.');
  }

  const normalized = normalizeRecords(payload.records);
  if (!normalized.records.length) {
    throw new Error('This export contains no valid records.');
  }
  return normalized;
}

export function recordMetrics(records) {
  const settled = records.filter((row) => row.status !== 'open');
  const staked = settled.reduce((sum, row) => sum + row.stake, 0);
  const returned = settled.reduce((sum, row) => {
    if (row.status === 'won') return sum + row.stake * row.odds;
    if (row.status === 'push') return sum + row.stake;
    return sum;
  }, 0);
  const won = settled.filter((row) => row.status === 'won').length;
  const profit = returned - staked;
  return {
    totalStaked: records.reduce((sum, row) => sum + row.stake, 0),
    settledStaked: staked,
    returned,
    settled: settled.length,
    won,
    profit,
    roi: staked ? (profit / staked) * 100 : 0,
  };
}

export function exportRecordPayload(records, exportedAt = new Date().toISOString()) {
  return {
    format: RECORD_FORMAT,
    version: RECORD_VERSION,
    exportedAt,
    records: normalizeRecords(records).records,
  };
}
