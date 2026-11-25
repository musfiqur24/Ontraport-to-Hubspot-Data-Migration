'use strict';

function records(body) {
  if (Number(body?.code) !== 0 || !body || body.data === undefined) throw new Error('Invalid Ontraport response or API error');
  const result = Array.isArray(body.data) ? body.data : Object.values(body.data || {});
  if (result.some(row => !row || typeof row !== 'object' || !/^\d+$/.test(String(row.id)))) {
    throw new Error('Unexpected Ontraport log schema; expected numeric id');
  }
  return result;
}

function timestampFor(row, dateField = 'date') {
  const raw = row[dateField];
  if (raw === undefined || raw === null || raw === '') throw new Error(`Log ${row.id} has no ${dateField}`);
  const numeric = /^\d+(\.\d+)?$/.test(String(raw));
  if (!numeric && !/(Z|[+-]\d{2}:?\d{2})$/i.test(String(raw))) throw new Error(`Log ${row.id} date must include a timezone`);
  const time = numeric ? new Date(Number(raw) * (Number(raw) < 1e12 ? 1000 : 1)) : new Date(raw);
  if (!Number.isFinite(time.getTime())) throw new Error(`Log ${row.id} has an invalid date`);
  return time.toISOString();
}

module.exports = { records, timestampFor };
