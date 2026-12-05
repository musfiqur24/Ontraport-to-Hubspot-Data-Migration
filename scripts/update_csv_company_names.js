'use strict';

// Usage: node scripts/update_csv_company_names.js
// Optional offline lookup: --company-map exports/company_name_lookup.json
// Updates only Company and Referred by Company, with backups before replacement.
const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse');
const ROOT = path.resolve(__dirname, '..');
const FILES = [
  'Ontraport_2_final_fixed_v2.csv',
  'Contact_1_Final_fixed.csv',
  'Ontraport_3_part1_final_fixed.csv',
  'Ontraport_3_part2_Final_fixed.csv',
];
const LABELS = ['company', 'referred by company'];

// Byte offsets preserve original quoting, newlines, BOM and every other column.
function* csvRows(buffer) {
  let start = buffer.subarray(0, 3).equals(Buffer.from([239, 187, 191])) ? 3 : 0;
  let quoted = false;
  let cells = [];
  for (let i = start; i < buffer.length; i++) {
    const byte = buffer[i];
    if (byte === 34) {
      if (quoted && buffer[i + 1] === 34) i++;
      else quoted = !quoted;
    } else if (!quoted && byte === 44) {
      cells.push([start, i]);
      start = i + 1;
    } else if (!quoted && (byte === 10 || byte === 13)) {
      cells.push([start, i]);
      yield cells;
      cells = [];
      if (byte === 13 && buffer[i + 1] === 10) i++;
      start = i + 1;
    }
  }
  if (quoted) throw new Error('Unterminated quoted CSV field');
  if (start < buffer.length || cells.length) {
    cells.push([start, buffer.length]);
    yield cells;
  }
}

function decode(buffer, [start, end]) {
  const value = buffer.toString('utf8', start, end);
  return value.startsWith('"') ? value.slice(1, -1).replace(/""/g, '"') : value;
}

function resolveName(value, companies) {
  const id = value.trim();
  if (!id || /^(0|null|undefined)$/i.test(id)) return 'null';
  if (/^\d+$/.test(id)) {
    const name = Object.hasOwn(companies, id) ? String(companies[id] ?? '').trim() : '';
    return name || 'null';
  }
  // Preserve already-resolved names, making reruns safe.
  return value;
}

function transform(buffer, companies) {
  const chunks = [];
  let previous = 0;
  let indexes;
  let rowNumber = 0;
  let rows = 0;
  const stats = Object.fromEntries(LABELS.map(label => [label, { changed: 0, nulls: 0 }]));
  for (const cells of csvRows(buffer)) {
    rowNumber++;
    if (!indexes) {
      const labels = cells.map(cell => decode(buffer, cell).trim().toLowerCase());
      const found = LABELS.map(label => labels.indexOf(label));
      if (found.every(index => index >= 0)) {
        indexes = found;
        continue;
      }
      if (rowNumber >= 2) throw new Error('Required company column headers not found');
      continue;
    }
    rows++;
    for (const index of [...indexes].sort((a, b) => a - b)) {
      if (!cells[index]) throw new Error(`Missing column on CSV row ${rowNumber}`);
      const old = decode(buffer, cells[index]);
      const value = resolveName(old, companies);
      const stat = stats[LABELS[indexes.indexOf(index)]];
      if (value === 'null') stat.nulls++;
      if (value === old) continue;
      stat.changed++;
      const [start, end] = cells[index];
      chunks.push(buffer.subarray(previous, start), Buffer.from(`"${value.replace(/"/g, '""')}"`));
      previous = end;
    }
  }
  if (!indexes) throw new Error('Required company column headers not found');
  chunks.push(buffer.subarray(previous));
  return { buffer: Buffer.concat(chunks), rows, stats };
}

async function verify(original, updated, companies) {
  const left = fs.createReadStream(original).pipe(parse({ bom: true }));
  const right = fs.createReadStream(updated).pipe(parse({ bom: true }));
  const other = right[Symbol.asyncIterator]();
  let indexes;
  let rows = 0;
  try {
    for await (const before of left) {
      const after = await other.next();
      if (after.done || before.length !== after.value.length) throw new Error('CSV shape changed');
      for (let i = 0; i < before.length; i++) {
        const expected = indexes?.includes(i) ? resolveName(before[i], companies) : before[i];
        if (after.value[i] !== expected) throw new Error(`Unexpected change at row ${rows + 1}, column ${i + 1}`);
      }
      if (!indexes) {
        const found = LABELS.map(label => before.findIndex(value => value.trim().toLowerCase() === label));
        if (found.every(index => index >= 0)) indexes = found;
      }
      rows++;
    }
    if (!(await other.next()).done) throw new Error('Extra CSV records');
  } finally {
    left.destroy();
    right.destroy();
  }
  return rows;
}

async function main({ companyMapPath = null } = {}) {
  let companies;
  if (companyMapPath) companies = JSON.parse(fs.readFileSync(path.resolve(ROOT, companyMapPath), 'utf8'));
  else {
    require('dotenv').config({ path: path.join(ROOT, '.env') });
    companies = Object.create(null);
    await require('../src/ontraport').fetchAllRecordsStream(150, {
      onBatch(records) {
        for (const record of records) companies[String(record.id)] = record.name;
      },
    });
  }
  if (!companies || typeof companies !== 'object' || !Object.keys(companies).length) {
    throw new Error('Company lookup is empty');
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(ROOT, 'exports', 'backups', `company-columns-${stamp}`);
  const staged = [];
  try {
    for (const filename of FILES) {
      const original = path.join(ROOT, 'exports', filename);
      const temporary = `${original}.${stamp}.tmp`;
      const result = transform(fs.readFileSync(original), companies);
      staged.push({ original, temporary, filename, rows: result.rows, stats: result.stats });
      fs.writeFileSync(temporary, result.buffer, { flag: 'wx' });
      await verify(original, temporary, companies);
      console.log(`Verified ${filename}: ${result.rows} records; ${JSON.stringify(result.stats)}`);
    }
    fs.mkdirSync(backupDir, { recursive: true });
    for (const file of staged) fs.copyFileSync(file.original, path.join(backupDir, file.filename), fs.constants.COPYFILE_EXCL);
    // Overwrite the existing file rather than replacing its directory entry;
    // Windows editors can keep the original path open without delete sharing.
    for (const file of staged) {
      fs.copyFileSync(file.temporary, file.original);
      await verify(path.join(backupDir, file.filename), file.original, companies);
    }
    console.log(`Updated all four CSVs. Originals saved in ${backupDir}`);
    return { backupDir, files: staged.map(({ filename, rows, stats }) => ({ filename, rows, stats })) };
  } finally {
    for (const file of staged) if (fs.existsSync(file.temporary)) fs.unlinkSync(file.temporary);
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--company-map')) {
    console.error('Usage: node scripts/update_csv_company_names.js [--company-map lookup.json]');
    process.exitCode = 1;
  } else main({ companyMapPath: args[1] }).catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { main, transform, resolveName, verify };
