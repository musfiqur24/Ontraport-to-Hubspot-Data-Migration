'use strict';

const fs = require('fs');
const path = require('path');

const mapPath = path.join(__dirname, '..', 'config', 'field_maps', '0.json');
const metaPath = path.join(__dirname, '..', 'config', 'field_meta', '0.json');
const optionsPath = path.join(__dirname, '..', 'config', 'field_options_0.json');

const currentMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
const currentMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
const fullOptions = JSON.parse(fs.readFileSync(optionsPath, 'utf8'));

let optionsAdded = 0;

// Update map
for (const [fieldKey, fieldObj] of Object.entries(currentMap)) {
  const full = fullOptions[fieldKey];
  if (full) {
    if (full.type) fieldObj.type = full.type;
    if (full.options && Object.keys(full.options).length > 0) {
      fieldObj.options = full.options;
      optionsAdded++;
    }
  }
}

// Update meta
for (const item of currentMeta) {
  const full = fullOptions[item.field];
  if (full) {
    if (full.type) item.type = full.type;
    if (full.options && Object.keys(full.options).length > 0) {
      item.options = full.options;
    }
  }
}

fs.writeFileSync(mapPath, JSON.stringify(currentMap, null, 2), 'utf8');
fs.writeFileSync(metaPath, JSON.stringify(currentMeta, null, 2), 'utf8');

console.log(`Merged options into 0.json! Fields with option mappings: ${optionsAdded}`);
