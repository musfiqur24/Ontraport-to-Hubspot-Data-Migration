'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatDateValue } = require('../src/dateFormat');
const { formatCellValue } = require('../src/csvStreamHelper');
const fieldMap = require('../config/field_maps/0.json');

test('example contact dates match the Ontraport calendar dates', () => {
  for (const [field, raw, expected] of [
    ['f2710', '1694102400', '2023/09/07'],
    ['f3005', '1704387600', '2024/01/04'],
    ['f3163', '1708794000', '2024/02/24'],
  ]) {
    assert.equal(formatCellValue(field, raw, fieldMap[field]), expected);
  }
});

test('every configured date column uses the date formatter', () => {
  for (const [field, info] of Object.entries(fieldMap)) {
    if (info.type === 'fulldate') {
      assert.equal(formatCellValue(field, '1704387600', info), '2024/01/04', field);
    } else if (info.type === 'timestamp') {
      assert.match(formatCellValue(field, '1704387600', info), /^2024\/01\/0[45] \d+:\d{2}:\d{2} [AP]M [+-]\d{2}:\d{2}$/, field);
    }
  }
});

test('unset dates stay blank and non-date numbers remain numbers', () => {
  for (const type of ['fulldate', 'timestamp']) {
    for (const value of [null, undefined, '', ' ', 0, '0', -1, '-1', '0000-00-00']) {
      assert.equal(formatDateValue(value, type), '');
    }
  }
  assert.equal(formatCellValue('id', '1704387600', { type: 'numeric' }), '1704387600');
  assert.equal(formatDateValue('2024/01/04', 'fulldate'), '2024/01/04');
  assert.equal(formatDateValue('invalid', 'fulldate'), 'invalid');
  assert.equal(formatDateValue('999999999999999999', 'fulldate'), '999999999999999999');
});

test('seconds and milliseconds agree; only datetime follows display timezone', () => {
  const original = process.env.EXPORT_TIMEZONE;
  try {
    process.env.EXPORT_TIMEZONE = 'Asia/Dhaka';
    const seconds = Date.parse('2023-09-07T19:00:00Z') / 1000;
    assert.equal(formatDateValue(seconds, 'timestamp'), '2023/09/08 1:00:00 AM +06:00');
    assert.equal(formatDateValue(seconds * 1000, 'timestamp'), '2023/09/08 1:00:00 AM +06:00');
    assert.equal(formatDateValue(seconds, 'fulldate'), '2023/09/07');
    process.env.EXPORT_TIMEZONE = 'America/Los_Angeles';
    assert.equal(formatDateValue(1694102400, 'fulldate'), '2023/09/07');
    process.env.EXPORT_TIMEZONE = 'UTC';
    assert.equal(formatDateValue(seconds, 'timestamp'), '2023/09/07 7:00:00 PM +00:00');
  } finally {
    if (original === undefined) delete process.env.EXPORT_TIMEZONE;
    else process.env.EXPORT_TIMEZONE = original;
  }
});
