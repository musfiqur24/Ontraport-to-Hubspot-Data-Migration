'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { formatCellValue } = require('../src/csvStreamHelper');

const tempPath = path.join(__dirname, '..', 'exports', 'temp_Contact_2026-11-23T09-49-05.jsonl');
const outPath  = path.join(__dirname, '..', 'exports', 'export_Contact_part1_complete.csv');
const metaPath = path.join(__dirname, '..', 'config', 'field_meta', '0.json');
const optPath  = path.join(__dirname, '..', 'config', 'field_options_0.json');

const fieldMetaList = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
const fullOptions   = JSON.parse(fs.readFileSync(optPath, 'utf8'));

const finalFields   = fieldMetaList.map(f => f.field);
const finalSections = fieldMetaList.map(f => f.section || 'General Information');
const finalAliases  = fieldMetaList.map(f => f.alias || f.field);

const fieldInfoMap = new Map();
for (const f of finalFields) {
  const metaItem = fieldMetaList.find(m => m.field === f);
  const fullItem = fullOptions[f];
  const type = (metaItem && metaItem.type) || (fullItem && fullItem.type) || '';
  const options = (metaItem && metaItem.options) || (fullItem && fullItem.options) || null;
  fieldInfoMap.set(f, { type, options });
}

function escapeCsvHeaderCell(val) {
  if (val === null || val === undefined) return '""';
  const str = String(val);
  return `"${str.replace(/"/g, '""')}"`;
}

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '""';
  if (typeof val === 'object') {
    val = JSON.stringify(val);
  }
  const str = String(val);
  return `"${str.replace(/"/g, '""')}"`;
}

async function convert() {
  console.log('Regenerating export_Contact_part1_complete.csv with human-readable labels...');
  const sectionLine = finalSections.map(escapeCsvHeaderCell).join(',') + '\r\n';
  const aliasLine   = finalAliases.map(escapeCsvHeaderCell).join(',') + '\r\n';
  const twoRowHeaders = sectionLine + aliasLine;

  const outStream = fs.createWriteStream(outPath, { encoding: 'utf8' });
  outStream.write('\uFEFF' + twoRowHeaders);

  const inStream = fs.createReadStream(tempPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: inStream, crlfDelay: Infinity });

  let count = 0;
  for await (const line of rl) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    outStream.write(finalFields.map(f => {
      const val = formatCellValue(f, rec[f], fieldInfoMap.get(f));
      return escapeCsvCell(val);
    }).join(',') + '\r\n');
    count++;
    if (count % 5000 === 0) {
      console.log(`Processed ${count} records with mapped labels...`);
    }
  }

  await new Promise(resolve => outStream.end(resolve));
  console.log(`Successfully completed! Written ${count} records with labels to ${outPath}`);
}

convert().catch(console.error);
