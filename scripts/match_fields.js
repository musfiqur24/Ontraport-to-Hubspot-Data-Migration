'use strict';

const fs = require('fs');
const path = require('path');

const metaPath = path.join(__dirname, '..', 'config', 'field_meta', '0.json');
const mapPath = path.join(__dirname, '..', 'config', 'field_maps', '0.json');
const targetCsvPath = path.join(__dirname, '..', 'config', 'target_hubspot_fields.csv');

const fullMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));

// Build lookup maps
const metaByAlias = new Map();
const metaByLowerAlias = new Map();

for (const f of fullMeta) {
  if (f.alias) {
    metaByAlias.set(f.alias.trim(), f);
    metaByLowerAlias.set(f.alias.trim().toLowerCase(), f);
  }
}

function parseCSV(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const row = [];
    let inQuotes = false;
    let current = '';
    for (let c = 0; c < line.length; c++) {
      const char = line[c];
      if (char === '"') {
        if (inQuotes && line[c + 1] === '"') {
          current += '"';
          c++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (char === ',' && !inQuotes) {
        row.push(current.trim());
        current = '';
      } else {
        current += char;
      }
    }
    row.push(current.trim());
    if (row.length >= 3) {
      rows.push({
        fieldName: row[0],
        fieldType: row[1],
        group: row[2]
      });
    }
  }
  return rows;
}

const targetFields = parseCSV(fs.readFileSync(targetCsvPath, 'utf8'));
console.log('Total target fields in CSV:', targetFields.length);

const seenFields = new Set();
const orderedMeta = [];
const richMap = {};

for (const tf of targetFields) {
  const name = tf.fieldName;
  let match = metaByAlias.get(name) || metaByLowerAlias.get(name.toLowerCase());
  
  if (!match) {
    const normalized = name.replace(/["“”'’]/g, '').trim().toLowerCase();
    for (const [key, f] of metaByLowerAlias.entries()) {
      const normKey = key.replace(/["“”'’]/g, '').trim().toLowerCase();
      if (normKey === normalized) {
        match = f;
        break;
      }
    }
  }

  if (match) {
    if (seenFields.has(match.field)) {
      console.log(`Notice: duplicate field in list '${match.field}' (${match.alias}), keeping first occurrence.`);
      continue;
    }
    seenFields.add(match.field);

    const section = tf.group || match.section || 'General Information';

    orderedMeta.push({
      field: match.field,
      alias: tf.fieldName,
      section: section,
      type: match.type || tf.fieldType || ''
    });

    richMap[match.field] = {
      alias: tf.fieldName,
      section: section,
      type: match.type || tf.fieldType || ''
    };
  } else {
    console.warn(`Unmatched target field: ${name}`);
  }
}

console.log(`Unique filtered fields: ${orderedMeta.length}`);

// Write backup of old 0.json first
const backupMapPath = path.join(__dirname, '..', 'config', 'field_maps', '0_backup_all.json');
const backupMetaPath = path.join(__dirname, '..', 'config', 'field_meta', '0_backup_all.json');
if (!fs.existsSync(backupMapPath)) {
  fs.copyFileSync(mapPath, backupMapPath);
  console.log(`Created backup of full map at ${backupMapPath}`);
}
if (!fs.existsSync(backupMetaPath)) {
  fs.copyFileSync(metaPath, backupMetaPath);
  console.log(`Created backup of full meta at ${backupMetaPath}`);
}

// Write the filtered 0.json files
fs.writeFileSync(metaPath, JSON.stringify(orderedMeta, null, 2), 'utf8');
fs.writeFileSync(mapPath, JSON.stringify(richMap, null, 2), 'utf8');

console.log(`Successfully updated:`);
console.log(` - ${mapPath} (${Object.keys(richMap).length} fields)`);
console.log(` - ${metaPath} (${orderedMeta.length} fields)`);
