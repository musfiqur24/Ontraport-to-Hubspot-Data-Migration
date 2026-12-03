'use strict';

const DATE_TYPES = new Set(['fulldate', 'date']);
const DATETIME_TYPES = new Set(['timestamp', 'datetime']);

// Date-only fields use their UTC calendar date. Applying a display timezone to
// these fields can move a stored date into the previous or following day.
function formatDateValue(rawValue, type) {
  if (!DATE_TYPES.has(type) && !DATETIME_TYPES.has(type)) return rawValue;
  if (rawValue === null || rawValue === undefined) return '';
  const value = String(rawValue).trim();
  if (!value || value === '0000-00-00' || value === '0000-00-00 00:00:00') return '';
  // Leave dates that are already formatted (and unexpected source text) intact.
  if (!/^-?\d+(?:\.\d+)?$/.test(value)) return rawValue;
  const number = Number(value);
  if (number === 0 || number === -1) return '';
  const date = new Date(Math.abs(number) < 1e12 ? number * 1000 : number);
  if (!Number.isFinite(date.getTime())) return rawValue;
  if (DATE_TYPES.has(type)) {
    return `${date.getUTCFullYear()}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${String(date.getUTCDate()).padStart(2, '0')}`;
  }
  // Explicit timezone makes output independent of the server's local timezone.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: process.env.EXPORT_TIMEZONE || 'UTC',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit',
    hour12: true, timeZoneName: 'longOffset',
  }).formatToParts(date);
  const part = name => parts.find(item => item.type === name).value;
  const offset = part('timeZoneName').replace('GMT', '') || '+00:00';
  return `${part('year')}/${part('month').padStart(2, '0')}/${part('day').padStart(2, '0')} ${part('hour')}:${part('minute')}:${part('second')} ${part('dayPeriod')} ${offset}`;
}

module.exports = { formatDateValue };
